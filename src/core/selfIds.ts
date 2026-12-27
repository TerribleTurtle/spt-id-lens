import { extname } from 'node:path';
import { isRecord, normalizeMongoId, parseJsoncText } from './json.js';
import { MAX_SCAN_LINE_LENGTH, stripCommentsPreservingPositions } from './scanner.js';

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

/**
 * Extracts self-declared custom 24-hex IDs from a JSON/JSONC file
 * (matching ModDirectoryScanner.JsonInspection.cs).
 */
export function extractJsonSelfIds(text: string, sourceLabel = '<json>'): Set<string> {
  const ids = new Set<string>();
  let root: unknown;
  try {
    root = parseJsoncText(text, sourceLabel);
  } catch {
    return ids;
  }

  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const el of node) {
        if (el !== null && typeof el === 'object') {
          stack.push(el);
        }
      }
      continue;
    }
    if (!isRecord(node)) {
      continue;
    }

    for (const [key, val] of Object.entries(node)) {
      if (typeof val === 'string' && JSON_IDENTITY_KEYS.has(key)) {
        const norm = normalizeMongoId(val);
        if (norm) {
          ids.add(norm);
        }
      } else if (isRecord(val)) {
        const keyId = normalizeMongoId(key);
        if (keyId) {
          for (const childKey of Object.keys(val)) {
            if (CUSTOM_TEMPLATE_MARKERS.has(childKey)) {
              ids.add(keyId);
              break;
            }
          }
        }
        stack.push(val);
      } else if (Array.isArray(val)) {
        stack.push(val);
      }
    }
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
 * Extracts self-declared custom 24-hex IDs from C#/TS/JS code
 * (matching ModDirectoryScanner.CodeSelfIds.cs).
 */
export function extractCodeSelfIds(text: string, ext: string): Set<string> {
  const ids = new Set<string>();
  const boundedText = blankOversizedLines(text);
  const stripped = stripCommentsPreservingPositions(boundedText, ext);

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
    // Reject ternary branches (`cond ? _id : "deadbeef..."`) where `:` precedes the match
    // on an expression that isn't a key-value literal, and reject trailing operators (`=`, `!`, `+`, `?`)
    // without non-atomic whitespace lookahead backtracking.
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
    if (norm) {
      ids.add(norm);
    }
  }

  return ids;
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
