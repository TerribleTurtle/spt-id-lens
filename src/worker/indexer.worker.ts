import { statSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import {
  computeLiveSptFingerprint,
  computeSnapshotFingerprint,
  readCachedIndex,
  writeCachedIndex,
} from '../core/cache.js';
import {
  appendUniqueEntityLocation,
  collectWorkspaceSelfIdData,
  scanWorkspaceFoldersForDiagnostics,
} from '../core/diagnosticsEngine.js';
import { normalizeMongoId, type JsonRecord } from '../core/json.js';
import { indexExternalIdSources } from '../core/modIndexer.js';
import { detectDataSource, resolveSptDataPaths } from '../core/paths.js';
import { extractRawEntity, parseSnapshotObject } from '../core/rawEntityExtractor.js';
import {
  formatSnapshotLocaleWarning,
  loadFromSnapshot,
  SnapshotLoadError,
} from '../core/snapshotLoader.js';
import { loadFromSptData } from '../core/sptLoader.js';
import type {
  CompactEntity,
  EntityLocation,
  SerializedIndexPayload,
  WorkerRequest,
  WorkerResponse,
} from '../core/types.js';

let cachedCatalogIds: ReadonlySet<string> | null = null;
let lastLoadedRequestId = -1;

const RAW_SNAPSHOT_CACHE_TTL_MS = 30_000;
let cachedRawSnapshot: {
  key: string;
  parsed: JsonRecord;
  timer: ReturnType<typeof setTimeout>;
} | null = null;
let inFlightSnapshotParse: {
  key: string;
  promise: Promise<JsonRecord>;
} | null = null;

function clearCachedRawSnapshot(): void {
  if (cachedRawSnapshot) {
    clearTimeout(cachedRawSnapshot.timer);
    cachedRawSnapshot = null;
  }
}

function getSnapshotCacheKey(snapshotPath: string): string {
  try {
    const st = statSync(snapshotPath);
    return `${snapshotPath}|${st.size}|${Math.trunc(st.mtimeMs)}`;
  } catch {
    return snapshotPath;
  }
}

async function getCachedOrParseSnapshot(snapshotPath: string): Promise<JsonRecord> {
  const key = getSnapshotCacheKey(snapshotPath);
  if (cachedRawSnapshot && cachedRawSnapshot.key === key) {
    clearTimeout(cachedRawSnapshot.timer);
    cachedRawSnapshot.timer = setTimeout(clearCachedRawSnapshot, RAW_SNAPSHOT_CACHE_TTL_MS);
    cachedRawSnapshot.timer.unref?.();
    return cachedRawSnapshot.parsed;
  }

  if (inFlightSnapshotParse && inFlightSnapshotParse.key === key) {
    return inFlightSnapshotParse.promise;
  }

  const promise = parseSnapshotObject(snapshotPath)
    .then((parsed) => {
      clearCachedRawSnapshot();
      const timer = setTimeout(clearCachedRawSnapshot, RAW_SNAPSHOT_CACHE_TTL_MS);
      timer.unref?.();
      cachedRawSnapshot = { key, parsed, timer };
      return parsed;
    })
    .finally(() => {
      if (inFlightSnapshotParse?.promise === promise) {
        inFlightSnapshotParse = null;
      }
    });

  inFlightSnapshotParse = { key, promise };
  return promise;
}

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
  clearCachedRawSnapshot();
}

export function resetWorkerCatalogCacheForTest(): void {
  cachedCatalogIds = null;
  lastLoadedRequestId = -1;
  clearCachedRawSnapshot();
  inFlightSnapshotParse = null;
}

export async function handleWorkerRequest(req: WorkerRequest): Promise<WorkerResponse> {
  const started = performance.now();
  if (req.type === 'collectSelfIds') {
    try {
      const selfIds = new Set<string>();
      const selfIdLocations: Record<string, EntityLocation[]> = {};
      for (const folder of req.workspaceFolders) {
        const data = collectWorkspaceSelfIdData(folder, { includeTests: req.includeTests });
        for (const id of data.selfIds) {
          selfIds.add(id);
        }
        for (const [id, locs] of data.locations.entries()) {
          let target = selfIdLocations[id];
          if (!target) {
            target = [];
            selfIdLocations[id] = target;
          }
          for (const loc of locs) {
            appendUniqueEntityLocation(target, loc);
          }
        }
      }
      return {
        type: 'selfIds',
        requestId: req.requestId,
        selfIds: Array.from(selfIds),
        selfIdLocations,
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

      let externalCustomEntities: Map<string, CompactEntity> | undefined;
      if (req.externalCustomIds && req.externalCustomIds.length > 0) {
        externalCustomEntities = new Map<string, CompactEntity>();
        for (const rawId of req.externalCustomIds) {
          const norm = normalizeMongoId(rawId);
          if (norm) {
            externalCustomEntities.set(norm, {
              id: norm,
              kind: 'custom',
              name: norm,
              source: 'sptids',
            });
          }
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
          externalCustomEntities,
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

  if (req.type === 'indexExternalMods') {
    try {
      const indexed = indexExternalIdSources({
        extraIdFiles: req.extraIdFiles,
        installedModsDir: req.installedModsDir,
        workspaceFolders: req.workspaceFolders,
      });
      const locationsObj: Record<string, EntityLocation> = {};
      for (const [id, loc] of indexed.locations.entries()) {
        locationsObj[id] = loc;
      }
      return {
        type: 'externalMods',
        requestId: req.requestId,
        entities: Array.from(indexed.entities.values()),
        locations: locationsObj,
        filesLoaded: indexed.filesLoaded,
        warnings: indexed.warnings,
        elapsedMs: Math.round(performance.now() - started),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        type: 'error',
        requestId: req.requestId,
        code: 'EXTERNAL_MODS_FAILED',
        message,
      };
    }
  }

  if (req.type === 'extractRawEntity') {
    try {
      const source = detectDataSource(req.sourcePath);
      const preParsedSnapshot =
        source.kind === 'snapshot' ? await getCachedOrParseSnapshot(source.rootPath) : undefined;
      const extracted = await extractRawEntity(
        req.sourcePath,
        req.id,
        req.kind,
        req.hint,
        preParsedSnapshot
      );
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
