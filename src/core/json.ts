import { readFileSync } from 'node:fs';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

export type JsonRecord = Record<string, unknown>;

const MONGO_ID_EXACT_RE = /^[0-9a-fA-F]{24}$/;

export function normalizeMongoId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  if (!MONGO_ID_EXACT_RE.test(value)) {
    return null;
  }
  return value.toLowerCase();
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function buildLineStarts(text: string): number[] {
  const starts: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

export function offsetToLineCol(
  lineStarts: readonly number[],
  offset: number
): { line: number; col: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((lineStarts[mid] ?? 0) <= offset) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return { line: lo, col: offset - (lineStarts[lo] ?? 0) };
}

export interface LineColSpan {
  line: number;
  startCol: number;
  endCol: number;
}

/**
 * Computes the single-line 0-based line/column span for a `jsonc-parser` string node
 * (excluding surrounding quotes). Pass `prefixLength` to highlight a leading substring
 * such as the 24-hex ID in `"<id> Name"` suffix keys.
 */
export function getJsoncStringSpan(
  cleanText: string,
  lineStarts: readonly number[],
  node: { offset: number; length: number },
  prefixLength?: number
): LineColSpan | null {
  const tokenText = cleanText.slice(node.offset, node.offset + node.length);
  const hasQuotes =
    tokenText.length >= 2 && tokenText.startsWith('"') && tokenText.endsWith('"');
  const startOffset = hasQuotes ? node.offset + 1 : node.offset;
  const endOffset =
    prefixLength !== undefined
      ? startOffset + prefixLength
      : hasQuotes
        ? node.offset + node.length - 1
        : node.offset + node.length;
  const start = offsetToLineCol(lineStarts, startOffset);
  const end = offsetToLineCol(lineStarts, endOffset);
  if (start.line !== end.line) {
    return null;
  }
  return { line: start.line, startCol: start.col, endCol: end.col };
}

export function parseJsoncText(text: string, sourceLabel: string): unknown {
  const clean = stripBom(text);
  try {
    return JSON.parse(clean);
  } catch {
    // Fall back to permissive JSONC parser for comments and trailing commas.
  }
  const errors: ParseError[] = [];
  const parsed: unknown = parseJsonc(clean, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) {
    const first = errors[0];
    throw new Error(
      `Failed to parse JSONC in ${sourceLabel} (error code ${first?.error ?? 'unknown'} at offset ${first?.offset ?? 0}).`
    );
  }
  return parsed;
}

export function readJsoncFile(filePath: string): unknown {
  const raw = readFileSync(filePath, 'utf8');
  return parseJsoncText(raw, filePath);
}

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getString(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

export function getNonEmptyString(record: JsonRecord, key: string): string | undefined {
  const value = record[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function getNumber(record: JsonRecord, key: string): number | undefined {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function getBoolean(record: JsonRecord, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === 'boolean' ? value : undefined;
}

export function getRecord(record: JsonRecord, key: string): JsonRecord | undefined {
  const value = record[key];
  return isRecord(value) ? value : undefined;
}

export function getArray(record: JsonRecord, key: string): unknown[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
}

/** Case-insensitive property lookup on a JSON object. */
export function getPropertyCI(record: JsonRecord, targetKey: string): unknown {
  if (Object.hasOwn(record, targetKey)) {
    return record[targetKey];
  }
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(record)) {
    if (k.toLowerCase() === lower) {
      return v;
    }
  }
  return undefined;
}
