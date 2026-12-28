import { describe, expect, it } from 'vitest';
import { formatHoverMarkdown } from '../src/core/compactIndex.js';
import { getPropertyCI } from '../src/core/json.js';
import {
  buildInlineCommentAnnotation,
  canAnnotateWithLineComment,
} from '../src/core/annotateSelection.js';
import {
  analyzeCompletionContext,
  buildCompletionCandidates,
  MAX_ARRAY_LOOKBACK_LINES,
  MAX_COMPLETION_ITEMS,
  shouldOfferCompletions,
} from '../src/core/completionEngine.js';
import { generateMongoId } from '../src/core/mongoId.js';
import {
  formatBulkDescendantsSnippet,
  formatCommentedIdSnippet,
  findTransitiveDescendants,
  KIND_TO_SEARCH_PREFIX,
  parseSearchQuery,
  searchEntities,
} from '../src/core/search.js';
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
  it('generates valid, unique 24-hex lowercase MongoIds with exact 24-bit modular counter progression', () => {
    const fixedTime = 1_750_000_000_000;
    const expectedTimestampHex = ((Math.floor(fixedTime / 1000) >>> 0)).toString(16).padStart(8, '0');
    const seen = new Set<string>();
    let expectedRandomHex = '';
    let prevCounter: number | null = null;

    for (let i = 0; i < 500; i++) {
      const id = generateMongoId(fixedTime);
      expect(id).toMatch(/^[0-9a-f]{24}$/);
      expect(seen.has(id)).toBe(false);
      seen.add(id);

      expect(id.slice(0, 8)).toBe(expectedTimestampHex);
      if (expectedRandomHex.length === 0) {
        expectedRandomHex = id.slice(8, 18);
      } else {
        expect(id.slice(8, 18)).toBe(expectedRandomHex);
      }

      const currCounter = Number.parseInt(id.slice(18, 24), 16);
      if (prevCounter !== null) {
        expect(currCounter).toBe((prevCounter + 1) & 0xffffff);
      }
      prevCounter = currCounter;
    }

    const id1 = generateMongoId(fixedTime);
    const id2 = generateMongoId(fixedTime + 1000);
    expect(id2 > id1).toBe(true);
    expect(Number.parseInt(id2.slice(0, 8), 16)).toBe(Number.parseInt(id1.slice(0, 8), 16) + 1);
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

  it('supports @parent:<node> filtering, cycle-safe transitive non-Node descendants, and snippet formatting', () => {
    const hierarchy: CompactEntity[] = [
      { id: '100000000000000000000000', kind: 'node', name: 'Weapon', source: 'vanilla' },
      {
        id: '100000000000000000000001',
        kind: 'node',
        name: 'AssaultRifle',
        parentId: '100000000000000000000000',
        parentName: 'Weapon',
        source: 'vanilla',
      },
      {
        id: '100000000000000000000002',
        kind: 'item',
        name: 'AK-74N',
        shortName: 'AK-74N',
        parentId: '100000000000000000000001',
        parentName: 'AssaultRifle',
        source: 'vanilla',
      },
      {
        id: '100000000000000000000003',
        kind: 'item',
        name: 'M4A1',
        shortName: 'M4A1',
        parentId: '100000000000000000000001',
        parentName: 'AssaultRifle',
        handbookCategoryId: '200000000000000000000002',
        source: 'vanilla',
      },
      // Structural / derived entities pointing to an item MUST NOT be pulled in as node descendants
      {
        id: '100000000000000000000004',
        kind: 'itemSlot',
        name: 'AK-74N (mod_barrel)',
        parentId: '100000000000000000000002',
        source: 'vanilla',
      },
      {
        id: '100000000000000000000005',
        kind: 'itemPreset',
        name: 'AK-74N Default',
        parentId: '100000000000000000000002',
        source: 'vanilla',
      },
      // Handbook category hierarchy
      {
        id: '200000000000000000000001',
        kind: 'handbookCategory',
        name: 'Weapons',
        source: 'vanilla',
      },
      {
        id: '200000000000000000000002',
        kind: 'handbookCategory',
        name: 'Assault rifles',
        parentId: '200000000000000000000001',
        source: 'vanilla',
      },
      // Cyclic nodes must terminate cleanly
      {
        id: '300000000000000000000001',
        kind: 'node',
        name: 'CycleA',
        parentId: '300000000000000000000002',
        source: 'vanilla',
      },
      {
        id: '300000000000000000000002',
        kind: 'node',
        name: 'CycleB',
        parentId: '300000000000000000000001',
        source: 'vanilla',
      },
      {
        id: '300000000000000000000003',
        kind: 'item',
        name: 'Cycle Leaf',
        parentId: '300000000000000000000002',
        source: 'vanilla',
      },
    ];

    // Transitive non-Node descendants of root Weapon node
    const weaponLeaves = findTransitiveDescendants(hierarchy, '100000000000000000000000');
    expect(weaponLeaves.map((e) => e.id)).toEqual([
      '100000000000000000000002',
      '100000000000000000000003',
    ]);

    // Cycle safety
    const cycleLeaves = findTransitiveDescendants(hierarchy, '300000000000000000000001');
    expect(cycleLeaves.map((e) => e.id)).toEqual(['300000000000000000000003']);

    // Handbook category descendants: returns leaf items under sub-categories, excluding container handbookCategory IDs
    const hbDesc = findTransitiveDescendants(hierarchy, '200000000000000000000001');
    expect(hbDesc.map((e) => e.id)).toEqual(['100000000000000000000003']);

    // Prototype-chain aliases (@constructor, @__proto__) must not throw
    expect(() => searchEntities(hierarchy, '@constructor')).not.toThrow();
    expect(() => searchEntities(hierarchy, '@__proto__')).not.toThrow();

    // Repeated @parent: filters are deduplicated and capped
    const repeatedParents = '@parent:Weapon '.repeat(50);
    expect(searchEntities(hierarchy, repeatedParents).hits.map((h) => h.id)).toEqual([
      '100000000000000000000002',
      '100000000000000000000003',
    ]);

    // @parent:<name> and @parent:<id> queries
    const byParentName = searchEntities(hierarchy, '@parent:Weapon');
    expect(byParentName.hits.map((h) => h.id)).toEqual([
      '100000000000000000000002',
      '100000000000000000000003',
    ]);

    const byParentAndText = searchEntities(hierarchy, '@parent:Weapon m4');
    expect(byParentAndText.hits.map((h) => h.id)).toEqual(['100000000000000000000003']);

    const byParentId = searchEntities(hierarchy, '@parent:100000000000000000000001');
    expect(byParentId.hits.map((h) => h.id)).toEqual([
      '100000000000000000000002',
      '100000000000000000000003',
    ]);

    // Unknown or empty @parent: returns 0 hits
    expect(searchEntities(hierarchy, '@parent:DoesNotExist').hits).toEqual([]);
    expect(searchEntities(hierarchy, '@parent:').hits).toEqual([]);

    // Snippet formatting
    expect(formatCommentedIdSnippet(weaponLeaves[0]!)).toBe(
      '"100000000000000000000002", // AK-74N'
    );
    expect(formatBulkDescendantsSnippet(weaponLeaves, '\n', '    ')).toBe(
      '"100000000000000000000002", // AK-74N\n    "100000000000000000000003", // M4A1'
    );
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

  it('supports SPT 4/5 keys (parentId=node, handbookParentId, cloneId, barter_scheme) and strictly gated C# MongoId triggers', () => {
    // Fixed parentId -> node + new SPT 4/5 keys
    const parentCtx = analyzeCompletionContext([], '  "parentId": ""', 15, '.jsonc');
    expect(parentCtx.isSptKeyContext).toBe(true);
    expect(parentCtx.preferredKind).toBe('node');

    const hbParentCtx = analyzeCompletionContext([], '  HandbookParentId = ""', 22, '.cs');
    expect(hbParentCtx.isSptKeyContext).toBe(true);
    expect(hbParentCtx.preferredKind).toBe('handbookCategory');

    const cloneCtx = analyzeCompletionContext([], '  "cloneId": ""', 14, '.jsonc');
    expect(cloneCtx.isSptKeyContext).toBe(true);
    expect(cloneCtx.preferredKind).toBe('item');

    const barterCtx = analyzeCompletionContext([], '  "barter_scheme": ""', 20, '.jsonc');
    expect(barterCtx.isSptKeyContext).toBe(true);
    expect(barterCtx.preferredKind).toBe('item');

    // C# MongoId casts, Parse, and typed variable declarations
    expect(analyzeCompletionContext([], 'MongoId id = "";', 14, '.cs').isSptKeyContext).toBe(true);
    expect(analyzeCompletionContext([], 'var id = (MongoId)"";', 19, '.cs').isSptKeyContext).toBe(true);
    expect(analyzeCompletionContext([], 'var id = MongoId.Parse("");', 24, '.cs').isSptKeyContext).toBe(true);

    // C# MongoId collection initializers (inline, multi-line, C# 12 collection expression, Dictionary key)
    expect(
      analyzeCompletionContext([], 'var set = new HashSet<MongoId> { "" };', 34, '.cs').isSptKeyContext
    ).toBe(true);
    expect(
      analyzeCompletionContext(
        ['HashSet<MongoId> ids = [', '    "100000000000000000000001",'],
        '    ""',
        5,
        '.cs'
      ).isSptKeyContext
    ).toBe(true);
    expect(
      analyzeCompletionContext(
        ['var prices = new Dictionary<MongoId, double> {'],
        '    [""] = 1000',
        6,
        '.cs'
      ).isSptKeyContext
    ).toBe(true);
    expect(
      analyzeCompletionContext(
        ['var list = new List<MongoId>() {', '    // comment { with brace'],
        '    ""',
        5,
        '.cs'
      ).isSptKeyContext
    ).toBe(true);

    // C# SPT database table indexers & lookup methods
    const itemsIdx = analyzeCompletionContext([], 'var item = tables.Templates.Items[""];', 35, '.cs');
    expect(itemsIdx.isSptKeyContext).toBe(true);
    expect(itemsIdx.preferredKind).toBe('item');

    const questsContains = analyzeCompletionContext(
      [],
      'if (databaseService.GetQuests().ContainsKey(""))',
      45,
      '.cs'
    );
    expect(questsContains.isSptKeyContext).toBe(true);
    expect(questsContains.preferredKind).toBe('quest');

    const tradersIdx = analyzeCompletionContext(
      [],
      'var trader = databaseService.GetTraders()[""];',
      43,
      '.cs'
    );
    expect(tradersIdx.isSptKeyContext).toBe(true);
    expect(tradersIdx.preferredKind).toBe('trader');

    // Known SPT ID collection Contains / property Equals
    const blacklistContains = analyzeCompletionContext([], 'if (blacklist.Contains(""))', 24, '.cs');
    expect(blacklistContains.isSptKeyContext).toBe(true);
    expect(blacklistContains.preferredKind).toBe('item');

    const tplEq = analyzeCompletionContext([], 'if (item.Template == "")', 22, '.cs');
    expect(tplEq.isSptKeyContext).toBe(true);
    expect(tplEq.preferredKind).toBe('item');

    // Negative guards: generic/untyped C# patterns MUST stay silent on quote trigger
    expect(analyzeCompletionContext([], 'var x = dict[""];', 14, '.cs').isSptKeyContext).toBe(false);
    expect(analyzeCompletionContext([], 'if (names.Contains(""))', 20, '.cs').isSptKeyContext).toBe(false);
    expect(analyzeCompletionContext([], 'var s = new List<string> { "" };', 28, '.cs').isSptKeyContext).toBe(false);
    expect(analyzeCompletionContext([], '  "target": ""', 13, '.jsonc').isSptKeyContext).toBe(false);
  });

  it('computes inline comment refactor edits for comment-capable languages and never for strict .json', () => {
    const entity = makeEntity('100000000000000000000002', 'item', 'Test Carbines Mk1', 'Mk1');

    // Strict .json and non-C-style formats are strictly forbidden
    expect(canAnnotateWithLineComment('.json', 'json')).toBe(false);
    expect(canAnnotateWithLineComment('.json', 'jsonc')).toBe(false);
    expect(canAnnotateWithLineComment('.log', 'log')).toBe(false);
    expect(canAnnotateWithLineComment('.xml', 'xml')).toBe(false);
    expect(canAnnotateWithLineComment('.cfg', 'ini')).toBe(false);

    // Comment-capable C-style languages are allowed
    expect(canAnnotateWithLineComment('.jsonc', 'jsonc')).toBe(true);
    expect(canAnnotateWithLineComment('.cs', 'csharp')).toBe(true);
    expect(canAnnotateWithLineComment('.ts', 'typescript')).toBe(true);
    expect(canAnnotateWithLineComment('.js', 'javascript')).toBe(true);

    // Annotates bare code/JSONC line cleanly
    const edit = buildInlineCommentAnnotation({
      lineText: '  "_tpl": "100000000000000000000002",',
      tokenStartCol: 11,
      tokenEndCol: 35,
      ext: '.jsonc',
      languageId: 'jsonc',
      entity,
    });
    expect(edit).toEqual({
      insertCol: 37,
      text: ' // Test Carbines Mk1',
      commentLabel: 'Test Carbines Mk1',
    });

    // Strict .json returns null
    expect(
      buildInlineCommentAnnotation({
        lineText: '  "_tpl": "100000000000000000000002",',
        tokenStartCol: 11,
        tokenEndCol: 35,
        ext: '.json',
        languageId: 'json',
        entity,
      })
    ).toBeNull();

    // Skips lines that already have a trailing // comment
    expect(
      buildInlineCommentAnnotation({
        lineText: '  "_tpl": "100000000000000000000002", // Test Carbines Mk1',
        tokenStartCol: 11,
        tokenEndCol: 35,
        ext: '.jsonc',
        languageId: 'jsonc',
        entity,
      })
    ).toBeNull();

    // Skips IDs inside a // comment
    expect(
      buildInlineCommentAnnotation({
        lineText: '  // 100000000000000000000002',
        tokenStartCol: 5,
        tokenEndCol: 29,
        ext: '.ts',
        languageId: 'typescript',
        entity,
      })
    ).toBeNull();

    // Still annotates when // appears inside a string literal (e.g. URL)
    const urlLine = 'const url = "http://127.0.0.1/100000000000000000000002";';
    const urlEdit = buildInlineCommentAnnotation({
      lineText: urlLine,
      tokenStartCol: 30,
      tokenEndCol: 54,
      ext: '.ts',
      languageId: 'typescript',
      entity,
    });
    expect(urlEdit).toEqual({
      insertCol: urlLine.length,
      text: ' // Test Carbines Mk1',
      commentLabel: 'Test Carbines Mk1',
    });

    // Block-comment breakout & multi-line comment guards
    const evilEntity = makeEntity(
      '100000000000000000000002',
      'item',
      'Optic */ injected(); //',
      'Opt'
    );
    const neutralized = buildInlineCommentAnnotation({
      lineText: '  "_tpl": "100000000000000000000002",',
      tokenStartCol: 11,
      tokenEndCol: 35,
      ext: '.jsonc',
      languageId: 'jsonc',
      entity: evilEntity,
    });
    expect(neutralized?.text).not.toContain('*/');
    expect(neutralized?.text).toContain('* /');
    expect(formatCommentedIdSnippet(evilEntity)).not.toContain('*/');

    // Unclosed `/*` after token or multi-line `inComment: true` must bail out
    expect(
      buildInlineCommentAnnotation({
        lineText: '  const x = "100000000000000000000002"; /* start',
        tokenStartCol: 13,
        tokenEndCol: 37,
        ext: '.ts',
        languageId: 'typescript',
        entity: evilEntity,
      })
    ).toBeNull();
    expect(
      buildInlineCommentAnnotation({
        lineText: '  "100000000000000000000002"',
        tokenStartCol: 3,
        tokenEndCol: 27,
        ext: '.ts',
        languageId: 'typescript',
        entity: evilEntity,
        inComment: true,
      })
    ).toBeNull();
  });

  it('escapes markdown autolinks, newlines, and code-span backticks in hover markdown and bounds autocomplete regex work', () => {
    const hostileEntity: CompactEntity = {
      id: '100000000000000000000002',
      kind: 'item',
      name: 'Name <http://2130706433/phish>\n### Injected ~~strike~~',
      shortName: '<vscode://evil>',
      parentId: '100000000000000000000001',
      parentName: 'Parent\n<mailto:user@localhost>',
      meta: { 'Key\nLine': 'Val <http://example.com>' },
      description: 'Desc <http://2130706433/desc> ~~tilde~~',
    };
    const md = formatHoverMarkdown(hostileEntity, { locale: 'en`evil\nbreak' });
    expect(md).toContain('\\<http://2130706433/phish\\>');
    expect(md).toContain('\\<vscode://evil\\>');
    expect(md).toContain('\\<mailto:user@localhost\\>');
    expect(md).not.toMatch(/(?<!\\)</);
    expect(md).not.toMatch(/(?<!\\)>/);
    expect(md).not.toMatch(/(?<!\\)~/);
    expect(md).not.toMatch(/^### /m);
    expect(md).toContain('`locale: en evil break`');

    // Autocomplete must stay linear/fast on 25k-char minified lines before `[` or `{`
    const hugeLine = `${'a'.repeat(25_000)}[`;
    const started = performance.now();
    const ctx = analyzeCompletionContext([hugeLine], '  ""', 3, '.cs');
    const elapsed = performance.now() - started;
    expect(ctx.isSptKeyContext).toBe(false);
    expect(elapsed).toBeLessThan(100);
  });

  it('supports quoted multi-word @parent queries, WTT completion keys, Map Key label, and custom declaration hover links', () => {
    const parsed = parseSearchQuery('@parent:"Assault rifle" m4a1');
    expect(parsed.parentFilters).toEqual(['assault rifle']);
    expect(parsed.tokens).toEqual(['m4a1']);

    // Mid-word apostrophes and inch marks in real Tarkov names must NOT be stripped or merged
    const apostrophe = parseSearchQuery("Shturman's stash key");
    expect(apostrophe.tokens).toEqual(["shturman's", 'stash', 'key']);
    const inchMark = parseSearchQuery('MK16 13.5" M-LOK');
    expect(inchMark.tokens).toEqual(['mk16', '13.5"', 'm-lok']);

    // @node filter alias resolves strictly to template nodes
    const nodeFilter = parseSearchQuery('@node weapon');
    expect(nodeFilter.kindFilter ? [...nodeFilter.kindFilter] : []).toEqual(['node']);
    expect(nodeFilter.tokens).toEqual(['weapon']);

    const wttCloneCtx = analyzeCompletionContext([], '  "itemToClone": ""', 18);
    expect(wttCloneCtx.isSptKeyContext).toBe(true);
    expect(wttCloneCtx.preferredKind).toBe('item');

    const hbCtx = analyzeCompletionContext([], '  "handbookId": ""', 17);
    expect(hbCtx.isSptKeyContext).toBe(true);
    expect(hbCtx.preferredKind).toBe('handbookCategory');

    const locMd = formatHoverMarkdown({
      id: '56f40101d2720b2a4d8b45d6',
      kind: 'location',
      name: 'Customs',
      meta: { MapKey: 'bigmap', Raid: '40m' },
    });
    expect(locMd).toContain('**Map Key:** bigmap');
    expect(locMd).not.toContain('**MapKey:**');

    const customMd = formatHoverMarkdown(
      {
        id: 'f11100000000000000000001',
        kind: 'item',
        name: 'WTT Custom Rifle',
        source: 'sptids',
      },
      {
        actions: {
          openRawJsonCommand: 'sptIdLens.openRawJson',
          copyIdCommand: 'sptIdLens._copyId',
          customSourceLabel: 'user/mods/WTT-Armory',
          canJumpToCustomDeclaration: true,
        },
      }
    );
    expect(customMd).toContain('`user/mods/WTT-Armory`');
    expect(customMd).toContain('[Go to Declaration](command:sptIdLens.openRawJson?');
  });

  it('ignores Object.prototype keys in quote autocomplete and case-insensitive property lookup', () => {
    for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
      expect(
        analyzeCompletionContext([], `  "${protoKey}": ""`, protoKey.length + 7, '.jsonc')
          .isSptKeyContext
      ).toBe(false);
      expect(
        analyzeCompletionContext(
          ['{', `  "${protoKey}": [`],
          '    ""',
          5,
          '.jsonc'
        ).isSptKeyContext
      ).toBe(false);
      expect(
        analyzeCompletionContext([], `if (${protoKey}.Contains(""))`, protoKey.length + 15, '.cs')
          .isSptKeyContext
      ).toBe(false);
      expect(
        analyzeCompletionContext([], `if (obj.${protoKey} == "")`, protoKey.length + 13, '.cs')
          .isSptKeyContext
      ).toBe(false);
    }

    const sampleRecord: Record<string, unknown> = { Name: 'AK-74N' };
    expect(getPropertyCI(sampleRecord, 'constructor')).toBeUndefined();
    expect(getPropertyCI(sampleRecord, 'toString')).toBeUndefined();
    expect(getPropertyCI(sampleRecord, 'valueOf')).toBeUndefined();
    expect(getPropertyCI(sampleRecord, '__proto__')).toBeUndefined();
    expect(getPropertyCI(sampleRecord, 'name')).toBe('AK-74N');
  });

  it('formats strict JSON snippets without comments and exposes canonical kind search prefixes', () => {
    const first = makeEntity('100000000000000000000001', 'item', 'Alpha Rifle', 'AR');
    const second = makeEntity('100000000000000000000002', 'item', 'Beta Rifle', 'BR');

    expect(formatCommentedIdSnippet(first, true)).toBe('"100000000000000000000001"');
    expect(formatBulkDescendantsSnippet([first, second], '\r\n', '  ', true)).toBe(
      '"100000000000000000000001",\r\n  "100000000000000000000002"'
    );
    expect(KIND_TO_SEARCH_PREFIX.item).toBe('@item ');
    expect(KIND_TO_SEARCH_PREFIX.handbookCategory).toBe('@handbook ');
    expect(KIND_TO_SEARCH_PREFIX.hideoutRecipe).toBe('@hideout ');
  });
});
