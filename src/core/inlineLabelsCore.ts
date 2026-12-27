import { formatInlineLabel } from './compactIndex.js';
import { MAX_SCAN_LINE_LENGTH, scanMongoIdOccurrences } from './scanner.js';
import type { CompactEntity } from './types.js';

export const MAX_INLINE_LABELS_PER_VIEWPORT = 200;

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

export interface ComputeInlineLabelsInput {
  text: string;
  ext: string;
  visibleRanges: readonly LineRange[];
  lookup: (id: string) => CompactEntity | undefined;
  maxLabels?: number;
  maxLineLength?: number;
}

export function computeViewportInlineLabels(
  input: ComputeInlineLabelsInput
): InlineLabelDecoration[] {
  const maxLabels = input.maxLabels ?? MAX_INLINE_LABELS_PER_VIEWPORT;
  const maxLineLength = input.maxLineLength ?? MAX_SCAN_LINE_LENGTH;
  if (maxLabels <= 0 || input.visibleRanges.length === 0) {
    return [];
  }

  const decorations: InlineLabelDecoration[] = [];
  const seenPositions = new Set<string>();

  for (const range of input.visibleRanges) {
    if (decorations.length >= maxLabels) {
      break;
    }
    const occurrences = scanMongoIdOccurrences(input.text, input.ext, {
      startLine: range.startLine,
      endLine: range.endLine,
      maxLineLength,
      stripComments: true,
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
