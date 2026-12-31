import { statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  computeLiveSptFingerprint,
  computeSnapshotFingerprint,
  readCachedIndex,
  writeCachedIndex,
} from './cache.js';
import { normalizePathKey } from './fsSecurity.js';
import type { JsonRecord } from './json.js';
import { detectDataSource } from './paths.js';
import {
  notFoundResult,
  type RawEntityExtractionResult,
} from './rawEntityHelpers.js';
import { extractRawEntityFromSnapshot } from './rawEntitySnapshot.js';
import { extractRawEntityFromSptData } from './rawEntitySptData.js';
import {
  formatSnapshotLocaleWarning,
  loadFromSnapshot,
  MAX_SNAPSHOT_INFLATED_BYTES,
  parseSnapshotObject,
} from './snapshotLoader.js';
import { loadFromSptData } from './sptLoader.js';
import type {
  EntityKind,
  ExtractRawEntityHint,
  SerializedIndexPayload,
} from './types.js';

const RAW_SNAPSHOT_CACHE_TTL_MS = 30_000;

export class SnapshotObjectCache {
  private cached: {
    key: string;
    parsed: JsonRecord;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  private inFlight: {
    key: string;
    promise: Promise<JsonRecord>;
  } | null = null;

  private generation = 0;

  public constructor(private readonly ttlMs = RAW_SNAPSHOT_CACHE_TTL_MS) {}

  private buildKey(snapshotPath: string): string {
    try {
      const st = statSync(snapshotPath);
      return `${snapshotPath}|${st.size}|${Math.trunc(st.mtimeMs)}`;
    } catch {
      return snapshotPath;
    }
  }

  private clearCached(): void {
    if (this.cached) {
      clearTimeout(this.cached.timer);
      this.cached = null;
    }
  }

  public clear(): void {
    this.generation += 1;
    this.clearCached();
    this.inFlight = null;
  }

  public hasCached(): boolean {
    return this.cached !== null;
  }

  public async getOrParse(snapshotPath: string): Promise<JsonRecord> {
    const key = this.buildKey(snapshotPath);
    if (this.cached && this.cached.key === key) {
      clearTimeout(this.cached.timer);
      this.cached.timer = setTimeout(() => this.clearCached(), this.ttlMs);
      this.cached.timer.unref?.();
      return this.cached.parsed;
    }

    if (this.inFlight && this.inFlight.key === key) {
      return this.inFlight.promise;
    }

    const gen = this.generation;
    const promise = parseSnapshotObject(snapshotPath)
      .then((parsed) => {
        if (gen === this.generation && this.inFlight?.promise === promise) {
          this.clearCached();
          const timer = setTimeout(() => this.clearCached(), this.ttlMs);
          timer.unref?.();
          this.cached = { key, parsed, timer };
        }
        return parsed;
      })
      .finally(() => {
        if (this.inFlight?.promise === promise) {
          this.inFlight = null;
        }
      });

    this.inFlight = { key, promise };
    return promise;
  }
}

export interface LoadIndexOptions {
  sourcePath: string;
  locale?: string;
  cacheDir?: string;
  bypassCache?: boolean;
}

/**
 * Shared pure index loading facade used by both `indexer.worker.ts` and the offline MCP server.
 * Handles source detection, live/snapshot fingerprinting, disk cache read/write, and
 * non-English snapshot warnings (never polluting the cached English payload).
 */
export async function loadIndex(options: LoadIndexOptions): Promise<SerializedIndexPayload> {
  const started = performance.now();
  const source = detectDataSource(options.sourcePath);
  const requestedLocale = options.locale?.trim() || 'en';

  if (source.kind === 'snapshot') {
    const fingerprint = computeSnapshotFingerprint(source.rootPath);
    const extraWarnings: string[] = [];
    const localeWarning = formatSnapshotLocaleWarning(requestedLocale);
    if (localeWarning) {
      extraWarnings.push(localeWarning);
    }
    const resolvedInput = resolve(options.sourcePath.trim());
    if (normalizePathKey(resolvedInput) !== normalizePathKey(source.rootPath)) {
      extraWarnings.push(
        `Resolved folder "${resolvedInput}" to snapshot "${basename(source.rootPath)}". Point sptIdLens.dataSource directly to "${source.rootPath}" to avoid ambiguity.`
      );
    }

    if (options.cacheDir && !options.bypassCache) {
      const cached = readCachedIndex(options.cacheDir, source.rootPath, 'en', fingerprint);
      if (cached) {
        const warnings =
          extraWarnings.length > 0
            ? [...cached.summary.warnings, ...extraWarnings]
            : [...cached.summary.warnings];
        return {
          ...cached,
          summary: {
            ...cached.summary,
            fromCache: true,
            elapsedMs: Math.round(performance.now() - started),
            loadedAtMs: Date.now(),
            warnings,
          },
        };
      }
    }

    const basePayload = await loadFromSnapshot(source, 'en');
    if (options.cacheDir) {
      try {
        writeCachedIndex(options.cacheDir, source.rootPath, 'en', fingerprint, basePayload);
      } catch {
        // Best-effort cache write: never fail indexing if storage is read-only.
      }
    }

    return extraWarnings.length > 0
      ? {
          ...basePayload,
          summary: {
            ...basePayload.summary,
            warnings: [...basePayload.summary.warnings, ...extraWarnings],
          },
        }
      : basePayload;
  }

  // Live SPT_Data source (reuse resolved paths already validated by detectDataSource)
  if (!source.resolvedDataRoot || !source.resolvedDatabasePath) {
    throw new Error(`Could not resolve SPT database/ directory under: ${source.rootPath}`);
  }
  const resolved = {
    dataRoot: source.resolvedDataRoot,
    databaseDir: source.resolvedDatabasePath,
  };

  const fingerprint = computeLiveSptFingerprint(resolved, requestedLocale);
  if (options.cacheDir && !options.bypassCache) {
    const cached = readCachedIndex(
      options.cacheDir,
      resolved.databaseDir,
      requestedLocale,
      fingerprint
    );
    if (cached) {
      return {
        ...cached,
        summary: {
          ...cached.summary,
          source,
          fromCache: true,
          elapsedMs: Math.round(performance.now() - started),
          loadedAtMs: Date.now(),
        },
      };
    }
  }

  const payload = loadFromSptData(source, resolved, requestedLocale);
  if (options.cacheDir) {
    try {
      writeCachedIndex(
        options.cacheDir,
        resolved.databaseDir,
        requestedLocale,
        fingerprint,
        payload
      );
    } catch {
      // Best-effort cache write
    }
  }

  return payload;
}

export interface ExtractRawEntityCachedOptions {
  sourcePath: string;
  id: string;
  kind: EntityKind;
  hint?: ExtractRawEntityHint;
  snapshotCache: SnapshotObjectCache;
}

/**
 * Shared raw-entity extraction facade that reuses `SnapshotObjectCache` in snapshot mode.
 */
export async function extractRawEntityCached(
  options: ExtractRawEntityCachedOptions
): Promise<RawEntityExtractionResult> {
  const source = detectDataSource(options.sourcePath);
  if (source.kind === 'snapshot') {
    const preParsedSnapshot = await options.snapshotCache.getOrParse(source.rootPath);
    return extractRawEntityFromSnapshot(
      source.rootPath,
      options.id,
      options.kind,
      options.hint,
      MAX_SNAPSHOT_INFLATED_BYTES,
      preParsedSnapshot
    );
  }
  if (!source.resolvedDataRoot || !source.resolvedDatabasePath) {
    return notFoundResult(
      'spt-data',
      `Could not resolve SPT database/ directory under: ${source.rootPath}`
    );
  }
  return extractRawEntityFromSptData(
    { dataRoot: source.resolvedDataRoot, databaseDir: source.resolvedDatabasePath },
    options.id,
    options.kind,
    options.hint
  );
}
