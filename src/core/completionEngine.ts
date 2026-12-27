import { searchEntities } from './search.js';
import type { CompactEntity, EntityKind } from './types.js';

export const MAX_COMPLETION_ITEMS = 50;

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

function findEnclosingArrayKey(linesBefore: readonly string[], beforeQuoteOnLine: string): string | null {
  // Scan backwards up to 25 lines tracking bracket depth to see if we're directly inside `"someKey": [ ...`
  let bracketDepth = 0;
  const combined = [...linesBefore.slice(-25), beforeQuoteOnLine];

  for (let li = combined.length - 1; li >= 0; li--) {
    const line = combined[li] ?? '';
    for (let ci = line.length - 1; ci >= 0; ci--) {
      const ch = line.charAt(ci);
      if (ch === ']') {
        bracketDepth++;
      } else if (ch === '[') {
        if (bracketDepth === 0) {
          const prefixUpToBracket = line.slice(0, ci + 1);
          const m = ENCLOSING_ARRAY_KEY_RE.exec(prefixUpToBracket);
          return m?.[1] ?? null;
        }
        bracketDepth--;
      } else if (ch === '{' && bracketDepth === 0) {
        return null;
      }
    }
  }
  return null;
}

export function analyzeCompletionContext(
  linesBefore: readonly string[],
  currentLine: string,
  col: number
): CompletionContextAnalysis {
  const beforeCursor = currentLine.slice(0, col);
  const afterCursor = currentLine.slice(col);

  // Determine whether cursor is inside a double or single quoted string on this line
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
    const arrayKey = findEnclosingArrayKey(linesBefore, beforeQuote);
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

export function buildCompletionCandidates(params: {
  entities: readonly CompactEntity[];
  linesBefore: readonly string[];
  currentLine: string;
  col: number;
  triggeredByQuote: boolean;
  limit?: number;
}): CompletionCandidatesResult | null {
  const ctx = analyzeCompletionContext(params.linesBefore, params.currentLine, params.col);

  // 1. Automatic quote triggers (`"` / `'`) are strictly gated to recognized SPT contexts.
  if (params.triggeredByQuote && !ctx.isSptKeyContext) {
    return null;
  }

  // 2. Outside string literals, VS Code's quickSuggestions fires `Invoke` on every identifier
  //    keystroke (`const`, `return`, etc.). Only offer SPT completions outside quotes when
  //    typing a 6+ hex prefix or an explicit `@kind` filter so we never hijack normal coding.
  if (!ctx.inQuotes && !BARE_HEX_OR_FILTER_RE.test(ctx.queryPrefix)) {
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
