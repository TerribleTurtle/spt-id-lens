import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CompactIndex } from '../src/core/compactIndex.js';
import { readDotEnvValue, resolveSptDataPaths } from '../src/core/paths.js';
import { handleWorkerRequest } from '../src/worker/indexer.worker.js';

function findLiveSpt50Dir(): string | null {
  const candidates: Array<string | null | undefined> = [
    process.env['SPT_50_DATA_DIR'],
    process.env['SPT_DATA_DIR'],
    readDotEnvValue(resolve(process.cwd(), '..', 'spt-data-diff', '.env'), 'SPT_50_DATA_DIR'),
    resolve(
      process.cwd(),
      '..',
      '..',
      'oss',
      'server-csharp',
      'Libraries',
      'SPTushonka.Server.Assets',
      'SPT_Data'
    ),
  ];

  for (const cand of candidates) {
    if (!cand) {
      continue;
    }
    const resolved = resolveSptDataPaths(cand);
    if (resolved) {
      return resolved.dataRoot;
    }
  }
  return null;
}

describe('Live SPT 5.0 benchmark (skips cleanly if absent)', () => {
  it('benchmarks cold & cached worker load and memory footprint on local SPT 5.0 SPT_Data', async () => {
    const spt50Dir = findLiveSpt50Dir();
    if (!spt50Dir) {
      console.log('[liveBenchmark] Skipped: no local SPT 5.0 SPT_Data directory found.');
      return;
    }

    const cacheDir = mkdtempSync(join(tmpdir(), 'spt50-bench-cache-'));
    try {
      const heapBeforeMb = process.memoryUsage().heapUsed / (1024 * 1024);

      const cold = await handleWorkerRequest({
        type: 'load',
        requestId: 1,
        sourcePath: spt50Dir,
        locale: 'en',
        cacheDir,
      });
      expect(cold.type).toBe('loaded');
      if (cold.type !== 'loaded') {
        return;
      }

      const heapAfterColdMb = process.memoryUsage().heapUsed / (1024 * 1024);
      const cached = await handleWorkerRequest({
        type: 'load',
        requestId: 2,
        sourcePath: spt50Dir,
        locale: 'en',
        cacheDir,
      });
      expect(cached.type).toBe('loaded');
      if (cached.type !== 'loaded') {
        return;
      }

      const index = new CompactIndex(cached.payload);
      expect(cold.payload.summary.fromCache).toBe(false);
      expect(cached.payload.summary.fromCache).toBe(true);
      expect(index.getEntityCount()).toBeGreaterThan(5000);
      expect(index.summary.countsByKind['achievement'] ?? 0).toBeGreaterThan(0);

      // Assert raw serialized IPC/cache payload stays well under 10 MB after rich hover stats
      const rawBytes = Buffer.byteLength(JSON.stringify(cold.payload), 'utf8');
      expect(rawBytes).toBeLessThan(10 * 1024 * 1024);

      console.log(
        `[liveBenchmark] SPT 5.0 (${spt50Dir}): entities=${index.getEntityCount()}, catalogIds=${index.getCatalogIdCount()}, ` +
          `payload=${(rawBytes / (1024 * 1024)).toFixed(2)}MB, ` +
          `cold=${cold.payload.summary.elapsedMs}ms, cached=${cached.payload.summary.elapsedMs}ms, ` +
          `heapDelta=${(heapAfterColdMb - heapBeforeMb).toFixed(1)}MB, ` +
          `locales=${index.summary.availableLocales.length}, ` +
          `achievements=${index.summary.countsByKind['achievement'] ?? 0}`
      );
    } finally {
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});
