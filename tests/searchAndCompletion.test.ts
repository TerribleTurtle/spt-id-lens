import { describe, expect, it } from 'vitest';
import {
  analyzeCompletionContext,
  buildCompletionCandidates,
  MAX_ARRAY_LOOKBACK_LINES,
  MAX_COMPLETION_ITEMS,
  shouldOfferCompletions,
} from '../src/core/completionEngine.js';
import { generateMongoId } from '../src/core/mongoId.js';
import { searchEntities } from '../src/core/search.js';
import type { CompactEntity } from '../src/core/types.js';

function makeEntity(
  id: string,
  kind: CompactEntity['kind'],
  name: string,
  shortName?: string
): CompactEntity {
  return { id, kind, name, shortName, source: kind === 'custom' ? 'sptids' : 'vanilla' };
}

describe('MongoId generator', () => {
  it('generates valid, unique, monotonically increasing 24-hex lowercase MongoIds', () => {
    const fixedTime = 1_750_000_000_000;
    const seen = new Set<string>();
    let prev = '';
    for (let i = 0; i < 500; i++) {
      const id = generateMongoId(fixedTime);
      expect(id).toMatch(/^[0-9a-f]{24}$/);
      expect(seen.has(id)).toBe(false);
      seen.add(id);
      if (prev.length > 0) {
        expect(id > prev).toBe(true);
      }
      prev = id;
    }
  });
});

describe('Search ranking & kind filters', () => {
  const entities: CompactEntity[] = [
    makeEntity('100000000000000000000001', 'item', 'Tactical Carbine Mk1', 'Mk1'),
    makeEntity('100000000000000000000002', 'item', 'Carbine Magazine 30rd', 'Mag30'),
    makeEntity('400000000000000000000001', 'quest', 'Carbine Trials'),
    makeEntity('500000000000000000000001', 'trader', 'Quartermaster'),
    makeEntity('100000000000000000000099', 'itemSlot', 'Tactical Carbine Mk1 (mod_barrel)'),
    makeEntity('cccccccccccc000000000001', 'custom', 'Custom Carbine Grip', 'CCG'),
  ];

  it('ranks exact shortName/ID matches first and hides structural slots unless filtered or hex-searched', () => {
    const byShort = searchEntities(entities, 'Mk1');
    expect(byShort.hits[0]?.id).toBe('100000000000000000000001');
    expect(byShort.hits.some((h) => h.kind === 'itemSlot')).toBe(false);

    const byId = searchEntities(entities, '100000000000000000000099');
    expect(byId.hits[0]?.kind).toBe('itemSlot');

    const byFilter = searchEntities(entities, '@quest carbine');
    expect(byFilter.hits.map((h) => h.id)).toEqual(['400000000000000000000001']);

    const byCustom = searchEntities(entities, '@custom');
    expect(byCustom.hits.map((h) => h.id)).toEqual(['cccccccccccc000000000001']);
  });

  it('matches object-typed .sptids entries and kind=custom entries with @custom and @sptids filters', () => {
    const mixed: CompactEntity[] = [
      ...entities,
      {
        id: 'cccccccccccc000000000002',
        kind: 'item',
        name: 'Typed Custom Carbine',
        shortName: 'TCC',
        source: 'sptids',
      },
      {
        id: 'cccccccccccc000000000003',
        kind: 'quest',
        name: 'Typed Custom Quest',
        source: 'sptids',
      },
      {
        id: 'cccccccccccc000000000004',
        kind: 'custom',
        name: 'Untyped Custom Entry',
      },
    ];

    const customIds = searchEntities(mixed, '@custom').hits.map((h) => h.id).sort();
    expect(customIds).toEqual([
      'cccccccccccc000000000001',
      'cccccccccccc000000000002',
      'cccccccccccc000000000003',
      'cccccccccccc000000000004',
    ]);

    const sptidsIds = searchEntities(mixed, '@sptids').hits.map((h) => h.id).sort();
    expect(sptidsIds).toEqual(customIds);

    const customCarbine = searchEntities(mixed, '@sptids carbine').hits.map((h) => h.id).sort();
    expect(customCarbine).toEqual([
      'cccccccccccc000000000001',
      'cccccccccccc000000000002',
    ]);
  });
});

describe('Context-gated quote autocomplete & 50-item cap', () => {
  const manyEntities: CompactEntity[] = Array.from({ length: 80 }, (_, idx) => {
    const hex = idx.toString(16).padStart(24, 'a');
    return makeEntity(hex, idx === 5 ? 'trader' : 'item', `Entity ${idx}`, `E${idx}`);
  });

  it('triggers on quotes inside SPT keys, SPT arrays, and MongoId constructors, and stays silent on unrelated strings', () => {
    // Direct SPT JSON key
    const tplCtx = analyzeCompletionContext([], '  "_tpl": "Ent"', 14);
    expect(tplCtx.isSptKeyContext).toBe(true);
    expect(tplCtx.preferredKind).toBe('item');
    expect(tplCtx.queryPrefix).toBe('Ent');

    // Trader key boosts trader kind
    const traderRes = buildCompletionCandidates({
      entities: manyEntities,
      linesBefore: [],
      currentLine: '  "traderId": ""',
      col: 15,
      triggeredByQuote: true,
    });
    expect(traderRes).not.toBeNull();
    expect(traderRes?.isIncomplete).toBe(true);
    expect(traderRes?.items).toHaveLength(MAX_COMPLETION_ITEMS);
    expect(traderRes?.items[0]?.kind).toBe('trader');

    // Multi-line watchedIds array
    const arrCtx = analyzeCompletionContext(
      ['{', '  "watchedIds": [', '    "100000000000000000000001",'],
      '    ""',
      5
    );
    expect(arrCtx.isSptKeyContext).toBe(true);
    expect(arrCtx.matchedKey).toBe('watchedIds');

    // C# new MongoId("
    const ctorCtx = analyzeCompletionContext([], 'var id = new MongoId("E");', 23);
    expect(ctorCtx.isSptKeyContext).toBe(true);

    // Unrelated string: quote trigger MUST return null
    const nonSptQuote = buildCompletionCandidates({
      entities: manyEntities,
      linesBefore: [],
      currentLine: '  "description": "hello "',
      col: 24,
      triggeredByQuote: true,
    });
    expect(nonSptQuote).toBeNull();

    // Same unrelated string on manual Ctrl+Space MUST still return top 50 results (de-prioritized)
    const nonSptManual = buildCompletionCandidates({
      entities: manyEntities,
      linesBefore: [],
      currentLine: '  "description": "Entity"',
      col: 24,
      triggeredByQuote: false,
    });
    expect(nonSptManual).not.toBeNull();
    expect(nonSptManual?.items).toHaveLength(MAX_COMPLETION_ITEMS);
    expect(nonSptManual?.isIncomplete).toBe(true);
    expect(nonSptManual?.prioritizeResults).toBe(false);

    // Normal code identifier typing outside quotes MUST return null (never hijack Enter/Tab)
    expect(
      buildCompletionCandidates({
        entities: manyEntities,
        linesBefore: [],
        currentLine: '  return Entity',
        col: 15,
        triggeredByQuote: false,
      })
    ).toBeNull();

    // Explicit 6+ hex prefix outside quotes returns matches without outranking LSP symbols
    const hexOutside = buildCompletionCandidates({
      entities: manyEntities,
      linesBefore: [],
      currentLine: 'const id = aaaaaa',
      col: 17,
      triggeredByQuote: false,
    });
    expect(hexOutside).not.toBeNull();
    expect(hexOutside?.prioritizeResults).toBe(false);
    expect(hexOutside?.items.length).toBeGreaterThan(0);
  });

  it('supports up to 250-line comment/string-stripped array lookback and early-exit gating', () => {
    expect(MAX_ARRAY_LOOKBACK_LINES).toBe(250);

    // 1. Deep array (150 lines past opening bracket) + braces inside comments and string values
    const deepLines: string[] = [
      '{',
      '  "ignoredIds": [',
      '    // { comment brace that must NOT abort array lookback',
      '    /* { block comment brace and ] bracket */',
      '    "value with { brace and ] bracket",',
    ];
    for (let i = 0; i < 150; i++) {
      deepLines.push(`    "${i.toString(16).padStart(24, '0')}",`);
    }
    const deepCtx = analyzeCompletionContext(deepLines, '    ""', 5, '.jsonc');
    expect(deepCtx.isSptKeyContext).toBe(true);
    expect(deepCtx.matchedKey).toBe('ignoredIds');

    // 2. Sibling object inside array still resolves back to enclosing array, while nested object property does not
    const afterSiblingObj = analyzeCompletionContext(
      ['{', '  "blacklist": [', '    { "note": "x" },'],
      '    ""',
      5,
      '.jsonc'
    );
    expect(afterSiblingObj.isSptKeyContext).toBe(true);
    expect(afterSiblingObj.matchedKey).toBe('blacklist');

    const insideNestedObj = analyzeCompletionContext(
      ['{', '  "blacklist": [', '    {'],
      '      "note": ""',
      15,
      '.jsonc'
    );
    expect(insideNestedObj.isSptKeyContext).toBe(false);

    // 3. Past 250-line lookback limit stops cleanly
    const tooDeepLines: string[] = ['{', '  "ignoredIds": ['];
    for (let i = 0; i < 260; i++) {
      tooDeepLines.push(`    "${i.toString(16).padStart(24, '0')}",`);
    }
    expect(analyzeCompletionContext(tooDeepLines, '    ""', 5, '.jsonc').isSptKeyContext).toBe(
      false
    );

    // 4. Early-exit gating helper rejects non-SPT quote triggers and bare identifier typing
    const bareIdentCtx = analyzeCompletionContext([], 'const foo', 9);
    expect(shouldOfferCompletions(bareIdentCtx, false)).toBe(false);

    const nonSptQuoteCtx = analyzeCompletionContext([], '  "description": ""', 18);
    expect(shouldOfferCompletions(nonSptQuoteCtx, true)).toBe(false);
    expect(shouldOfferCompletions(nonSptQuoteCtx, false)).toBe(true);
    expect(shouldOfferCompletions(deepCtx, true)).toBe(true);
  });
});
