import { describe, expect, it } from 'vitest';
import {
  annotateTextWithNames,
  resolveAnnotationStyle,
} from '../src/core/annotateSelection.js';
import {
  computeViewportInlineLabels,
  MAX_INLINE_LABELS_PER_VIEWPORT,
  prepareInlineLabelLines,
  shouldStripCommentsForInlineLabels,
} from '../src/core/inlineLabelsCore.js';
import type { CompactEntity } from '../src/core/types.js';

describe('Viewport inline labels', () => {
  const sampleEntities = new Map<string, CompactEntity>([
    [
      '100000000000000000000002',
      {
        id: '100000000000000000000002',
        kind: 'item',
        name: 'Test Carbines Mk1',
        shortName: 'Mk1',
        source: 'vanilla',
      },
    ],
    [
      'cccccccccccc000000000001',
      {
        id: 'cccccccccccc000000000001',
        kind: 'custom',
        name: 'Custom Sight',
        source: 'sptids',
      },
    ],
  ]);

  const lookup = (id: string): CompactEntity | undefined => sampleEntities.get(id);

  it('decorates only visible viewport lines and caps strictly at 200 per viewport', () => {
    const lines: string[] = [];
    for (let i = 0; i < 300; i++) {
      lines.push(`const id${i} = "100000000000000000000002";`);
    }
    const text = lines.join('\n');

    const fullViewport = computeViewportInlineLabels({
      text,
      ext: '.ts',
      visibleRanges: [{ startLine: 0, endLine: 299 }],
      lookup,
    });
    expect(fullViewport).toHaveLength(MAX_INLINE_LABELS_PER_VIEWPORT);
    expect(fullViewport[0]?.label).toBe('Mk1');

    const smallViewport = computeViewportInlineLabels({
      text,
      ext: '.ts',
      visibleRanges: [{ startLine: 10, endLine: 14 }],
      lookup,
    });
    expect(smallViewport).toHaveLength(5);
    expect(smallViewport[0]?.line).toBe(10);
    expect(smallViewport[4]?.line).toBe(14);
  });

  it('skips > 2,000 char minified lines (including 5 MB) while decorating normal lines', () => {
    const hugeLine = `const minified = "${'100000000000000000000002 '.repeat(210_000)}";`;
    const text = [
      'const normal = "100000000000000000000002";',
      hugeLine,
      'const custom = "cccccccccccc000000000001";',
      '// comment 100000000000000000000002 should not be double-labeled',
    ].join('\n');

    const t0 = performance.now();
    const labels = computeViewportInlineLabels({
      text,
      ext: '.ts',
      visibleRanges: [{ startLine: 0, endLine: 3 }],
      lookup,
    });
    const elapsed = performance.now() - t0;

    expect(labels.map((l) => ({ line: l.line, label: l.label }))).toEqual([
      { line: 0, label: 'Mk1' },
      { line: 2, label: 'Custom Sight' },
    ]);
    expect(elapsed).toBeLessThan(250);
  });

  it('reuses cached stripped lines across viewport ranges while honoring multi-line block comments', () => {
    const lines: string[] = [
      '/* block comment opened before viewport',
      'const commentedOut = "100000000000000000000002";',
      '*/',
      'const visibleA = "100000000000000000000002";',
    ];
    for (let i = 0; i < 4000; i++) {
      lines.push(`const filler${i} = "plain text";`);
    }
    lines.push('const visibleB = "cccccccccccc000000000001";');
    const text = lines.join('\n');

    const strippedLines = prepareInlineLabelLines(text, '.ts');
    const lastIdx = lines.length - 1;

    const labels = computeViewportInlineLabels({
      strippedLines,
      ext: '.ts',
      visibleRanges: [
        { startLine: 1, endLine: 3 },
        { startLine: lastIdx - 1, endLine: lastIdx },
      ],
      lookup,
    });
    expect(labels.map((l) => ({ line: l.line, label: l.label }))).toEqual([
      { line: 3, label: 'Mk1' },
      { line: lastIdx, label: 'Custom Sight' },
    ]);

    // Scrolling through 50 viewports using cached strippedLines must be near-instant
    const t0 = performance.now();
    for (let start = 0; start < 2500; start += 50) {
      computeViewportInlineLabels({
        strippedLines,
        ext: '.ts',
        visibleRanges: [{ startLine: start, endLine: start + 40 }],
        lookup,
      });
    }
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it('disables comment stripping for .log, .txt, .md, and plain-text untitled buffers', () => {
    expect(shouldStripCommentsForInlineLabels('.log')).toBe(false);
    expect(shouldStripCommentsForInlineLabels('.txt')).toBe(false);
    expect(shouldStripCommentsForInlineLabels('.md')).toBe(false);
    expect(shouldStripCommentsForInlineLabels('.markdown')).toBe(false);
    expect(shouldStripCommentsForInlineLabels('', 'plaintext')).toBe(false);
    expect(shouldStripCommentsForInlineLabels('', 'log')).toBe(false);
    expect(shouldStripCommentsForInlineLabels('', 'markdown')).toBe(false);
    expect(shouldStripCommentsForInlineLabels('.ts', 'typescript')).toBe(true);
    expect(shouldStripCommentsForInlineLabels('.jsonc', 'jsonc')).toBe(true);

    const logText = [
      '[2026-12-27] [ERROR] http://127.0.0.1:6969/item/100000000000000000000002 failed',
      '// trace prefix cccccccccccc000000000001 in server log',
      '# note 100000000000000000000002',
    ].join('\n');

    for (const ext of ['.log', '.txt', '.md']) {
      const prepared = prepareInlineLabelLines(logText, ext);
      const labels = computeViewportInlineLabels({
        strippedLines: prepared,
        ext,
        visibleRanges: [{ startLine: 0, endLine: 2 }],
        lookup,
      });
      expect(
        labels.map((l) => ({ line: l.line, id: l.id, label: l.label })),
        `expected plain-text labels for ${ext}`
      ).toEqual([
        { line: 0, id: '100000000000000000000002', label: 'Mk1' },
        { line: 1, id: 'cccccccccccc000000000001', label: 'Custom Sight' },
        { line: 2, id: '100000000000000000000002', label: 'Mk1' },
      ]);
    }

    // Untitled plaintext buffer (empty extension + plaintext languageId)
    const untitledPrepared = prepareInlineLabelLines(logText, '', undefined, {
      languageId: 'plaintext',
    });
    const untitledLabels = computeViewportInlineLabels({
      strippedLines: untitledPrepared,
      ext: '',
      languageId: 'plaintext',
      visibleRanges: [{ startLine: 0, endLine: 2 }],
      lookup,
    });
    expect(untitledLabels).toHaveLength(3);
  });

  it('annotates selections with /* Name */ in code/JSONC and [Name] in logs/plain text', () => {
    expect(resolveAnnotationStyle('.jsonc')).toBe('block-comment');
    expect(resolveAnnotationStyle('.cs', 'csharp')).toBe('block-comment');
    expect(resolveAnnotationStyle('.ts', 'typescript')).toBe('block-comment');
    expect(resolveAnnotationStyle('.log')).toBe('bracket');
    expect(resolveAnnotationStyle('.txt')).toBe('bracket');
    expect(resolveAnnotationStyle('.md')).toBe('bracket');
    expect(resolveAnnotationStyle('', 'plaintext')).toBe('bracket');

    // Code / JSONC mode: places /* Name */ after closing quote, skips comments & unknown IDs, preserves CRLF
    const jsoncInput = [
      '{',
      '  // 100000000000000000000002 commented out',
      '  "known": "100000000000000000000002",',
      '  "custom": "cccccccccccc000000000001",',
      '  "unknown": "deadbeefdeadbeefdeadbeef",',
      '  "guid": "10000000000000000000000212345678"',
      '}',
    ].join('\r\n');

    const codeResult = annotateTextWithNames({
      text: jsoncInput,
      ext: '.jsonc',
      lookup,
    });
    expect(codeResult.style).toBe('block-comment');
    expect(codeResult.annotatedCount).toBe(2);
    expect(codeResult.text).toBe(
      [
        '{',
        '  // 100000000000000000000002 commented out',
        '  "known": "100000000000000000000002" /* Test Carbines Mk1 */,',
        '  "custom": "cccccccccccc000000000001" /* Custom Sight */,',
        '  "unknown": "deadbeefdeadbeefdeadbeef",',
        '  "guid": "10000000000000000000000212345678"',
        '}',
      ].join('\r\n')
    );

    // Idempotency: re-annotating already annotated code does not duplicate /* Name */
    const secondPass = annotateTextWithNames({
      text: codeResult.text,
      ext: '.jsonc',
      lookup,
    });
    expect(secondPass.text).toBe(codeResult.text);
    expect(secondPass.annotatedCount).toBe(0);

    // Plain-text / log mode: uses [Name] and keeps URLs/prefixes intact
    const logInput = [
      '[ERROR] http://localhost:6969/item/100000000000000000000002 failed',
      'Missing item "cccccccccccc000000000001" in stash (unknown deadbeefdeadbeefdeadbeef)',
    ].join('\n');

    const logResult = annotateTextWithNames({
      text: logInput,
      ext: '.log',
      lookup,
    });
    expect(logResult.style).toBe('bracket');
    expect(logResult.annotatedCount).toBe(2);
    expect(logResult.text).toBe(
      [
        '[ERROR] http://localhost:6969/item/100000000000000000000002 [Test Carbines Mk1] failed',
        'Missing item "cccccccccccc000000000001" [Custom Sight] in stash (unknown deadbeefdeadbeefdeadbeef)',
      ].join('\n')
    );

    // Block-comment terminator safety (*/) inside entity name
    const trickyLookup = (id: string): CompactEntity | undefined =>
      id === '100000000000000000000002'
        ? { id, kind: 'item', name: 'Weird */ Name\nLine2', source: 'vanilla' }
        : undefined;
    const safeResult = annotateTextWithNames({
      text: 'const x = "100000000000000000000002";',
      ext: '.ts',
      lookup: trickyLookup,
    });
    expect(safeResult.text).toBe('const x = "100000000000000000000002" /* Weird * / Name Line2 */;');
  });
});
