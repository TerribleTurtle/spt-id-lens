import { parentPort } from 'node:worker_threads';
import {
  computeLiveSptFingerprint,
  computeSnapshotFingerprint,
  readCachedIndex,
  writeCachedIndex,
} from '../core/cache.js';
import {
  collectWorkspaceSelfIds,
  scanWorkspaceFoldersForDiagnostics,
} from '../core/diagnosticsEngine.js';
import { normalizeMongoId } from '../core/json.js';
import { detectDataSource, resolveSptDataPaths } from '../core/paths.js';
import { extractRawEntity } from '../core/rawEntityExtractor.js';
import {
  formatSnapshotLocaleWarning,
  loadFromSnapshot,
  SnapshotLoadError,
} from '../core/snapshotLoader.js';
import { loadFromSptData } from '../core/sptLoader.js';
import type {
  SerializedIndexPayload,
  WorkerRequest,
  WorkerResponse,
} from '../core/types.js';

let cachedCatalogIds: ReadonlySet<string> | null = null;
let lastLoadedRequestId = -1;

function recordLoadedCatalog(requestId: number, payload: SerializedIndexPayload): void {
  if (requestId < lastLoadedRequestId) {
    return;
  }
  const next = new Set<string>(payload.catalogIds);
  for (const entity of payload.entities) {
    next.add(entity.id);
  }
  cachedCatalogIds = next;
  lastLoadedRequestId = requestId;
}

export function resetWorkerCatalogCacheForTest(): void {
  cachedCatalogIds = null;
  lastLoadedRequestId = -1;
}

export async function handleWorkerRequest(req: WorkerRequest): Promise<WorkerResponse> {
  const started = performance.now();
  if (req.type === 'collectSelfIds') {
    try {
      const selfIds = new Set<string>();
      for (const folder of req.workspaceFolders) {
        for (const id of collectWorkspaceSelfIds(folder, { includeTests: req.includeTests })) {
          selfIds.add(id);
        }
      }
      return {
        type: 'selfIds',
        requestId: req.requestId,
        selfIds: Array.from(selfIds),
        elapsedMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        type: 'error',
        requestId: req.requestId,
        code: 'SELF_IDS_FAILED',
        message,
      };
    }
  }

  if (req.type === 'scanWorkspace') {
    try {
      let catalogSet: ReadonlySet<string> | null = null;
      if (req.catalogIds !== undefined) {
        const next = new Set<string>();
        for (const rawId of req.catalogIds) {
          const normalized = normalizeMongoId(rawId);
          if (normalized) {
            next.add(normalized);
          }
        }
        catalogSet = next;
      } else {
        catalogSet = cachedCatalogIds;
      }

      if (!catalogSet) {
        return {
          type: 'error',
          requestId: req.requestId,
          code: 'NO_INDEX_LOADED',
          message: 'No SPT index is loaded in the background worker.',
        };
      }

      let openFileOverrides: Map<string, string> | undefined;
      if (req.openFileOverrides && req.openFileOverrides.length > 0) {
        openFileOverrides = new Map<string, string>();
        for (const entry of req.openFileOverrides) {
          openFileOverrides.set(entry.filePath, entry.text);
        }
      }

      const activeCatalog = catalogSet;
      const scan = scanWorkspaceFoldersForDiagnostics(
        req.workspaceFolders,
        {
          hasCatalogId(id: string): boolean {
            const normalized = normalizeMongoId(id);
            return normalized ? activeCatalog.has(normalized) : false;
          },
        },
        {
          includeTests: req.includeTests,
          openFileOverrides,
        }
      );

      return {
        type: 'workspaceScan',
        requestId: req.requestId,
        filesScanned: scan.filesScanned,
        totalDiagnostics: scan.totalDiagnostics,
        results: scan.results,
        elapsedMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        type: 'error',
        requestId: req.requestId,
        code: 'WORKSPACE_SCAN_FAILED',
        message,
      };
    }
  }

  if (req.type === 'extractRawEntity') {
    try {
      const extracted = await extractRawEntity(req.sourcePath, req.id, req.kind, req.hint);
      return {
        type: 'rawEntity',
        requestId: req.requestId,
        found: extracted.found,
        sourceKind: extracted.sourceKind,
        sourceRelPath: extracted.sourceRelPath,
        rawJson: extracted.rawJson,
        reason: extracted.reason,
        elapsedMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      const code = err instanceof SnapshotLoadError ? err.code : 'RAW_EXTRACT_FAILED';
      const message = err instanceof Error ? err.message : String(err);
      return {
        type: 'error',
        requestId: req.requestId,
        code,
        message,
      };
    }
  }

  try {
    const source = detectDataSource(req.sourcePath);
    const requestedLocale = req.locale.trim() || 'en';

    if (source.kind === 'snapshot') {
      const fingerprint = computeSnapshotFingerprint(source.rootPath);
      const localeWarning = formatSnapshotLocaleWarning(requestedLocale);

      if (req.cacheDir && !req.bypassCache) {
        const cached = readCachedIndex(req.cacheDir, source.rootPath, 'en', fingerprint);
        if (cached) {
          recordLoadedCatalog(req.requestId, cached);
          const warnings = localeWarning
            ? [...cached.summary.warnings, localeWarning]
            : [...cached.summary.warnings];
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

      // Always parse & cache the clean English base payload; attach any non-en warning per request.
      const basePayload = await loadFromSnapshot(source, 'en');
      if (req.cacheDir) {
        try {
          writeCachedIndex(req.cacheDir, source.rootPath, 'en', fingerprint, basePayload);
        } catch {
          // Best-effort cache write: never fail indexing if storage is read-only.
        }
      }

      recordLoadedCatalog(req.requestId, basePayload);
      const payload = localeWarning
        ? {
            ...basePayload,
            summary: {
              ...basePayload.summary,
              warnings: [...basePayload.summary.warnings, localeWarning],
            },
          }
        : basePayload;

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
        recordLoadedCatalog(req.requestId, cached);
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

    recordLoadedCatalog(req.requestId, payload);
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
