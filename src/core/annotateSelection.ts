import { shouldStripCommentsForInlineLabels } from './inlineLabelsCore.js';
import { scanMongoIdOccurrences, type MongoIdOccurrence } from './scanner.js';
import type { CompactEntity } from './types.js';

export type AnnotationStyle = 'block-comment' | 'bracket';

export interface AnnotateSelectionInput {
  text: string;
  ext: string;
  languageId?: string;
  lookup: (id: string) => CompactEntity | undefined;
}

export interface AnnotateSelectionResult {
  text: string;
  annotatedCount: number;
  style: AnnotationStyle;
}

export function resolveAnnotationStyle(
  ext: string,
  languageId?: string
): AnnotationStyle {
  return shouldStripCommentsForInlineLabels(ext, languageId)
    ? 'block-comment'
    : 'bracket';
}

function formatAnnotationLabel(entity: CompactEntity, style: AnnotationStyle): string {
  const raw = (entity.name || entity.shortName || entity.id)
    .replace(/\s+/g, ' ')
    .trim();
  const truncated = raw.length > 64 ? `${raw.slice(0, 61)}...` : raw;
  if (style === 'block-comment') {
    return ` /* ${truncated.replace(/\*\//g, '* /')} */`;
  }
  return ` [${truncated}]`;
}

function splitLinesPreservingEol(text: string): Array<{ content: string; eol: string }> {
  const lines: Array<{ content: string; eol: string }> = [];
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) {
      lines.push({ content: text.slice(pos), eol: '' });
      break;
    }
    const hasCr = nl > pos && text.charAt(nl - 1) === '\r';
    lines.push({
      content: text.slice(pos, hasCr ? nl - 1 : nl),
      eol: hasCr ? '\r\n' : '\n',
    });
    pos = nl + 1;
  }
  return lines;
}

function resolveInsertionColumn(line: string, occ: MongoIdOccurrence): number {
  if (occ.startCol > 0 && occ.endCol < line.length) {
    const openCh = line.charAt(occ.startCol - 1);
    const closeCh = line.charAt(occ.endCol);
    if (openCh === closeCh && (closeCh === '"' || closeCh === "'" || closeCh === '`')) {
      return occ.endCol + 1;
    }
  }
  return occ.endCol;
}

/**
 * Returns a copy of `text` with resolved SPT entity names appended inline after each
 * recognized 24-hex ID (`/* Name *\/` in code/JSONC; `[Name]` in logs/plain text).
 */
export function annotateTextWithNames(
  input: AnnotateSelectionInput
): AnnotateSelectionResult {
  const style = resolveAnnotationStyle(input.ext, input.languageId);
  const stripComments = style === 'block-comment';

  if (input.text.length === 0) {
    return { text: '', annotatedCount: 0, style };
  }

  const occurrences = scanMongoIdOccurrences(input.text, input.ext, {
    stripComments,
  });
  if (occurrences.length === 0) {
    return { text: input.text, annotatedCount: 0, style };
  }

  const lines = splitLinesPreservingEol(input.text);
  const byLine = new Map<number, MongoIdOccurrence[]>();
  for (const occ of occurrences) {
    const bucket = byLine.get(occ.line);
    if (bucket) {
      bucket.push(occ);
    } else {
      byLine.set(occ.line, [occ]);
    }
  }

  let annotatedCount = 0;
  for (const [lineIdx, lineOccs] of byLine.entries()) {
    const lineEntry = lines[lineIdx];
    if (!lineEntry) {
      continue;
    }

    const insertions: Array<{ col: number; suffix: string }> = [];
    for (const occ of lineOccs) {
      const entity = input.lookup(occ.id);
      if (!entity) {
        continue;
      }
      const col = resolveInsertionColumn(lineEntry.content, occ);
      const suffix = formatAnnotationLabel(entity, style);
      // Avoid duplicating identical annotations if the user copies already-annotated text
      if (lineEntry.content.slice(col).startsWith(suffix)) {
        continue;
      }
      insertions.push({ col, suffix });
    }

    if (insertions.length === 0) {
      continue;
    }

    insertions.sort((a, b) => b.col - a.col);
    let updated = lineEntry.content;
    for (const ins of insertions) {
      updated = `${updated.slice(0, ins.col)}${ins.suffix}${updated.slice(ins.col)}`;
      annotatedCount++;
    }
    lineEntry.content = updated;
  }

  return {
    text: lines.map((l) => `${l.content}${l.eol}`).join(''),
    annotatedCount,
    style,
  };
}
