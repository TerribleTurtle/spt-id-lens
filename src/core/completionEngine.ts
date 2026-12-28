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
  itemtoclone: 'item',
  itemtpltoclone: 'item',
  itemtpltocloneid: 'item',
  cloneid: 'item',
  baseitem: 'item',
  baseitemid: 'item',
  itemid: 'item',
  endproduct: 'item',
  roottpl: 'item',
  templateid: 'item',
  defammo: 'item',
  defaultammo: 'item',
  weapon: 'item',
  weapons: 'item',
  ammo: 'item',
  ammos: 'item',
  alloweditems: 'item',
  banneditems: 'item',
  excludeditems: 'item',
  includeditems: 'item',
  itemstoadd: 'item',
  itemstoremove: 'item',
  _encyclopedia: 'item',
  encyclopedia: 'item',
  barter_scheme: 'item',
  barterscheme: 'item',
  _parent: 'node',
  parentid: 'node',
  parent: 'node',
  handbookid: 'handbookCategory',
  handbookparentid: 'handbookCategory',
  handbookparent: 'handbookCategory',
  traderid: 'trader',
  traders: 'trader',
  requiredtid: 'trader',
  fromtraderid: 'trader',
  questid: 'quest',
  quests: 'quest',
  suiteid: 'suit',
  achievementid: 'achievement',
  locationid: 'location',
  locations: 'location',
  maps: 'location',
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
  excludedfilter: 'item',
  idlist: 'item',
  category: 'handbookCategory',
  items: 'item',
  questrequirements: 'quest',
  achievementrequirements: 'achievement',
};

/** SPT-specific collection/variable names safe for C# `.Contains("` / `.Add("` / `== "` triggers. */
const SPT_CSHARP_COLLECTION_HINTS: Readonly<Record<string, EntityKind | undefined>> = {
  ...SPT_ID_KEY_KIND_HINTS,
  mongoids: undefined,
  mongoid: undefined,
  itemtpls: 'item',
  tplids: 'item',
  itemids: 'item',
  questids: 'quest',
  traderids: 'trader',
  parentids: 'node',
  locationids: 'location',
  achievementids: 'achievement',
  suiteids: 'suit',
  template: 'item',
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
const MONGO_CAST_OR_PARSE_BEFORE_QUOTE_RE =
  /(?:\(\s*(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId\s*\)|\b(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId\.(?:Try)?Parse\s*\(|\b(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId\??\s+[A-Za-z_]\w*\s*=)\s*$/;
const ENCLOSING_ARRAY_KEY_RE = /["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?::|=)\s*\[\s*$/;
const ENCLOSING_MONGO_COLLECTION_RE =
  /(?:\bnew\s+(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*<\s*(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId(?:\s*,\s*[^>\n]+)?>\s*(?:\(\s*\))?|\bnew\s+(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId\s*\[\s*\]|(?:(?:[A-Za-z_]\w*\.)*[A-Za-z_]\w*<\s*(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId(?:\s*,\s*[^>\n]+)?>|(?:global::)?(?:[A-Za-z_]\w*\.)*MongoId\s*\[\s*\])\s+[A-Za-z_]\w*\s*=)\s*[\[{]\s*$/;

const CS_SPT_TABLE_INDEXER_PATTERNS: ReadonlyArray<{ re: RegExp; kind: EntityKind; key: string }> = [
  {
    re: /(?:\bGetItems\s*\(\s*\)|\bTemplates\.Items)\s*(?:\[|\.(?:ContainsKey|TryGetValue|Remove|Contains)\s*\()\s*$/,
    kind: 'item',
    key: 'Templates.Items',
  },
  {
    re: /(?:\bGetQuests\s*\(\s*\)|\bTemplates\.Quests)\s*(?:\[|\.(?:ContainsKey|TryGetValue|Remove|Contains)\s*\()\s*$/,
    kind: 'quest',
    key: 'Templates.Quests',
  },
  {
    re: /(?:\bGetTraders\s*\(\s*\)|\.Traders)\s*(?:\[|\.(?:ContainsKey|TryGetValue|Remove|Contains)\s*\()\s*$/,
    kind: 'trader',
    key: 'Traders',
  },
  {
    re: /(?:\bGetLocations\s*\(\s*\)|\.Locations)\s*(?:\[|\.(?:ContainsKey|TryGetValue|Remove|Contains)\s*\()\s*$/,
    kind: 'location',
    key: 'Locations',
  },
  {
    re: /\bTemplates\.Customization\s*(?:\[|\.(?:ContainsKey|TryGetValue|Remove|Contains)\s*\()\s*$/,
    kind: 'customization',
    key: 'Templates.Customization',
  },
  {
    re: /\bTemplates\.Achievements\s*(?:\[|\.(?:ContainsKey|TryGetValue|Remove|Contains)\s*\()\s*$/,
    kind: 'achievement',
    key: 'Templates.Achievements',
  },
];

const CS_SPT_COLLECTION_METHOD_RE =
  /\b([A-Za-z_][A-Za-z0-9_]*)\.(?:Contains|Add|Remove|ContainsKey|TryGetValue)\s*\(\s*$/;
const CS_SPT_COMPARISON_RE =
  /(?:\.|^|[^A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)(?:\s*(?:==|!=)\s*|\.Equals\s*\(\s*)$/;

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

const DICT_KEY_BRACKET_RE = /(?:^|[{,])\s*\[\s*$/;
const MAX_REGEX_PREFIX_WINDOW = 512;
const MAX_LOOKBACK_LINE_CHARS = 2_000;

function findEnclosingContainerContext(
  linesBefore: readonly string[],
  beforeQuoteOnLine: string,
  ext = '.jsonc'
): { key: string; preferredKind?: EntityKind } | null {
  // Scan backwards up to 250 comment/string-stripped lines tracking bracket & brace depth,
  // skipping oversized minified lines and slicing regex prefixes to a bounded window.
  const boundedLinesBefore = linesBefore
    .slice(-MAX_ARRAY_LOOKBACK_LINES)
    .map((line) => (line.length > MAX_LOOKBACK_LINE_CHARS ? '' : line));
  const boundedCurrentPrefix =
    beforeQuoteOnLine.length > MAX_LOOKBACK_LINE_CHARS
      ? beforeQuoteOnLine.slice(-MAX_LOOKBACK_LINE_CHARS)
      : beforeQuoteOnLine;
  const joined = [...boundedLinesBefore, boundedCurrentPrefix].join('\n');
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
          const prefixUpToBracket = line.slice(Math.max(0, ci + 1 - MAX_REGEX_PREFIX_WINDOW), ci + 1);
          const arrMatch = ENCLOSING_ARRAY_KEY_RE.exec(prefixUpToBracket);
          if (arrMatch?.[1]) {
            const keyLower = arrMatch[1].toLowerCase();
            if (Object.hasOwn(SPT_ID_KEY_KIND_HINTS, keyLower)) {
              return {
                key: arrMatch[1],
                preferredKind: SPT_ID_KEY_KIND_HINTS[keyLower],
              };
            }
          }
          if (ENCLOSING_MONGO_COLLECTION_RE.test(prefixUpToBracket)) {
            return { key: 'MongoId' };
          }
          // Allow C# Dictionary<MongoId, ...> { [ "id" ] = value } key indexers to continue out to `{`
          if (DICT_KEY_BRACKET_RE.test(prefixUpToBracket)) {
            continue;
          }
          return null;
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
          const prefixUpToBrace = line.slice(Math.max(0, ci + 1 - MAX_REGEX_PREFIX_WINDOW), ci + 1);
          if (ENCLOSING_MONGO_COLLECTION_RE.test(prefixUpToBrace)) {
            return { key: 'MongoId' };
          }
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
    const beforeQuoteWindow = beforeQuote.slice(-MAX_REGEX_PREFIX_WINDOW);

    // 1. Direct `"_tpl": "` / `traderId = "`
    const directMatch = DIRECT_KEY_BEFORE_QUOTE_RE.exec(beforeQuoteWindow);
    if (directMatch?.[1]) {
      const keyLower = directMatch[1].toLowerCase();
      if (Object.hasOwn(SPT_ID_KEY_KIND_HINTS, keyLower)) {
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

    // 2. C# `new MongoId("`, `(MongoId)"`, `MongoId.Parse("`, `MongoId id = "`
    if (
      MONGO_CTOR_BEFORE_QUOTE_RE.test(beforeQuoteWindow) ||
      MONGO_CAST_OR_PARSE_BEFORE_QUOTE_RE.test(beforeQuoteWindow)
    ) {
      return {
        isSptKeyContext: true,
        inQuotes: true,
        queryPrefix,
        replaceStartCol,
        replaceEndCol,
        matchedKey: 'MongoId',
      };
    }

    // 3. C# SPT table indexers & lookup methods (`Templates.Items["`, `GetQuests().ContainsKey("`, etc.)
    for (const pattern of CS_SPT_TABLE_INDEXER_PATTERNS) {
      if (pattern.re.test(beforeQuoteWindow)) {
        return {
          isSptKeyContext: true,
          inQuotes: true,
          queryPrefix,
          replaceStartCol,
          replaceEndCol,
          preferredKind: pattern.kind,
          matchedKey: pattern.key,
        };
      }
    }

    // 4. C# known SPT ID collection `.Contains("` / `.Add("` / `.Remove("` / `.ContainsKey("` / `.TryGetValue("`
    const collMethodMatch = CS_SPT_COLLECTION_METHOD_RE.exec(beforeQuoteWindow);
    if (collMethodMatch?.[1]) {
      const collLower = collMethodMatch[1].toLowerCase();
      if (Object.hasOwn(SPT_CSHARP_COLLECTION_HINTS, collLower)) {
        return {
          isSptKeyContext: true,
          inQuotes: true,
          queryPrefix,
          replaceStartCol,
          replaceEndCol,
          preferredKind: SPT_CSHARP_COLLECTION_HINTS[collLower],
          matchedKey: collMethodMatch[1],
        };
      }
    }

    // 5. C# known SPT ID property comparison (`item.Template == "`, `item.Parent.Equals("`)
    const compMatch = CS_SPT_COMPARISON_RE.exec(beforeQuoteWindow);
    if (compMatch?.[1]) {
      const propLower = compMatch[1].toLowerCase();
      if (Object.hasOwn(SPT_CSHARP_COLLECTION_HINTS, propLower)) {
        return {
          isSptKeyContext: true,
          inQuotes: true,
          queryPrefix,
          replaceStartCol,
          replaceEndCol,
          preferredKind: SPT_CSHARP_COLLECTION_HINTS[propLower],
          matchedKey: compMatch[1],
        };
      }
    }

    // 6. Enclosing SPT array key or C# MongoId collection initializer (`HashSet<MongoId>`, `Dictionary<MongoId, T>`, etc.)
    const container = findEnclosingContainerContext(linesBefore, beforeQuote, ext);
    if (container) {
      return {
        isSptKeyContext: true,
        inQuotes: true,
        queryPrefix,
        replaceStartCol,
        replaceEndCol,
        preferredKind: container.preferredKind,
        matchedKey: container.key,
      };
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
