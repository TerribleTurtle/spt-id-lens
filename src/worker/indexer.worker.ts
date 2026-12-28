import { parentPort } from 'node:worker_threads';
import {
  appendUniqueEntityLocation,
  collectWorkspaceSelfIdData,
  scanWorkspaceFoldersForDiagnostics,
} from '../core/diagnosticsEngine.js';
import {
  extractRawEntityCached,
  loadIndex,
  SnapshotObjectCache,
} from '../core/indexFacade.js';
import { normalizeMongoId } from '../core/json.js';
import { indexExternalIdSources } from '../core/modIndexer.js';
import { SnapshotLoadError } from '../core/snapshotLoader.js';
import type {
  CompactEntity,
  EntityLocation,
  SerializedIndexPayload,
  WorkerRequest,
  WorkerResponse,
} from '../core/types.js';

let cachedCatalogIds: ReadonlySet<string> | null = null;
let cachedCatalogEntities: ReadonlyMap<string, CompactEntity> | null = null;
let lastLoadedRequestId = -1;
const workerSnapshotCache = new SnapshotObjectCache();

function recordLoadedCatalog(requestId: number, payload: SerializedIndexPayload): void {
  if (requestId < lastLoadedRequestId) {
    return;
  }
  const next = new Set<string>(payload.catalogIds);
  const nextEntities = new Map<string, CompactEntity>();
  for (const entity of payload.entities) {
    next.add(entity.id);
    nextEntities.set(entity.id, entity);
  }
  cachedCatalogIds = next;
  cachedCatalogEntities = nextEntities;
  lastLoadedRequestId = requestId;
  workerSnapshotCache.clear();
}

export function resetWorkerCatalogCacheForTest(): void {
  cachedCatalogIds = null;
  cachedCatalogEntities = null;
  lastLoadedRequestId = -1;
  workerSnapshotCache.clear();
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
      const activeEntities = req.catalogIds === undefined ? cachedCatalogEntities : null;
      const scan = scanWorkspaceFoldersForDiagnostics(
        req.workspaceFolders,
        {
          hasCatalogId(id: string): boolean {
            const normalized = normalizeMongoId(id);
            return normalized ? activeCatalog.has(normalized) : false;
          },
          get: activeEntities
            ? (id: string): CompactEntity | undefined => {
                const normalized = normalizeMongoId(id);
                return normalized ? activeEntities.get(normalized) : undefined;
              }
            : undefined,
        },
        {
          includeTests: req.includeTests,
          openFileOverrides,
          externalCustomEntities,
          preferredLocale: req.preferredLocale,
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
        preferredLocale: req.preferredLocale,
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
      const extracted = await extractRawEntityCached({
        sourcePath: req.sourcePath,
        id: req.id,
        kind: req.kind,
        hint: req.hint,
        snapshotCache: workerSnapshotCache,
      });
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
    const payload = await loadIndex({
      sourcePath: req.sourcePath,
      locale: req.locale,
      cacheDir: req.cacheDir,
      bypassCache: req.bypassCache,
    });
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
