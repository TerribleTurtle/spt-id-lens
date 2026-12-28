import type { CompactIndex } from './compactIndex.js';
import { ENTITY_KIND_LABELS, type CompactEntity, type EntityKind } from './types.js';

export const DEFAULT_SEARCH_LIMIT = 50;

export interface SearchOptions {
  limit?: number;
  preferredKind?: EntityKind;
  includeStructural?: boolean;
  parentChildrenMap?: ReadonlyMap<string, readonly CompactEntity[]>;
}

export interface SearchResult {
  hits: CompactEntity[];
  totalMatches: number;
  hasMore: boolean;
}

export const STRUCTURAL_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  'itemSlot',
  'itemPrototype',
  'questCondition',
  'questVariable',
  'config',
]);

export const MAX_SEARCH_QUERY_CHARS = 512;
const MAX_PARENT_FILTERS = 10;
const MAX_TEXT_TOKENS = 20;

/** Container kinds traversed recursively during descendant expansion and eligible for bulk insert. */
export const BULK_PARENT_KINDS: ReadonlySet<EntityKind> = new Set<EntityKind>([
  'node',
  'customizationNode',
  'handbookCategory',
]);

const PARENT_QUERY_CAPABLE_KINDS = new Set<EntityKind>([
  ...BULK_PARENT_KINDS,
  'trader',
]);

const KIND_PRIORITY: Readonly<Partial<Record<EntityKind, number>>> = {
  item: 40,
  quest: 36,
  trader: 35,
  location: 34,
  custom: 33,
  achievement: 30,
  customization: 28,
  itemPreset: 26,
  hideoutArea: 25,
  hideoutRecipe: 24,
  handbookCategory: 22,
  suit: 20,
  node: 18,
  storyChapter: 16,
  hideoutCustomisation: 14,
  customizationNode: 12,
  itemSlot: 4,
  questCondition: 3,
  questVariable: 2,
  itemPrototype: 1,
  config: 1,
};

const FILTER_ALIASES: Readonly<Record<string, readonly EntityKind[]>> = {
  item: ['item', 'node'],
  items: ['item', 'node'],
  node: ['node'],
  nodes: ['node'],
  quest: ['quest', 'storyChapter'],
  quests: ['quest', 'storyChapter'],
  trader: ['trader'],
  traders: ['trader'],
  location: ['location'],
  locations: ['location'],
  map: ['location'],
  maps: ['location'],
  hideout: ['hideoutArea', 'hideoutRecipe', 'hideoutCustomisation'],
  preset: ['itemPreset'],
  presets: ['itemPreset'],
  achievement: ['achievement'],
  achievements: ['achievement'],
  suit: ['suit'],
  suits: ['suit'],
  customization: ['customization', 'customizationNode'],
  handbook: ['handbookCategory'],
  slot: ['itemSlot'],
  slots: ['itemSlot'],
};

const CUSTOM_SOURCE_ALIASES = new Set(['custom', 'sptids']);
const PARENT_FILTER_PREFIX = '@parent:';

/** Canonical Quick Search `@kind ` prefix for each searchable entity kind. */
export const KIND_TO_SEARCH_PREFIX: Readonly<Partial<Record<EntityKind, string>>> = {
  item: '@item ',
  node: '@node ',
  quest: '@quest ',
  storyChapter: '@quest ',
  trader: '@trader ',
  location: '@location ',
  hideoutArea: '@hideout ',
  hideoutRecipe: '@hideout ',
  hideoutCustomisation: '@hideout ',
  itemPreset: '@preset ',
  achievement: '@achievement ',
  suit: '@suit ',
  customization: '@customization ',
  customizationNode: '@customization ',
  handbookCategory: '@handbook ',
  itemSlot: '@slot ',
};

export interface ParsedQuery {
  kindFilter: Set<EntityKind> | null;
  includeCustomSource: boolean;
  parentFilters: string[];
  hasEmptyParentFilter: boolean;
  text: string;
  tokens: string[];
}

function tokenizeSearchQuery(input: string): string[] {
  const parts: string[] = [];
  let i = 0;
  const len = input.length;
  while (i < len) {
    while (i < len && /\s/.test(input.charAt(i))) {
      i++;
    }
    if (i >= len) {
      break;
    }

    // Only group quoted text for `@parent:"..."` / `@parent:'...'` when a closing quote exists.
    // Never strip mid-word apostrophes ("Shturman's") or inch marks ('13.5"').
    if (
      input.slice(i, i + PARENT_FILTER_PREFIX.length).toLowerCase() === PARENT_FILTER_PREFIX
    ) {
      const valStart = i + PARENT_FILTER_PREFIX.length;
      const openCh = valStart < len ? input.charAt(valStart) : '';
      if (openCh === '"' || openCh === "'") {
        const closeIdx = input.indexOf(openCh, valStart + 1);
        if (closeIdx > valStart) {
          parts.push(`${PARENT_FILTER_PREFIX}${input.slice(valStart + 1, closeIdx)}`);
          i = closeIdx + 1;
          continue;
        }
      }
    }

    const start = i;
    while (i < len && !/\s/.test(input.charAt(i))) {
      i++;
    }
    if (i > start) {
      parts.push(input.slice(start, i));
    }
  }
  return parts;
}

export function parseSearchQuery(rawQuery: string): ParsedQuery {
  const trimmed = rawQuery.trim();
  let bounded = trimmed;
  if (trimmed.length > MAX_SEARCH_QUERY_CHARS) {
    bounded = trimmed.slice(0, MAX_SEARCH_QUERY_CHARS);
    const lastSpace = bounded.search(/\s+\S*$/);
    if (lastSpace > 0) {
      bounded = bounded.slice(0, lastSpace);
    }
  }
  const parts = tokenizeSearchQuery(bounded);
  let kindFilter: Set<EntityKind> | null = null;
  let includeCustomSource = false;
  const parentFilterSet = new Set<string>();
  const parentFilters: string[] = [];
  let hasEmptyParentFilter = false;
  const textTokens: string[] = [];

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower.startsWith(PARENT_FILTER_PREFIX)) {
      const value = lower.slice(PARENT_FILTER_PREFIX.length).trim();
      if (value.length > 0) {
        if (!parentFilterSet.has(value) && parentFilters.length < MAX_PARENT_FILTERS) {
          parentFilterSet.add(value);
          parentFilters.push(value);
        }
      } else {
        hasEmptyParentFilter = true;
      }
      continue;
    }
    if (part.startsWith('@') && part.length > 1) {
      const alias = lower.slice(1);
      if (CUSTOM_SOURCE_ALIASES.has(alias)) {
        includeCustomSource = true;
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(FILTER_ALIASES, alias)) {
        const matchedKinds = FILTER_ALIASES[alias];
        if (matchedKinds) {
          if (!kindFilter) {
            kindFilter = new Set<EntityKind>();
          }
          for (const k of matchedKinds) {
            kindFilter.add(k);
          }
          continue;
        }
      }
    }
    if (textTokens.length < MAX_TEXT_TOKENS) {
      textTokens.push(lower);
    }
  }

  return {
    kindFilter,
    includeCustomSource,
    parentFilters,
    hasEmptyParentFilter,
    text: textTokens.join(' '),
    tokens: textTokens,
  };
}

export function buildParentChildrenMap(
  entities: readonly CompactEntity[]
): Map<string, CompactEntity[]> {
  const map = new Map<string, CompactEntity[]>();
  const addChild = (parentKey: string, entity: CompactEntity): void => {
    const bucket = map.get(parentKey);
    if (bucket) {
      bucket.push(entity);
    } else {
      map.set(parentKey, [entity]);
    }
  };

  for (const entity of entities) {
    if (STRUCTURAL_KINDS.has(entity.kind)) {
      continue;
    }
    const parentKey = entity.parentId?.toLowerCase();
    if (parentKey) {
      addChild(parentKey, entity);
    }
    // Dual-index items under their handbook.json category so handbookCategory
    // roots resolve transitive leaf items cleanly alongside template Nodes.
    const hbKey = entity.handbookCategoryId?.toLowerCase();
    if (hbKey && hbKey !== parentKey) {
      addChild(hbKey, entity);
    }
  }
  return map;
}

/**
 * Returns all cycle-safe transitive non-`Node` descendants of `parentId`, sorted by name then ID.
 * Recurses only into container kinds (`node`, `customizationNode`, `handbookCategory`) so leaf
 * items never pull in slots, prototypes, presets, or hideout recipes.
 */
export function findTransitiveDescendants(
  entities: readonly CompactEntity[],
  parentId: string,
  parentChildrenMap?: ReadonlyMap<string, readonly CompactEntity[]>
): CompactEntity[] {
  const rootId = parentId.trim().toLowerCase();
  if (rootId.length === 0) {
    return [];
  }

  const childrenMap = parentChildrenMap ?? buildParentChildrenMap(entities);
  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  const descendants: CompactEntity[] = [];

  while (queue.length > 0) {
    const currentId = queue.shift();
    if (!currentId) {
      break;
    }
    const children = childrenMap.get(currentId);
    if (!children) {
      continue;
    }
    for (const child of children) {
      if (visited.has(child.id)) {
        continue;
      }
      visited.add(child.id);
      if (BULK_PARENT_KINDS.has(child.kind)) {
        queue.push(child.id);
      } else {
        descendants.push(child);
      }
    }
  }

  descendants.sort((a, b) => {
    const cmp = a.name.localeCompare(b.name);
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });

  return descendants;
}

function resolveParentRootIds(
  entities: readonly CompactEntity[],
  childrenMap: ReadonlyMap<string, readonly CompactEntity[]>,
  rawFilter: string
): string[] {
  const query = rawFilter.trim().toLowerCase();
  if (query.length === 0) {
    return [];
  }

  const exactMatches: string[] = [];
  const partialMatches: string[] = [];

  for (const entity of entities) {
    const isParentCandidate =
      PARENT_QUERY_CAPABLE_KINDS.has(entity.kind) || childrenMap.has(entity.id);
    if (!isParentCandidate) {
      continue;
    }
    const idLower = entity.id;
    const nameLower = entity.name.toLowerCase();
    const shortLower = entity.shortName ? entity.shortName.toLowerCase() : '';

    if (idLower === query || nameLower === query || (shortLower.length > 0 && shortLower === query)) {
      exactMatches.push(entity.id);
    } else if (
      idLower.startsWith(query) ||
      nameLower.includes(query) ||
      (shortLower.length > 0 && shortLower.includes(query))
    ) {
      partialMatches.push(entity.id);
    }
  }

  return exactMatches.length > 0 ? exactMatches : partialMatches;
}

function sanitizeInlineCommentName(entity: CompactEntity): string {
  const raw = (entity.name || entity.shortName || entity.id)
    .replace(/\s+/g, ' ')
    .replace(/\*\//g, '* /')
    .trim();
  const truncated = raw.length > 80 ? `${raw.slice(0, 77)}...` : raw;
  return truncated.replace(/\*\//g, '* /');
}

export function formatCommentedIdSnippet(
  entity: CompactEntity,
  strictJson = false
): string {
  if (strictJson) {
    return `"${entity.id}"`;
  }
  return `"${entity.id}", // ${sanitizeInlineCommentName(entity)}`;
}

export function formatBulkDescendantsSnippet(
  entities: readonly CompactEntity[],
  eol = '\n',
  continuationIndent = '',
  strictJson = false
): string {
  if (entities.length === 0) {
    return '';
  }
  if (strictJson) {
    return entities
      .map((entity, idx) => `${idx === 0 ? '' : continuationIndent}"${entity.id}"`)
      .join(`,${eol}`);
  }
  return entities
    .map((entity, idx) =>
      idx === 0
        ? formatCommentedIdSnippet(entity)
        : `${continuationIndent}${formatCommentedIdSnippet(entity)}`
    )
    .join(eol);
}

export function collectCombinedEntities(
  index: CompactIndex | null,
  customEntities?: ReadonlyMap<string, CompactEntity>
): CompactEntity[] {
  const result: CompactEntity[] = [];
  const seen = new Set<string>();

  // Vanilla DB takes precedence over .sptids on identical IDs
  if (index) {
    for (const entity of index.getAllEntities()) {
      result.push(entity);
      seen.add(entity.id);
    }
  }
  if (customEntities) {
    for (const entity of customEntities.values()) {
      if (!seen.has(entity.id)) {
        result.push(entity);
        seen.add(entity.id);
      }
    }
  }
  return result;
}

export function searchEntities(
  entities: readonly CompactEntity[],
  rawQuery: string,
  options: SearchOptions = {}
): SearchResult {
  const limit = Math.max(1, options.limit ?? DEFAULT_SEARCH_LIMIT);
  const parsed = parseSearchQuery(rawQuery);
  if (parsed.hasEmptyParentFilter && parsed.parentFilters.length === 0) {
    return { hits: [], totalMatches: 0, hasMore: false };
  }

  let candidateEntities: readonly CompactEntity[] = entities;
  if (parsed.parentFilters.length > 0) {
    const childrenMap = options.parentChildrenMap ?? buildParentChildrenMap(entities);
    const seenDescendantIds = new Set<string>();
    const filtered: CompactEntity[] = [];
    for (const parentFilter of parsed.parentFilters) {
      const rootIds = resolveParentRootIds(entities, childrenMap, parentFilter);
      for (const rootId of rootIds) {
        const descendants = findTransitiveDescendants(entities, rootId, childrenMap);
        for (const desc of descendants) {
          if (!seenDescendantIds.has(desc.id)) {
            seenDescendantIds.add(desc.id);
            filtered.push(desc);
          }
        }
      }
    }
    if (filtered.length === 0) {
      return { hits: [], totalMatches: 0, hasMore: false };
    }
    candidateEntities = filtered;
  }

  const isHexLike = parsed.text.length >= 4 && /^[0-9a-f]+$/.test(parsed.text);
  const hasFilter = parsed.kindFilter !== null || parsed.includeCustomSource;
  const includeStructural =
    options.includeStructural ??
    (hasFilter || isHexLike);

  const scored: Array<{ entity: CompactEntity; score: number }> = [];

  for (const entity of candidateEntities) {
    if (hasFilter) {
      const matchesKind = parsed.kindFilter?.has(entity.kind) ?? false;
      const matchesCustom =
        parsed.includeCustomSource &&
        (entity.source === 'sptids' || entity.kind === 'custom');
      if (!matchesKind && !matchesCustom) {
        continue;
      }
    }
    if (!includeStructural && STRUCTURAL_KINDS.has(entity.kind)) {
      continue;
    }

    const kindBoost =
      (KIND_PRIORITY[entity.kind] ?? 10) +
      (options.preferredKind && entity.kind === options.preferredKind ? 120 : 0);

    if (parsed.tokens.length === 0) {
      scored.push({ entity, score: kindBoost });
      continue;
    }

    const idLower = entity.id;
    const nameLower = entity.name.toLowerCase();
    const shortLower = entity.shortName ? entity.shortName.toLowerCase() : '';
    const kindLabelLower = (ENTITY_KIND_LABELS[entity.kind] ?? entity.kind).toLowerCase();

    let matchScore = 0;

    if (idLower === parsed.text) {
      matchScore = 1000;
    } else if (shortLower === parsed.text || nameLower === parsed.text) {
      matchScore = 900;
    } else if (
      idLower.startsWith(parsed.text) ||
      shortLower.startsWith(parsed.text) ||
      nameLower.startsWith(parsed.text)
    ) {
      matchScore = 700;
    } else {
      // Check all tokens against id, shortName, name, parentName, kindLabel
      const parentLower = entity.parentName ? entity.parentName.toLowerCase() : '';
      let allMatched = true;
      let prefixHits = 0;
      for (const tok of parsed.tokens) {
        if (
          nameLower.includes(tok) ||
          shortLower.includes(tok) ||
          idLower.includes(tok) ||
          parentLower.includes(tok) ||
          kindLabelLower.includes(tok)
        ) {
          if (
            nameLower.startsWith(tok) ||
            shortLower.startsWith(tok) ||
            idLower.startsWith(tok)
          ) {
            prefixHits++;
          }
        } else {
          allMatched = false;
          break;
        }
      }
      if (!allMatched) {
        continue;
      }
      matchScore = 400 + prefixHits * 40;
    }

    // Prefer shorter, more exact names on ties
    const lengthBonus = Math.max(0, 30 - Math.min(30, Math.floor(nameLower.length / 2)));
    scored.push({ entity, score: matchScore + kindBoost + lengthBonus });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const cmp = a.entity.name.localeCompare(b.entity.name);
    return cmp !== 0 ? cmp : a.entity.id.localeCompare(b.entity.id);
  });

  const hits = scored.slice(0, limit).map((s) => s.entity);
  return {
    hits,
    totalMatches: scored.length,
    hasMore: scored.length > limit,
  };
}
