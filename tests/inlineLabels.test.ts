import { describe, expect, it } from 'vitest';
import {
  computeViewportInlineLabels,
  MAX_INLINE_LABELS_PER_VIEWPORT,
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
});
