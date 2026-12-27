import { parentPort } from 'node:worker_threads';
import {
  computeLiveSptFingerprint,
  computeSnapshotFingerprint,
  readCachedIndex,
  writeCachedIndex,
} from '../core/cache.js';
import { detectDataSource, resolveSptDataPaths } from '../core/paths.js';
import { loadFromSnapshot, SnapshotLoadError } from '../core/snapshotLoader.js';
import { loadFromSptData } from '../core/sptLoader.js';
import type { WorkerRequest, WorkerResponse } from '../core/types.js';

export async function handleWorkerRequest(req: WorkerRequest): Promise<WorkerResponse> {
  const started = performance.now();
  try {
    const source = detectDataSource(req.sourcePath);
    const requestedLocale = req.locale.trim() || 'en';

    if (source.kind === 'snapshot') {
      const fingerprint = computeSnapshotFingerprint(source.rootPath);
      if (req.cacheDir && !req.bypassCache) {
        const cached = readCachedIndex(req.cacheDir, source.rootPath, 'en', fingerprint);
        if (cached) {
          const warnings = [...cached.summary.warnings];
          if (requestedLocale.toLowerCase() !== 'en') {
            warnings.push(
              `Snapshot stores English display names only (requested "${requestedLocale}"). Switch to a live SPT_Data folder to use other locales.`
            );
          }
          return {
            type: 'loaded',
            requestId: req.requestId,
            payload: {
              ...cached,
              summary: {
                ...cached.summary,
                fromCache: true,
                elapsedMs: Math.round(performance.now() - started),
                loadedAtMs: Date.now(),
                warnings,
              },
            },
          };
        }
      }

      const payload = await loadFromSnapshot(source, requestedLocale);
      if (req.cacheDir) {
        try {
          writeCachedIndex(req.cacheDir, source.rootPath, 'en', fingerprint, payload);
        } catch {
          // Best-effort cache write: never fail indexing if storage is read-only.
        }
      }

      return {
        type: 'loaded',
        requestId: req.requestId,
        payload,
      };
    }

    // Live SPT_Data source
    const resolved = resolveSptDataPaths(source.rootPath);
    if (!resolved) {
      return {
        type: 'error',
        requestId: req.requestId,
        code: 'INVALID_SPT_DATA',
        message: `Could not resolve SPT database/ directory under: ${source.rootPath}`,
      };
    }

    const fingerprint = computeLiveSptFingerprint(resolved, requestedLocale);
    if (req.cacheDir && !req.bypassCache) {
      const cached = readCachedIndex(
        req.cacheDir,
        resolved.databaseDir,
        requestedLocale,
        fingerprint
      );
      if (cached) {
        return {
          type: 'loaded',
          requestId: req.requestId,
          payload: {
            ...cached,
            summary: {
              ...cached.summary,
              source,
              fromCache: true,
              elapsedMs: Math.round(performance.now() - started),
              loadedAtMs: Date.now(),
            },
          },
        };
      }
    }

    const payload = loadFromSptData(source, resolved, requestedLocale);
    if (req.cacheDir) {
      try {
        writeCachedIndex(
          req.cacheDir,
          resolved.databaseDir,
          requestedLocale,
          fingerprint,
          payload
        );
      } catch {
        // Best-effort cache write
      }
    }

    return {
      type: 'loaded',
      requestId: req.requestId,
      payload,
    };
  } catch (err) {
    const code = err instanceof SnapshotLoadError ? err.code : 'LOAD_FAILED';
    const message = err instanceof Error ? err.message : String(err);
    return {
      type: 'error',
      requestId: req.requestId,
      code,
      message,
    };
  }
}

if (parentPort) {
  const port = parentPort;
  port.on('message', (req: WorkerRequest) => {
    void handleWorkerRequest(req).then((response) => {
      port.postMessage(response);
    });
  });
}
