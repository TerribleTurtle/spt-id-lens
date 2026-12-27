import type { CompactIndex } from './compactIndex.js';
import { ENTITY_KIND_LABELS, type CompactEntity, type EntityKind } from './types.js';

export const DEFAULT_SEARCH_LIMIT = 50;

export interface SearchOptions {
  limit?: number;
  preferredKind?: EntityKind;
  includeStructural?: boolean;
}

export interface SearchResult {
  hits: CompactEntity[];
  totalMatches: number;
  hasMore: boolean;
}

const STRUCTURAL_KINDS = new Set<EntityKind>([
  'itemSlot',
  'itemPrototype',
  'questCondition',
  'questVariable',
  'config',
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

interface ParsedQuery {
  kindFilter: Set<EntityKind> | null;
  includeCustomSource: boolean;
  text: string;
  tokens: string[];
}

export function parseSearchQuery(rawQuery: string): ParsedQuery {
  const parts = rawQuery.trim().split(/\s+/).filter((p) => p.length > 0);
  let kindFilter: Set<EntityKind> | null = null;
  let includeCustomSource = false;
  const textTokens: string[] = [];

  for (const part of parts) {
    if (part.startsWith('@') && part.length > 1) {
      const alias = part.slice(1).toLowerCase();
      if (CUSTOM_SOURCE_ALIASES.has(alias)) {
        includeCustomSource = true;
        continue;
      }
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
    textTokens.push(part.toLowerCase());
  }

  return {
    kindFilter,
    includeCustomSource,
    text: textTokens.join(' '),
    tokens: textTokens,
  };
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
  const isHexLike = parsed.text.length >= 4 && /^[0-9a-f]+$/.test(parsed.text);
  const hasFilter = parsed.kindFilter !== null || parsed.includeCustomSource;
  const includeStructural =
    options.includeStructural ??
    (hasFilter || isHexLike);

  const scored: Array<{ entity: CompactEntity; score: number }> = [];

  for (const entity of entities) {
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
