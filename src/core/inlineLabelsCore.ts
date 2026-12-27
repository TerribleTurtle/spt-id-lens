import { formatInlineLabel } from './compactIndex.js';
import {
  MAX_SCAN_LINE_LENGTH,
  prepareScanLines,
  scanPreparedLines,
} from './scanner.js';
import type { CompactEntity } from './types.js';

export const MAX_INLINE_LABELS_PER_VIEWPORT = 200;

export const PLAIN_TEXT_LABEL_EXTENSIONS: ReadonlySet<string> = new Set([
  '.log',
  '.txt',
  '.md',
  '.markdown',
]);

export const PLAIN_TEXT_LANGUAGE_IDS: ReadonlySet<string> = new Set([
  'plaintext',
  'log',
  'markdown',
]);

export function shouldStripCommentsForInlineLabels(
  ext: string,
  languageId?: string
): boolean {
  const lowerExt = ext.toLowerCase();
  if (PLAIN_TEXT_LABEL_EXTENSIONS.has(lowerExt)) {
    return false;
  }
  if (languageId && PLAIN_TEXT_LANGUAGE_IDS.has(languageId.toLowerCase())) {
    return false;
  }
  return true;
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

export interface InlineLabelDecoration {
  id: string;
  line: number;
  startCol: number;
  endCol: number;
  label: string;
}

interface ComputeInlineLabelsBase {
  ext: string;
  languageId?: string;
  stripComments?: boolean;
  visibleRanges: readonly LineRange[];
  lookup: (id: string) => CompactEntity | undefined;
  maxLabels?: number;
  maxLineLength?: number;
}

export type ComputeInlineLabelsInput =
  | (ComputeInlineLabelsBase & { text: string; strippedLines?: readonly string[] })
  | (ComputeInlineLabelsBase & { text?: string; strippedLines: readonly string[] });

/**
 * Splits and optionally comment-strips a document once so viewport scrolls can
 * slice lines without re-scanning or re-allocating the full buffer.
 */
export function prepareInlineLabelLines(
  text: string,
  ext: string,
  maxLineLength = MAX_SCAN_LINE_LENGTH,
  options: { stripComments?: boolean; languageId?: string } = {}
): readonly string[] {
  const stripComments =
    options.stripComments ?? shouldStripCommentsForInlineLabels(ext, options.languageId);
  return prepareScanLines(text, ext, {
    maxLineLength,
    stripComments,
  });
}

export function computeViewportInlineLabels(
  input: ComputeInlineLabelsInput
): InlineLabelDecoration[] {
  const maxLabels = input.maxLabels ?? MAX_INLINE_LABELS_PER_VIEWPORT;
  const maxLineLength = input.maxLineLength ?? MAX_SCAN_LINE_LENGTH;
  if (maxLabels <= 0 || input.visibleRanges.length === 0) {
    return [];
  }

  let strippedLines = input.strippedLines;
  if (!strippedLines) {
    let maxEndLine = 0;
    for (const range of input.visibleRanges) {
      if (range.endLine > maxEndLine) {
        maxEndLine = range.endLine;
      }
    }
    const stripComments =
      input.stripComments ?? shouldStripCommentsForInlineLabels(input.ext, input.languageId);
    strippedLines = prepareScanLines(input.text ?? '', input.ext, {
      maxLineLength,
      stripComments,
      maxEndLine,
    });
  }

  const decorations: InlineLabelDecoration[] = [];
  const seenPositions = new Set<string>();

  for (const range of input.visibleRanges) {
    if (decorations.length >= maxLabels) {
      break;
    }
    const occurrences = scanPreparedLines(strippedLines, {
      startLine: range.startLine,
      endLine: range.endLine,
      maxLineLength,
    });

    for (const occ of occurrences) {
      if (decorations.length >= maxLabels) {
        break;
      }
      const posKey = `${occ.line}:${occ.startCol}`;
      if (seenPositions.has(posKey)) {
        continue;
      }
      const entity = input.lookup(occ.id);
      if (!entity) {
        continue;
      }
      seenPositions.add(posKey);
      const shortLabel = formatInlineLabel(entity);
      const display = shortLabel.length > 48 ? `${shortLabel.slice(0, 45)}...` : shortLabel;
      decorations.push({
        id: occ.id,
        line: occ.line,
        startCol: occ.startCol,
        endCol: occ.endCol,
        label: display,
      });
    }
  }

  return decorations;
}
