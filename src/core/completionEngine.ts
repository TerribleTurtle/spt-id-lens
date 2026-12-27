import { stripCommentsPreservingPositions } from './scanner.js';
import { searchEntities } from './search.js';
import type { CompactEntity, EntityKind } from './types.js';

export const MAX_COMPLETION_ITEMS = 50;
export const MAX_ARRAY_LOOKBACK_LINES = 250;

/** JSON/code keys that directly hold an SPT 24-hex ID value or array of IDs. */
const SPT_ID_KEY_KIND_HINTS: Readonly<Record<string, EntityKind | undefined>> = {
  _tpl: 'item',
  tpl: 'item',
  itemtpl: 'item',
  itemtpltoclone: 'item',
  itemtpltocloneid: 'item',
  itemid: 'item',
  endproduct: 'item',
  roottpl: 'item',
  templateid: 'item',
  _parent: 'node',
  parentid: 'item',
  parent: 'node',
  traderid: 'trader',
  requiredtid: 'trader',
  fromtraderid: 'trader',
  questid: 'quest',
  suiteid: 'suit',
  achievementid: 'achievement',
  locationid: 'location',
  storychapterid: 'storyChapter',
  chapterid: 'storyChapter',
  watchedids: undefined,
  ignoredids: undefined,
  watchedparents: 'node',
  accesskeys: 'item',
  accesskeyspve: 'item',
  blacklist: 'item',
  whitelist: 'item',
  filter: 'item',
  idlist: 'item',
  category: 'handbookCategory',
  items: 'item',
  questrequirements: 'quest',
  achievementrequirements: 'achievement',
};

export interface CompletionContextAnalysis {
  /** Whether the cursor is inside a recognized SPT key/value/array or MongoId constructor. */
  isSptKeyContext: boolean;
  /** Whether the cursor is inside a string literal quote ("..." or '...'). */
  inQuotes: boolean;
  /** Current text prefix typed after the opening quote (or bare word). */
  queryPrefix: string;
  /** 0-based start column of the replacement range on the current line. */
  replaceStartCol: number;
  /** 0-based end column of the replacement range on the current line. */
  replaceEndCol: number;
  /** Optional entity kind boost inferred from the JSON/code key name. */
  preferredKind?: EntityKind;
  /** Matched key name if any (for diagnostics/debugging). */
  matchedKey?: string;
}

const DIRECT_KEY_BEFORE_QUOTE_RE = /["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?::|=)\s*$/;
const MONGO_CTOR_BEFORE_QUOTE_RE = /\bnew(?:\s+(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId)?\s*\(\s*$/;
const ENCLOSING_ARRAY_KEY_RE = /["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?::|=)\s*\[\s*$/;

function isBracketOrBrace(ch: string): boolean {
  return ch === '[' || ch === ']' || ch === '{' || ch === '}';
}

/**
 * Masks structural brackets/braces inside string literals while keeping key names intact
 * so reverse array lookback ignores `{` / `]` inside quoted values.
 */
function maskStringBrackets(commentStripped: string, ext: string): string {
  const lowerExt = ext.toLowerCase();
  const isCSharp = lowerExt === '.cs';
  const isJson = lowerExt === '.json' || lowerExt === '.jsonc';
  const len = commentStripped.length;
  const out = commentStripped.split('');
  let i = 0;

  while (i < len) {
    const ch = commentStripped[i] ?? '';
    const next = i + 1 < len ? (commentStripped[i + 1] ?? '') : '';

    // C# raw string literal """..."""
    if (isCSharp && ch === '"' && i + 2 < len && commentStripped[i + 1] === '"' && commentStripped[i + 2] === '"') {
      let quoteCount = 3;
      while (i + quoteCount < len && commentStripped[i + quoteCount] === '"') {
        quoteCount++;
      }
      i += quoteCount;
      while (i < len) {
        const c = commentStripped[i] ?? '';
        if (c === '"') {
          let closeCount = 1;
          while (i + closeCount < len && commentStripped[i + closeCount] === '"') {
            closeCount++;
          }
          i += closeCount;
          if (closeCount >= quoteCount) {
            break;
          }
          continue;
        }
        if (isBracketOrBrace(c)) {
          out[i] = ' ';
        }
        i++;
      }
      continue;
    }

    // C# verbatim / verbatim-interpolated string @"...", @$"...", $@"..."
    if (
      isCSharp &&
      ((ch === '@' && next === '"') ||
        (ch === '@' && next === '$' && i + 2 < len && commentStripped[i + 2] === '"') ||
        (ch === '$' && next === '@' && i + 2 < len && commentStripped[i + 2] === '"'))
    ) {
      i += next === '"' ? 2 : 3;
      while (i < len) {
        const c = commentStripped[i] ?? '';
        if (c === '"') {
          if (i + 1 < len && commentStripped[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (isBracketOrBrace(c)) {
          out[i] = ' ';
        }
        i++;
      }
      continue;
    }

    if (ch === '"' || (!isJson && (ch === "'" || (!isCSharp && ch === '`')))) {
      const quote = ch;
      i++;
      while (i < len) {
        const c = commentStripped[i] ?? '';
        if (c === '\\' && i + 1 < len) {
          if (isBracketOrBrace(commentStripped[i + 1] ?? '')) {
            out[i + 1] = ' ';
          }
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        if ((c === '\n' || c === '\r') && quote !== '`') {
          i++;
          break;
        }
        if (isBracketOrBrace(c)) {
          out[i] = ' ';
        }
        i++;
      }
      continue;
    }

    i++;
  }

  return out.join('');
}

function findEnclosingArrayKey(
  linesBefore: readonly string[],
  beforeQuoteOnLine: string,
  ext = '.jsonc'
): string | null {
  // Scan backwards up to 250 comment/string-stripped lines tracking bracket & brace depth
  const joined = [...linesBefore.slice(-MAX_ARRAY_LOOKBACK_LINES), beforeQuoteOnLine].join('\n');
  const stripped = stripCommentsPreservingPositions(joined, ext);
  const masked = maskStringBrackets(stripped, ext);
  const combined = masked.split('\n');

  let bracketDepth = 0;
  let braceDepth = 0;

  for (let li = combined.length - 1; li >= 0; li--) {
    const line = combined[li] ?? '';
    for (let ci = line.length - 1; ci >= 0; ci--) {
      const ch = line.charAt(ci);
      if (ch === ']') {
        bracketDepth++;
      } else if (ch === '[') {
        if (bracketDepth === 0 && braceDepth === 0) {
          const prefixUpToBracket = line.slice(0, ci + 1);
          const m = ENCLOSING_ARRAY_KEY_RE.exec(prefixUpToBracket);
          return m?.[1] ?? null;
        }
        if (bracketDepth > 0) {
          bracketDepth--;
        }
      } else if (ch === '}') {
        braceDepth++;
      } else if (ch === '{') {
        if (braceDepth > 0) {
          braceDepth--;
        } else if (bracketDepth === 0) {
          return null;
        }
      }
    }
  }
  return null;
}

function findActiveQuoteBeforeCursor(
  beforeCursor: string
): { activeQuote: '"' | "'" | null; quoteStartIdx: number } {
  let activeQuote: '"' | "'" | null = null;
  let quoteStartIdx = -1;
  for (let i = 0; i < beforeCursor.length; i++) {
    const ch = beforeCursor.charAt(i);
    if (ch === '\\' && activeQuote !== null) {
      i++;
      continue;
    }
    if (activeQuote === null && (ch === '"' || ch === "'")) {
      activeQuote = ch;
      quoteStartIdx = i;
    } else if (activeQuote !== null && ch === activeQuote) {
      activeQuote = null;
      quoteStartIdx = -1;
    }
  }
  return { activeQuote, quoteStartIdx };
}

export function isCursorInQuotes(currentLine: string, col: number): boolean {
  return findActiveQuoteBeforeCursor(currentLine.slice(0, col)).activeQuote !== null;
}

export function analyzeCompletionContext(
  linesBefore: readonly string[],
  currentLine: string,
  col: number,
  ext = '.jsonc'
): CompletionContextAnalysis {
  const beforeCursor = currentLine.slice(0, col);
  const afterCursor = currentLine.slice(col);

  const { activeQuote, quoteStartIdx } = findActiveQuoteBeforeCursor(beforeCursor);

  if (activeQuote !== null && quoteStartIdx >= 0) {
    const queryPrefix = beforeCursor.slice(quoteStartIdx + 1);
    const replaceStartCol = quoteStartIdx + 1;
    let replaceEndCol = col;
    for (let i = 0; i < afterCursor.length; i++) {
      const ch = afterCursor.charAt(i);
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === activeQuote) {
        replaceEndCol = col + i;
        break;
      }
    }

    const beforeQuote = beforeCursor.slice(0, quoteStartIdx);

    // 1. Direct `"_tpl": "` / `traderId = "`
    const directMatch = DIRECT_KEY_BEFORE_QUOTE_RE.exec(beforeQuote);
    if (directMatch?.[1]) {
      const keyLower = directMatch[1].toLowerCase();
      if (keyLower in SPT_ID_KEY_KIND_HINTS) {
        return {
          isSptKeyContext: true,
          inQuotes: true,
          queryPrefix,
          replaceStartCol,
          replaceEndCol,
          preferredKind: SPT_ID_KEY_KIND_HINTS[keyLower],
          matchedKey: directMatch[1],
        };
      }
    }

    // 2. `new MongoId("`
    if (MONGO_CTOR_BEFORE_QUOTE_RE.test(beforeQuote)) {
      return {
        isSptKeyContext: true,
        inQuotes: true,
        queryPrefix,
        replaceStartCol,
        replaceEndCol,
        matchedKey: 'MongoId',
      };
    }

    // 3. Inside array of an SPT list key (`"watchedIds": [ "` / `"ignoredIds": [ "abc", "` )
    const arrayKey = findEnclosingArrayKey(linesBefore, beforeQuote, ext);
    if (arrayKey) {
      const keyLower = arrayKey.toLowerCase();
      if (keyLower in SPT_ID_KEY_KIND_HINTS) {
        return {
          isSptKeyContext: true,
          inQuotes: true,
          queryPrefix,
          replaceStartCol,
          replaceEndCol,
          preferredKind: SPT_ID_KEY_KIND_HINTS[keyLower],
          matchedKey: arrayKey,
        };
      }
    }

    return {
      isSptKeyContext: false,
      inQuotes: true,
      queryPrefix,
      replaceStartCol,
      replaceEndCol,
    };
  }

  // Not in quotes: find bare token around cursor (for manual Ctrl+Space invocation)
  let start = col;
  while (start > 0 && /[A-Za-z0-9_@-]/.test(currentLine.charAt(start - 1))) {
    start--;
  }
  let end = col;
  while (end < currentLine.length && /[A-Za-z0-9_-]/.test(currentLine.charAt(end))) {
    end++;
  }

  return {
    isSptKeyContext: false,
    inQuotes: false,
    queryPrefix: currentLine.slice(start, col),
    replaceStartCol: start,
    replaceEndCol: end,
  };
}

export interface CompletionCandidatesResult {
  items: CompactEntity[];
  isIncomplete: true;
  context: CompletionContextAnalysis;
  /** True when inside a recognized SPT key/array/MongoId ctor (safe to rank first). */
  prioritizeResults: boolean;
}

const BARE_HEX_OR_FILTER_RE = /^(?:[0-9a-fA-F]{6,}|@[a-zA-Z]*)$/;

export function shouldOfferCompletions(
  ctx: CompletionContextAnalysis,
  triggeredByQuote: boolean
): boolean {
  // 1. Automatic quote triggers (`"` / `'`) are strictly gated to recognized SPT contexts.
  if (triggeredByQuote && !ctx.isSptKeyContext) {
    return false;
  }

  // 2. Outside string literals, VS Code's quickSuggestions fires `Invoke` on every identifier
  //    keystroke (`const`, `return`, etc.). Only offer SPT completions outside quotes when
  //    typing a 6+ hex prefix or an explicit `@kind` filter so we never hijack normal coding.
  if (!ctx.inQuotes && !BARE_HEX_OR_FILTER_RE.test(ctx.queryPrefix)) {
    return false;
  }

  return true;
}

export function buildCompletionCandidates(params: {
  entities: readonly CompactEntity[];
  linesBefore: readonly string[];
  currentLine: string;
  col: number;
  triggeredByQuote: boolean;
  ext?: string;
  context?: CompletionContextAnalysis;
  limit?: number;
}): CompletionCandidatesResult | null {
  const ctx =
    params.context ??
    analyzeCompletionContext(params.linesBefore, params.currentLine, params.col, params.ext);

  if (!shouldOfferCompletions(ctx, params.triggeredByQuote)) {
    return null;
  }

  const limit = Math.min(params.limit ?? MAX_COMPLETION_ITEMS, MAX_COMPLETION_ITEMS);
  const { hits } = searchEntities(params.entities, ctx.queryPrefix, {
    limit,
    preferredKind: ctx.preferredKind,
  });

  return {
    items: hits,
    isIncomplete: true,
    context: ctx,
    prioritizeResults: ctx.isSptKeyContext,
  };
}
