import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { annotateTextWithNames } from '../src/core/annotateSelection.js';
import { extractMongoIdAtColumn } from '../src/core/compactIndex.js';
import {
  analyzeCompletionContext,
  buildCompletionCandidates,
} from '../src/core/completionEngine.js';
import {
  computeViewportInlineLabels,
  prepareInlineLabelLines,
} from '../src/core/inlineLabelsCore.js';
import { parseJsoncText } from '../src/core/json.js';
import {
  buildRawEntityUriString,
  parseRawEntityUriParts,
} from '../src/core/rawEntityExtractor.js';
import {
  prepareScanLines,
  scanMongoIdOccurrences,
  scanPreparedLines,
  stripCommentsPreservingPositions,
} from '../src/core/scanner.js';
import {
  findTransitiveDescendants,
  searchEntities,
} from '../src/core/search.js';
import {
  extractCodeSelfIdLocations,
  extractJsonSelfIdLocations,
} from '../src/core/selfIds.js';
import {
  exportModToSptIdsJsonc,
  parseSptIdsText,
  upsertSptIdsEntry,
} from '../src/core/sptidsLoader.js';
import {
  ENTITY_KIND_LABELS,
  isValidEntityKind,
  type CompactEntity,
  type EntityKind,
} from '../src/core/types.js';
import {
  addIgnoredIdToWatchProfile,
  addWatchedTargetToWatchProfile,
} from '../src/core/watchProfile.js';

const HEX_CHARS = '0123456789abcdefABCDEF';
const HEX_CHAR_RE = /^[0-9a-fA-F]$/;

const SUPPORTED_EXTS = [
  '.cs',
  '.ts',
  '.js',
  '.json',
  '.jsonc',
  '.cfg',
  '.ini',
  '.yml',
  '.yaml',
  '.toml',
  '.xml',
] as const;

const mongoIdArb = fc
  .array(fc.integer({ min: 0, max: HEX_CHARS.length - 1 }), { minLength: 24, maxLength: 24 })
  .map((indices) => indices.map((i) => HEX_CHARS.charAt(i)).join(''));

const adversarialChunkArb = fc.oneof(
  fc.constantFrom(
    '// ',
    '/* ',
    ' */',
    '# ',
    '; ',
    '<!-- ',
    ' -->',
    '<![CDATA[',
    ']]>',
    '"""',
    "'''",
    '@$"',
    '$@"',
    '@"',
    '/"',
    '/\\//g',
    '/`/g',
    '\\"',
    "\\'",
    '"',
    "'",
    '`',
    '\n',
    '\r\n',
    ' ',
    '\t',
    '{',
    '}',
    '[',
    ']',
    ':',
    ',',
    '=',
    "Player's ",
    '🔫',
    '🎯',
    '\"_tpl\": ',
    'new MongoId(',
    'deadbeefdeadbeefdeadbeef12345678'
  ),
  mongoIdArb,
  fc.string({ minLength: 0, maxLength: 16 })
);

const adversarialDocArb = fc
  .array(adversarialChunkArb, { minLength: 1, maxLength: 28 })
  .map((parts) => parts.join(''));

const safeLabelArb = fc
  .string({ minLength: 1, maxLength: 40 })
  .map((s) => s.replace(/[\r\n\u0000-\u001f]/g, ' ').trim())
  .filter((s) => s.length > 0);

describe('Layer 1: Property-based parser, scanner, and completion invariants', () => {
  it('preserves exact UTF-16 length and newline positions in stripCommentsPreservingPositions across all supported extensions', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...SUPPORTED_EXTS),
        adversarialDocArb,
        (ext, input) => {
          const stripped = stripCommentsPreservingPositions(input, ext);
          expect(stripped.length).toBe(input.length);

          for (let i = 0; i < input.length; i++) {
            const orig = input.charCodeAt(i);
            const out = stripped.charCodeAt(i);
            if (orig === 10 || orig === 13) {
              expect(out).toBe(orig);
            } else {
              expect(out).not.toBe(10);
              expect(out).not.toBe(13);
            }
          }
        }
      ),
      { numRuns: 140 }
    );
  });

  it('maintains exact UTF-16 slice, hex boundary, and prepared-line parity in scanMongoIdOccurrences', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...SUPPORTED_EXTS),
        adversarialDocArb,
        (ext, input) => {
          const direct = scanMongoIdOccurrences(input, ext);
          const prepared = scanPreparedLines(prepareScanLines(input, ext));
          expect(prepared).toEqual(direct);

          const lines = input.split(/\r?\n/);
          for (const occ of direct) {
            const lineText = lines[occ.line] ?? '';
            expect(occ.endCol - occ.startCol).toBe(24);
            expect(lineText.slice(occ.startCol, occ.endCol)).toBe(occ.raw);
            expect(occ.id).toBe(occ.raw.toLowerCase());
            expect(occ.id).toMatch(/^[0-9a-f]{24}$/);

            if (occ.startCol > 0) {
              expect(HEX_CHAR_RE.test(lineText.charAt(occ.startCol - 1))).toBe(false);
            }
            if (occ.endCol < lineText.length) {
              expect(HEX_CHAR_RE.test(lineText.charAt(occ.endCol))).toBe(false);
            }
          }
        }
      ),
      { numRuns: 120 }
    );
  });

  it('enforces viewport bounds, slice accuracy, and label caps in computeViewportInlineLabels', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('.cs', '.ts', '.jsonc', '.cfg'),
        adversarialDocArb,
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 1, max: 12 }),
        (ext, input, startLine, span, maxLabels) => {
          const lines = input.split(/\r?\n/);
          const endLine = startLine + span;
          const strippedLines = prepareInlineLabelLines(input, ext);
          const lookup = (id: string): CompactEntity => ({
            id,
            kind: 'item',
            name: `Item ${id.slice(0, 6)}`,
            shortName: id.slice(0, 4),
          });

          const labels = computeViewportInlineLabels({
            strippedLines,
            ext,
            visibleRanges: [{ startLine, endLine }],
            lookup,
            maxLabels,
          });

          expect(labels.length).toBeLessThanOrEqual(maxLabels);
          for (const item of labels) {
            expect(item.line).toBeGreaterThanOrEqual(startLine);
            expect(item.line).toBeLessThanOrEqual(endLine);
            const lineText = lines[item.line] ?? '';
            expect(lineText.slice(item.startCol, item.endCol).toLowerCase()).toBe(item.id);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it('extracts exact boundary-checked tokens in extractMongoIdAtColumn and keeps completion ranges valid', () => {
    const sampleEntities: CompactEntity[] = [
      { id: '100000000000000000000002', kind: 'item', name: 'Test Carbine', shortName: 'Mk1' },
      { id: '500000000000000000000001', kind: 'trader', name: 'Quartermaster' },
    ];

    fc.assert(
      fc.property(
        fc.array(adversarialChunkArb, { minLength: 1, maxLength: 12 }).map((p) => p.join('').replace(/[\r\n]/g, ' ')),
        fc.integer({ min: 0, max: 120 }),
        fc.boolean(),
        (line, rawCol, triggeredByQuote) => {
          const col = Math.min(rawCol, line.length);
          const tok = extractMongoIdAtColumn(line, col);
          if (tok) {
            expect(tok.endCol - tok.startCol).toBe(24);
            expect(line.slice(tok.startCol, tok.endCol).toLowerCase()).toBe(tok.id);
            expect(col).toBeGreaterThanOrEqual(tok.startCol);
            expect(col).toBeLessThanOrEqual(tok.endCol);
            if (tok.startCol > 0) {
              expect(HEX_CHAR_RE.test(line.charAt(tok.startCol - 1))).toBe(false);
            }
            if (tok.endCol < line.length) {
              expect(HEX_CHAR_RE.test(line.charAt(tok.endCol))).toBe(false);
            }
          }

          const ctx = analyzeCompletionContext([], line, col, '.jsonc');
          expect(ctx.replaceStartCol).toBeGreaterThanOrEqual(0);
          expect(ctx.replaceEndCol).toBeGreaterThanOrEqual(ctx.replaceStartCol);
          expect(ctx.replaceEndCol).toBeLessThanOrEqual(line.length);

          const result = buildCompletionCandidates({
            entities: sampleEntities,
            linesBefore: [],
            currentLine: line,
            col,
            triggeredByQuote,
            ext: '.jsonc',
            context: ctx,
          });
          if (result) {
            expect(result.isIncomplete).toBe(true);
            expect(result.items.length).toBeLessThanOrEqual(sampleEntities.length);
          }
        }
      ),
      { numRuns: 100 }
    );
  });

  it('extracts valid UTF-16 line/col ranges in extractCodeSelfIdLocations and extractJsonSelfIdLocations', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('.cs', '.ts', '.js'),
        fc.array(
          fc.oneof(
            adversarialChunkArb,
            mongoIdArb.map((id) => `NewId = "${id}";`),
            mongoIdArb.map((id) => `customId: '${id}',`)
          ),
          { minLength: 1, maxLength: 16 }
        ).map((parts) => parts.join('')),
        (ext, input) => {
          const lines = input.split('\n');
          const locs = extractCodeSelfIdLocations(input, ext);
          for (const loc of locs) {
            const lineText = lines[loc.line] ?? '';
            expect(loc.endCol - loc.startCol).toBe(24);
            expect(lineText.slice(loc.startCol, loc.endCol).toLowerCase()).toBe(loc.id);
          }
        }
      ),
      { numRuns: 100 }
    );

    fc.assert(
      fc.property(
        fc.array(mongoIdArb, { minLength: 1, maxLength: 5 }),
        (ids) => {
          const obj: Record<string, unknown> = {};
          ids.forEach((id, i) => {
            if (i % 2 === 0) {
              obj[`entry${i}`] = { _id: id };
            } else {
              obj[id] = { itemTplToClone: '5447a9cd4bdc2dbd208b4567' };
            }
          });
          const text = JSON.stringify(obj, null, 2);
          const lines = text.split('\n');
          const locs = extractJsonSelfIdLocations(text);
          expect(locs.length).toBeGreaterThanOrEqual(1);
          for (const loc of locs) {
            const lineText = lines[loc.line] ?? '';
            expect(loc.endCol - loc.startCol).toBe(24);
            expect(lineText.slice(loc.startCol, loc.endCol).toLowerCase()).toBe(loc.id);
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  it('keeps stripCommentsPreservingPositions idempotent across .jsonc, .ts, and .cs', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('.jsonc', '.ts', '.cs'),
        adversarialDocArb,
        (ext, doc) => {
          const once = stripCommentsPreservingPositions(doc, ext);
          const twice = stripCommentsPreservingPositions(once, ext);
          expect(twice).toBe(once);
        }
      ),
      { numRuns: 60 }
    );
  });

  it('roundtrips upsertSptIdsEntry and exportModToSptIdsJsonc through parseSptIdsText with repeat-export idempotence', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            mongoIdArb,
            safeLabelArb,
            fc.option(safeLabelArb, { nil: undefined }),
            fc.constantFrom<'item' | 'quest' | 'node' | 'custom'>('item', 'quest', 'node', 'custom')
          ),
          { minLength: 1, maxLength: 6 }
        ),
        (entries) => {
          // 1. upsertSptIdsEntry roundtrip
          let upsertedText: string | null = null;
          const expectedLabels = new Map<string, string>();
          for (const [rawId, label] of entries) {
            const id = rawId.toLowerCase();
            upsertedText = upsertSptIdsEntry(upsertedText, rawId, label);
            expectedLabels.set(id, label.trim());
          }
          const parsedUpsert = parseSptIdsText(upsertedText ?? '{}', '.sptids.jsonc');
          expect(parsedUpsert.size).toBe(expectedLabels.size);
          for (const [id, expectedName] of expectedLabels) {
            expect(parsedUpsert.get(id)?.name).toBe(expectedName);
          }

          // 2. exportModToSptIdsJsonc roundtrip + repeat-export idempotence
          const extracted = new Map<string, CompactEntity>();
          for (const [rawId, name, shortName, kind] of entries) {
            const id = rawId.toLowerCase();
            extracted.set(id, { id, kind, name, shortName, source: 'sptids' });
          }

          const pass1 = exportModToSptIdsJsonc({
            existingText: null,
            extracted,
          });
          expect(pass1.addedCount).toBe(extracted.size);

          const parsedExport = parseSptIdsText(pass1.text, '.sptids.jsonc');
          expect(parsedExport.size).toBe(extracted.size);
          for (const [id, entity] of extracted) {
            const loaded = parsedExport.get(id);
            expect(loaded).toBeDefined();
            expect(loaded?.name).toBe(entity.name.trim());
            expect(loaded?.kind).toBe(entity.kind);
            const expectedShort =
              entity.shortName && entity.shortName.trim() !== entity.name.trim()
                ? entity.shortName.trim()
                : undefined;
            expect(loaded?.shortName).toBe(expectedShort);
          }

          const pass2 = exportModToSptIdsJsonc({
            existingText: pass1.text,
            extracted,
          });
          expect(pass2.addedCount).toBe(0);
          expect(pass2.updatedCount).toBe(0);
          expect(pass2.skippedExistingCount).toBe(extracted.size);
          expect(pass2.text).toBe(pass1.text);
        }
      ),
      { numRuns: 45 }
    );
  });

  it('keeps annotateTextWithNames idempotent and neutralizes */ comment breakouts', () => {
    const nonHexLabelArb = fc
      .string({ minLength: 1, maxLength: 30 })
      .map((s) => s.replace(/[\r\n\u0000-\u001f]/g, ' ').replace(/[0-9a-fA-F]{6,}/g, 'x').trim())
      .filter((s) => s.length > 0);

    fc.assert(
      fc.property(
        fc.constantFrom('.jsonc', '.ts', '.cs', '.log'),
        fc.array(fc.tuple(mongoIdArb, nonHexLabelArb), { minLength: 1, maxLength: 5 }),
        (ext, pairs) => {
          const entities = new Map<string, CompactEntity>();
          const lines: string[] = [];
          for (const [rawId, label] of pairs) {
            const id = rawId.toLowerCase();
            entities.set(id, { id, kind: 'item', name: label, source: 'vanilla' });
            lines.push(ext === '.log' ? `id=${rawId}` : `  "id": "${rawId}",`);
          }
          const input = lines.join('\n');
          const lookup = (id: string): CompactEntity | undefined => entities.get(id);

          const pass1 = annotateTextWithNames({ text: input, ext, lookup });
          expect(pass1.annotatedCount).toBe(pairs.length);

          const pass2 = annotateTextWithNames({ text: pass1.text, ext, lookup });
          expect(pass2.annotatedCount).toBe(0);
          expect(pass2.text).toBe(pass1.text);
        }
      ),
      { numRuns: 50 }
    );

    fc.assert(
      fc.property(
        fc.constantFrom('.jsonc', '.ts', '.cs'),
        mongoIdArb,
        nonHexLabelArb,
        nonHexLabelArb,
        (ext, rawId, prefix, suffix) => {
          const id = rawId.toLowerCase();
          const maliciousName = `${prefix} */ ${suffix}`;
          const line = `  "_tpl": "${rawId}",`;
          const lookup = (queryId: string): CompactEntity | undefined =>
            queryId === id
              ? { id, kind: 'item', name: maliciousName, source: 'vanilla' }
              : undefined;

          const pass1 = annotateTextWithNames({ text: line, ext, lookup });
          expect(pass1.annotatedCount).toBe(1);
          expect(pass1.style).toBe('block-comment');

          // Stripping comments must recover ONLY the original code tokens (zero label breakout)
          const stripped = stripCommentsPreservingPositions(pass1.text, ext);
          expect(stripped.replace(/\s+/g, '')).toBe(line.replace(/\s+/g, ''));
          expect(pass1.text.match(/\*\//g)?.length).toBe(1);

          const pass2 = annotateTextWithNames({ text: pass1.text, ext, lookup });
          expect(pass2.annotatedCount).toBe(0);
          expect(pass2.text).toBe(pass1.text);
        }
      ),
      { numRuns: 50 }
    );
  });

  it('roundtrips buildRawEntityUriString and parseRawEntityUriParts across all non-custom EntityKinds', () => {
    const nonCustomKinds: readonly EntityKind[] = Object.keys(ENTITY_KIND_LABELS).filter(
      (k): k is EntityKind => isValidEntityKind(k) && k !== 'custom'
    );
    expect(nonCustomKinds.length).toBeGreaterThan(10);

    fc.assert(
      fc.property(
        fc.constantFrom(...nonCustomKinds),
        mongoIdArb,
        (kind, rawId) => {
          const uri = buildRawEntityUriString(kind, rawId);
          expect(uri).not.toBeNull();
          const url = new URL(uri ?? '');
          expect(url.protocol).toBe('spt-id-lens:');
          expect(url.host).toBe('entity');
          expect(parseRawEntityUriParts(url.host, url.pathname)).toEqual({
            kind,
            id: rawId.toLowerCase(),
          });
          expect(buildRawEntityUriString('custom', rawId)).toBeNull();
          expect(parseRawEntityUriParts('entity', `/custom/${rawId.toLowerCase()}.jsonc`)).toBeNull();
        }
      ),
      { numRuns: 50 }
    );
  });

  it('enforces searchEntities limit, hasMore, filter monotonicity, and cycle safety on random parent graphs', () => {
    const searchKinds: readonly EntityKind[] = [
      'item',
      'node',
      'quest',
      'trader',
      'handbookCategory',
      'customizationNode',
      'itemSlot',
    ];
    const wordArb = fc.constantFrom(
      'alpha',
      'beta',
      'carbine',
      'rifle',
      'optic',
      'scope',
      'quest',
      'trader'
    );
    const graphSizeArb = fc.integer({ min: 1, max: 20 });

    fc.assert(
      fc.property(
        graphSizeArb.chain((size) =>
          fc.tuple(
            fc.array(
              fc.record({
                kind: fc.constantFrom(...searchKinds),
                w1: wordArb,
                w2: wordArb,
                parentIdx: fc.option(fc.integer({ min: 0, max: size - 1 }), { nil: undefined }),
              }),
              { minLength: size, maxLength: size }
            ),
            fc.integer({ min: 1, max: 25 }),
            wordArb,
            wordArb,
            fc.constantFrom('@item', '@quest', '@trader', '@node'),
            fc.integer({ min: 0, max: size - 1 })
          )
        ),
        ([specs, limit, tok1, tok2, kindFilter, rootIdx]) => {
          const ids = specs.map((_, idx) =>
            `a0000000000000000000${idx.toString(16).padStart(4, '0')}`
          );
          const entities: CompactEntity[] = specs.map((spec, idx) => ({
            id: ids[idx]!,
            kind: spec.kind,
            name: `${spec.w1} ${spec.w2} ${idx}`,
            shortName: spec.w1,
            parentId: spec.parentIdx !== undefined ? ids[spec.parentIdx] : undefined,
            source: 'vanilla',
          }));

          const baseRes = searchEntities(entities, tok1, { limit, includeStructural: false });
          expect(baseRes.hits.length).toBeLessThanOrEqual(limit);
          expect(baseRes.hasMore).toBe(baseRes.totalMatches > limit);

          // Adding a second text token never increases totalMatches
          const narrowerText = searchEntities(entities, `${tok1} ${tok2}`, {
            limit,
            includeStructural: false,
          });
          expect(narrowerText.hits.length).toBeLessThanOrEqual(limit);
          expect(narrowerText.hasMore).toBe(narrowerText.totalMatches > limit);
          expect(narrowerText.totalMatches).toBeLessThanOrEqual(baseRes.totalMatches);

          // Adding a @kind filter never increases totalMatches when structural inclusion is fixed
          const narrowerKind = searchEntities(entities, `${tok1} ${kindFilter}`, {
            limit,
            includeStructural: false,
          });
          expect(narrowerKind.totalMatches).toBeLessThanOrEqual(baseRes.totalMatches);

          // Cycle safety on arbitrary parent graphs (including self-loops and multi-node cycles)
          const rootId = ids[rootIdx]!;
          const descendants = findTransitiveDescendants(entities, rootId);
          const uniqueDescIds = new Set(descendants.map((d) => d.id));
          expect(uniqueDescIds.size).toBe(descendants.length);
          for (const desc of descendants) {
            expect(desc.kind).not.toBe('node');
            expect(desc.kind).not.toBe('customizationNode');
            expect(desc.kind).not.toBe('handbookCategory');
          }

          const parentSearch = searchEntities(entities, `@parent:${rootId}`, { limit });
          expect(parentSearch.hits.length).toBeLessThanOrEqual(limit);
          expect(parentSearch.hasMore).toBe(parentSearch.totalMatches > limit);
        }
      ),
      { numRuns: 50 }
    );
  });
});

describe('Layer 1: AJV JSON Schema validation (draft-07 .sptids & draft-2020-12 mod.watch.jsonc)', () => {
  const sptIdsSchema = JSON.parse(
    readFileSync(join(process.cwd(), 'schemas', 'sptids.v1.schema.json'), 'utf8')
  ) as Record<string, unknown>;
  const watchProfileSchema = JSON.parse(
    readFileSync(join(process.cwd(), 'tests', 'schemas', 'watch-profile.v2.schema.json'), 'utf8')
  ) as Record<string, unknown>;

  const ajvDraft07 = new Ajv({ allErrors: true, strict: false });
  const validateSptIds = ajvDraft07.compile(sptIdsSchema);

  const ajvDraft2020 = new Ajv2020({ allErrors: true, strict: false });
  const validateWatchProfile = ajvDraft2020.compile(watchProfileSchema);

  it('validates all fresh and comment-preserving upsertSptIdsEntry mutations against sptids.v1.schema.json', () => {
    fc.assert(
      fc.property(
        fc.array(fc.tuple(mongoIdArb, safeLabelArb), { minLength: 1, maxLength: 6 }),
        (entries) => {
          // 1. Fresh creation path (must omit remote $schema)
          const [firstId, firstLabel] = entries[0]!;
          let text = upsertSptIdsEntry(null, firstId, firstLabel);
          const freshObj = parseJsoncText(text, '.sptids.jsonc') as Record<string, unknown>;
          expect(freshObj['$schema']).toBeUndefined();
          expect(validateSptIds(freshObj), JSON.stringify(validateSptIds.errors)).toBe(true);

          // 2. Subsequent comment-preserving mutations
          let commented = `{\n  // preserve user comment\n  "schemaVersion": 1\n}\n`;
          for (const [id, label] of entries) {
            commented = upsertSptIdsEntry(commented, id, label);
            expect(commented).toContain('// preserve user comment');
            const parsed = parseJsoncText(commented, '.sptids.jsonc');
            expect(validateSptIds(parsed), JSON.stringify(validateSptIds.errors)).toBe(true);
          }

          for (const [id, label] of entries.slice(1)) {
            text = upsertSptIdsEntry(text, id, label);
          }
          const finalObj = parseJsoncText(text, '.sptids.jsonc');
          expect(validateSptIds(finalObj), JSON.stringify(validateSptIds.errors)).toBe(true);
        }
      ),
      { numRuns: 50 }
    );

    // Rich object entry (including optional 24-hex parentId) validates; malformed entries fail schema validation
    expect(
      validateSptIds({
        schemaVersion: 1,
        '66f000000000000000000001': {
          name: 'Custom Keycard',
          shortName: 'CKey',
          kind: 'item',
          parentId: '5c164d2286f774194c5e69fa',
          description: 'Opens test room.',
        },
      })
    ).toBe(true);
    expect(
      validateSptIds({
        schemaVersion: 1,
        '66f000000000000000000001': {
          name: 'Bad Parent',
          parentId: 'not-a-24-hex-id',
        },
      })
    ).toBe(false);
    expect(
      validateSptIds({
        schemaVersion: 1,
        '66f000000000000000000001': {
          name: 'Extra Prop',
          _props: {},
        },
      })
    ).toBe(false);
    expect(validateSptIds({ schemaVersion: 2 })).toBe(false);
    expect(validateSptIds({ schemaVersion: 1, notAnId: 'Bad Key' })).toBe(false);
    expect(validateSptIds({ notAnId: 'Bad Key' })).toBe(false);
    expect(validateSptIds({ schemaVersion: 1, '66f000000000000000000001': '' })).toBe(false);
    expect(
      validateSptIds({ schemaVersion: 1, '66f000000000000000000001': { shortName: 'MissingName' } })
    ).toBe(false);
    expect(
      validateSptIds({ '66f000000000000000000001': { shortName: 'MissingName' } })
    ).toBe(false);

    // Legacy SPT ID Highlighter (.sptids) formats validate cleanly without schemaVersion
    expect(
      validateSptIds({
        '66a0f0a1b2c3d4e5f6a7b8c9': {
          en: {
            Name: 'My Custom Rifle',
            ShortName: 'MCR',
            Type: 'Item',
            Parent: 'AssaultRifle',
            ParentID: '5447b5f14bdc2d61278b4567',
            Weight: 3.2,
            FleaBlacklisted: true,
          },
          fr: {
            Name: 'Mon Fusil',
            ShortName: 'MF',
          },
        },
      })
    ).toBe(true);
    expect(
      validateSptIds({
        en: {
          '66a0f0a1b2c3d4e5f6a7b8c9 Name': 'Suffix Rifle',
          '66a0f0a1b2c3d4e5f6a7b8c9 ShortName': 'SR',
          '66a0f0a1b2c3d4e5f6a7b8c9 Description': 'Legacy suffix entry',
          '66a0f0a1b2c3d4e5f6a7b8ca': {
            Name: 'Locale-Outer Object',
            ShortName: 'LOO',
          },
        },
      })
    ).toBe(true);
    expect(
      validateSptIds({
        '66a0f0a1b2c3d4e5f6a7b8c9 Name': 'Root Suffix Rifle',
        '66a0f0a1b2c3d4e5f6a7b8c9 ShortName': 'RSR',
      })
    ).toBe(true);

    // Legacy branches MUST reject schemaVersion and hybrid/invalid structures
    expect(
      validateSptIds({
        schemaVersion: 1,
        en: {
          '66a0f0a1b2c3d4e5f6a7b8c9': { Name: 'Hybrid Rejected' },
        },
      })
    ).toBe(false);
    expect(
      validateSptIds({
        en: {
          notAnId: 'Invalid Nested Key',
        },
      })
    ).toBe(false);
    expect(
      validateSptIds({
        en: {
          '66a0f0a1b2c3d4e5f6a7b8c9': { Name: 'Locale Outer' },
        },
        '66a0f0a1b2c3d4e5f6a7b8ca': 'Hybrid Root Key Rejected',
      })
    ).toBe(false);
  });

  it('validates all fresh and comment-preserving addIgnoredIdToWatchProfile mutations against watch-profile.v2.schema.json', () => {
    fc.assert(
      fc.property(
        fc.array(mongoIdArb, { minLength: 1, maxLength: 6 }),
        (ids) => {
          // 1. Fresh creation path
          const fresh = addIgnoredIdToWatchProfile(null, ids[0]!);
          expect(fresh.alreadyPresent).toBe(false);
          let text = fresh.updatedText;
          expect(
            validateWatchProfile(parseJsoncText(text, 'mod.watch.jsonc')),
            JSON.stringify(validateWatchProfile.errors)
          ).toBe(true);

          // 2. Subsequent mutations + duplicate idempotency
          for (const id of ids.slice(1)) {
            const next = addIgnoredIdToWatchProfile(text, id);
            text = next.updatedText;
            expect(
              validateWatchProfile(parseJsoncText(text, 'mod.watch.jsonc')),
              JSON.stringify(validateWatchProfile.errors)
            ).toBe(true);
          }
          const dup = addIgnoredIdToWatchProfile(text, ids[0]!);
          expect(dup.alreadyPresent).toBe(true);
          expect(dup.updatedText).toBe(text);

          // 3. Existing commented profile without ignoredIds
          let commented = [
            '{',
            '  // keep header comment',
            '  "schemaVersion": 2,',
            '  "scanDirs": ["."],',
            '  "watchedIds": ["100000000000000000000002"]',
            '}',
            '',
          ].join('\n');
          for (const id of ids) {
            commented = addIgnoredIdToWatchProfile(commented, id).updatedText;
            expect(commented).toContain('// keep header comment');
            expect(
              validateWatchProfile(parseJsoncText(commented, 'mod.watch.jsonc')),
              JSON.stringify(validateWatchProfile.errors)
            ).toBe(true);
          }
        }
      ),
      { numRuns: 50 }
    );

    // Negative cases fail draft-2020-12 schema
    expect(validateWatchProfile({ schemaVersion: 1 })).toBe(false);
    expect(validateWatchProfile({ schemaVersion: 2, ignoredIds: ['not-24-hex'] })).toBe(false);
    expect(validateWatchProfile({ schemaVersion: 2, unknownField: true })).toBe(false);
  });

  it('validates all fresh and comment-preserving addWatchedTargetToWatchProfile mutations against watch-profile.v2.schema.json', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<'watchedIds' | 'watchedParents'>('watchedIds', 'watchedParents'),
        fc.array(mongoIdArb, { minLength: 1, maxLength: 5 }),
        (target, ids) => {
          const fresh = addWatchedTargetToWatchProfile(null, target, ids[0]!);
          expect(fresh.alreadyPresent).toBe(false);
          let text = fresh.updatedText;
          expect(
            validateWatchProfile(parseJsoncText(text, 'mod.watch.jsonc')),
            JSON.stringify(validateWatchProfile.errors)
          ).toBe(true);

          for (const id of ids.slice(1)) {
            text = addWatchedTargetToWatchProfile(text, target, id).updatedText;
            expect(
              validateWatchProfile(parseJsoncText(text, 'mod.watch.jsonc')),
              JSON.stringify(validateWatchProfile.errors)
            ).toBe(true);
          }

          let commented = [
            '{',
            '  // keep watched comment',
            '  "schemaVersion": 2,',
            '  "scanDirs": ["."]',
            '}',
            '',
          ].join('\n');
          for (const id of ids) {
            commented = addWatchedTargetToWatchProfile(commented, target, id).updatedText;
            expect(commented).toContain('// keep watched comment');
            expect(
              validateWatchProfile(parseJsoncText(commented, 'mod.watch.jsonc')),
              JSON.stringify(validateWatchProfile.errors)
            ).toBe(true);
          }
        }
      ),
      { numRuns: 40 }
    );
  });

  it('validates comment-preserving exportModToSptIdsJsonc batch exports against sptids.v1.schema.json', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            mongoIdArb,
            safeLabelArb,
            fc.option(safeLabelArb, { nil: undefined }),
            fc.constantFrom<'item' | 'quest' | 'node' | 'custom'>('item', 'quest', 'node', 'custom'),
            fc.option(mongoIdArb, { nil: undefined })
          ),
          { minLength: 1, maxLength: 6 }
        ),
        (entries) => {
          const extracted = new Map<string, CompactEntity>();
          for (const [rawId, name, shortName, kind, parentId] of entries) {
            const id = rawId.toLowerCase();
            extracted.set(id, { id, kind, name, shortName, parentId, source: 'sptids' });
          }

          const existing = `{\n  // keep header\n  "schemaVersion": 1\n}\n`;
          const res = exportModToSptIdsJsonc({
            existingText: existing,
            extracted,
          });
          expect(res.text).toContain('// keep header');
          const parsed = parseJsoncText(res.text, '.sptids.jsonc');
          expect(validateSptIds(parsed), JSON.stringify(validateSptIds.errors)).toBe(true);
          const loaded = parseSptIdsText(res.text, '.sptids.jsonc');
          for (const [id, entity] of extracted) {
            const expectedParent =
              entity.parentId && entity.parentId.toLowerCase() !== id
                ? entity.parentId.toLowerCase()
                : undefined;
            expect(loaded.get(id)?.parentId).toBe(expectedParent);
          }
        }
      ),
      { numRuns: 50 }
    );
  });
});
