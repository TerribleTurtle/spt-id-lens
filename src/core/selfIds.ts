import { extname } from 'node:path';
import { parseTree, type Node as JsoncNode, type ParseError } from 'jsonc-parser';
import { buildLineStarts, normalizeMongoId, offsetToLineCol, stripBom } from './json.js';
import { MAX_SCAN_LINE_LENGTH, stripCommentsPreservingPositions } from './scanner.js';
import type { EntityLocation } from './types.js';

const JSON_IDENTITY_KEYS = new Set([
  '_id',
  'id',
  'Id',
  'ID',
  'newId',
  'NewId',
  'customId',
  'CustomId',
]);

const CUSTOM_TEMPLATE_MARKERS = new Set([
  '_props',
  '_type',
  'itemTplToClone',
  'newItem',
  'QuestName',
  'conditions',
]);

const CODE_EXTENSIONS = new Set(['.cs', '.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);

export interface SelfIdOccurrence {
  id: string;
  line: number;
  startCol: number;
  endCol: number;
}

function extractStringNodeLocation(
  text: string,
  lineStarts: readonly number[],
  node: JsoncNode,
  id: string
): SelfIdOccurrence | null {
  const tokenText = text.slice(node.offset, node.offset + node.length);
  const hasQuotes =
    tokenText.length >= 2 && tokenText.startsWith('"') && tokenText.endsWith('"');
  const startOffset = hasQuotes ? node.offset + 1 : node.offset;
  const endOffset = hasQuotes
    ? node.offset + node.length - 1
    : node.offset + node.length;
  const start = offsetToLineCol(lineStarts, startOffset);
  const end = offsetToLineCol(lineStarts, endOffset);
  if (start.line !== end.line) {
    return null;
  }
  return {
    id,
    line: start.line,
    startCol: start.col,
    endCol: end.col,
  };
}

/**
 * Extracts exact 0-based line/column locations for self-declared custom 24-hex IDs
 * from a valid JSON/JSONC file (matching ModDirectoryScanner.JsonInspection.cs).
 */
export function extractJsonSelfIdLocations(text: string): SelfIdOccurrence[] {
  const clean = stripBom(text);
  const errors: ParseError[] = [];
  const root = parseTree(clean, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (!root || errors.length > 0) {
    return [];
  }

  const lineStarts = buildLineStarts(clean);
  const occurrences: SelfIdOccurrence[] = [];
  const stack: JsoncNode[] = [root];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || !node.children) {
      continue;
    }

    if (node.type === 'array') {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const el = node.children[i];
        if (el && (el.type === 'object' || el.type === 'array')) {
          stack.push(el);
        }
      }
      continue;
    }

    if (node.type !== 'object') {
      continue;
    }

    for (let i = node.children.length - 1; i >= 0; i--) {
      const prop = node.children[i];
      if (!prop || prop.type !== 'property' || !prop.children || prop.children.length < 2) {
        continue;
      }
      const keyNode = prop.children[0];
      const valNode = prop.children[1];
      if (!keyNode || !valNode || keyNode.type !== 'string' || typeof keyNode.value !== 'string') {
        continue;
      }

      const key = keyNode.value;
      if (valNode.type === 'string' && typeof valNode.value === 'string' && JSON_IDENTITY_KEYS.has(key)) {
        const norm = normalizeMongoId(valNode.value);
        if (norm) {
          const loc = extractStringNodeLocation(clean, lineStarts, valNode, norm);
          if (loc) {
            occurrences.push(loc);
          }
        }
      } else if (valNode.type === 'object') {
        const keyId = normalizeMongoId(key);
        if (keyId && valNode.children) {
          for (const childProp of valNode.children) {
            const childKeyNode =
              childProp.type === 'property' ? childProp.children?.[0] : undefined;
            if (
              childKeyNode &&
              childKeyNode.type === 'string' &&
              typeof childKeyNode.value === 'string' &&
              CUSTOM_TEMPLATE_MARKERS.has(childKeyNode.value)
            ) {
              const loc = extractStringNodeLocation(clean, lineStarts, keyNode, keyId);
              if (loc) {
                occurrences.push(loc);
              }
              break;
            }
          }
        }
        stack.push(valNode);
      } else if (valNode.type === 'array') {
        stack.push(valNode);
      }
    }
  }

  occurrences.sort((a, b) =>
    a.line !== b.line ? a.line - b.line : a.startCol - b.startCol
  );
  return occurrences;
}

/**
 * Extracts self-declared custom 24-hex IDs from a JSON/JSONC file
 * (matching ModDirectoryScanner.JsonInspection.cs).
 */
export function extractJsonSelfIds(text: string, _sourceLabel = '<json>'): Set<string> {
  const ids = new Set<string>();
  for (const occ of extractJsonSelfIdLocations(text)) {
    ids.add(occ.id);
  }
  return ids;
}

// Matches C#/JS/TS assignments & object/named-arg colons for:
// NewId, newId, CustomId, customId, _id
// Supports:
//  - C# property `{ get; set; } = "..."`
//  - TS type annotation `?: string = "..."`
//  - Quoted keys `"_id": "..."`, `'newId': '...'`
//  - RHS: string literal ("...", @"...", @$"...", $@"...", """...""", '...', `...`), new [ns.]MongoId("..."), C# new("...")
const CODE_SELF_ID_ASSIGN_RE =
  /(?:^|[^\w$])(?:["'`])?(?:NewId|newId|CustomId|customId|_id)(?:["'`])?(?:\s*\??\s*:\s*[A-Za-z0-9_<>.?[\]|,\s]+)?(?:\s*\{[^{}]*\})?\s*(?:=|:)\s*(?:new(?:\s+(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId)?\s*\(\s*)?(?:\$*"""([0-9a-fA-F]{24})"""|(?:@\$|\$@|@|\$)?"([0-9a-fA-F]{24})"|'([0-9a-fA-F]{24})'|`([0-9a-fA-F]{24})`)(?:\s*\))?/gm;

function blankOversizedLines(text: string): string {
  const lines = text.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (line.length > MAX_SCAN_LINE_LENGTH) {
      lines[i] = '';
      changed = true;
    }
  }
  return changed ? lines.join('\n') : text;
}

/**
 * Extracts exact 0-based line/column locations for self-declared custom 24-hex IDs
 * from C#/TS/JS code (matching ModDirectoryScanner.CodeSelfIds.cs).
 */
export function extractCodeSelfIdLocations(text: string, ext: string): SelfIdOccurrence[] {
  const occurrences: SelfIdOccurrence[] = [];
  const boundedText = blankOversizedLines(stripBom(text));
  const stripped = stripCommentsPreservingPositions(boundedText, ext);
  const lineStarts = buildLineStarts(stripped);

  CODE_SELF_ID_ASSIGN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CODE_SELF_ID_ASSIGN_RE.exec(stripped)) !== null) {
    // Reject `==` / `!=` / `<=` / `>=` comparisons
    const fullMatch = match[0];
    const eqIdx = fullMatch.indexOf('=');
    if (eqIdx > 0) {
      const prev = fullMatch.charAt(eqIdx - 1);
      if (prev === '=' || prev === '!' || prev === '<' || prev === '>') {
        continue;
      }
    }
    // Reject trailing operators (`=`, `!`, `+`, `?`) without non-atomic lookahead backtracking.
    let afterIdx = match.index + fullMatch.length;
    while (afterIdx < stripped.length && /\s/.test(stripped.charAt(afterIdx))) {
      afterIdx++;
    }
    const nextNonWs = stripped.charAt(afterIdx);
    if (nextNonWs === '=' || nextNonWs === '!' || nextNonWs === '+' || nextNonWs === '?') {
      continue;
    }

    // Reject ternary `cond ? _id : "id"` without rejecting optional chaining `?.` or nullish `??`
    const lineStart = stripped.lastIndexOf('\n', match.index) + 1;
    const beforeOnLine = stripped.slice(lineStart, match.index);
    if (
      fullMatch.includes(':') &&
      !fullMatch.includes('=') &&
      /(?:^|[^?])\?(?![.?])/.test(beforeOnLine) &&
      !beforeOnLine.includes('{')
    ) {
      continue;
    }

    const captured = match[1] ?? match[2] ?? match[3] ?? match[4];
    const norm = normalizeMongoId(captured);
    if (!norm || !captured) {
      continue;
    }

    const idIdxInMatch = fullMatch.lastIndexOf(captured);
    if (idIdxInMatch < 0) {
      continue;
    }
    const startOffset = match.index + idIdxInMatch;
    const endOffset = startOffset + captured.length;
    const start = offsetToLineCol(lineStarts, startOffset);
    const end = offsetToLineCol(lineStarts, endOffset);
    if (start.line === end.line) {
      occurrences.push({
        id: norm,
        line: start.line,
        startCol: start.col,
        endCol: end.col,
      });
    }
  }

  return occurrences;
}

/**
 * Extracts self-declared custom 24-hex IDs from C#/TS/JS code
 * (matching ModDirectoryScanner.CodeSelfIds.cs).
 */
export function extractCodeSelfIds(text: string, ext: string): Set<string> {
  const ids = new Set<string>();
  for (const occ of extractCodeSelfIdLocations(text, ext)) {
    ids.add(occ.id);
  }
  return ids;
}

export function extractSelfIdLocationsFromFile(
  filePath: string,
  text: string
): Array<EntityLocation & { id: string }> {
  const lowerExt = extname(filePath).toLowerCase();
  let occurrences: SelfIdOccurrence[] = [];
  if (lowerExt === '.json' || lowerExt === '.jsonc') {
    occurrences = extractJsonSelfIdLocations(text);
  } else if (CODE_EXTENSIONS.has(lowerExt)) {
    occurrences = extractCodeSelfIdLocations(text, lowerExt);
  }
  return occurrences.map((occ) => ({
    id: occ.id,
    filePath,
    line: occ.line,
    startCol: occ.startCol,
    endCol: occ.endCol,
  }));
}

export function extractSelfIdsFromFile(filePath: string, text: string): Set<string> {
  const lowerExt = extname(filePath).toLowerCase();
  if (lowerExt === '.json' || lowerExt === '.jsonc') {
    return extractJsonSelfIds(text, filePath);
  }
  if (CODE_EXTENSIONS.has(lowerExt)) {
    return extractCodeSelfIds(text, lowerExt);
  }
  return new Set<string>();
}
