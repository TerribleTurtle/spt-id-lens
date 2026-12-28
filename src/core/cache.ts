import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { getArray, getNumber, getRecord, getString, isRecord } from './json.js';
import { isSafeLocaleCode } from './sptLoader.js';
import type { ResolvedSptDataPaths } from './paths.js';
import type { SerializedIndexPayload } from './types.js';

export const CACHE_FORMAT_VERSION = 3;
export const MAX_CACHE_INFLATED_BYTES = 64 * 1024 * 1024; // 64 MB (typical SPT 5.0 index is ~7 MB)

export interface FileStamp {
  rel: string;
  size: number;
  mtimeMs: number;
}

export interface SourceFingerprint {
  formatVersion: number;
  kind: 'spt-data' | 'snapshot';
  locale: string;
  files: FileStamp[];
}

interface CacheEnvelope {
  fingerprint: SourceFingerprint;
  payload: SerializedIndexPayload;
}

function tryStamp(absPath: string, rel: string, out: FileStamp[]): void {
  try {
    const st = statSync(absPath);
    if (st.isFile()) {
      out.push({ rel, size: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
    }
  } catch {
    // optional file missing
  }
}

export function computeSnapshotFingerprint(snapshotPath: string): SourceFingerprint {
  const files: FileStamp[] = [];
  tryStamp(snapshotPath, 'snapshot.json.gz', files);
  return {
    formatVersion: CACHE_FORMAT_VERSION,
    kind: 'snapshot',
    locale: 'en',
    files,
  };
}

export function computeLiveSptFingerprint(
  resolved: ResolvedSptDataPaths,
  locale: string
): SourceFingerprint {
  const db = resolved.databaseDir;
  const files: FileStamp[] = [];

  const staticDbRelPaths = [
    join('templates', 'items.json'),
    join('templates', 'handbook.json'),
    join('templates', 'prices.json'),
    join('templates', 'customization.json'),
    join('templates', 'quests.json'),
    join('templates', 'mainQuests.json'),
    join('templates', 'mainQuestNotes.json'),
    join('templates', 'achievements.json'),
    join('hideout', 'areas.json'),
    join('hideout', 'production.json'),
    join('hideout', 'scavcase.json'),
    join('hideout', 'customisation.json'),
    'globals.json',
    ...(isSafeLocaleCode(locale) ? [join('locales', 'global', `${locale}.json`)] : []),
    join('locales', 'global', 'en.json'),
  ];

  const seenRel = new Set<string>();
  for (const rel of staticDbRelPaths) {
    if (seenRel.has(rel)) {
      continue;
    }
    seenRel.add(rel);
    tryStamp(join(db, rel), rel, files);
  }

  const tradersDir = join(db, 'traders');
  if (existsSync(tradersDir)) {
    try {
      for (const entry of readdirSync(tradersDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        tryStamp(
          join(tradersDir, entry.name, 'base.json'),
          join('traders', entry.name, 'base.json'),
          files
        );
        tryStamp(
          join(tradersDir, entry.name, 'suits.json'),
          join('traders', entry.name, 'suits.json'),
          files
        );
      }
    } catch {
      // ignore unreadable subdir
    }
  }

  const locationsDir = join(db, 'locations');
  if (existsSync(locationsDir)) {
    try {
      for (const entry of readdirSync(locationsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) {
          continue;
        }
        tryStamp(
          join(locationsDir, entry.name, 'base.json'),
          join('locations', entry.name, 'base.json'),
          files
        );
      }
    } catch {
      // ignore unreadable subdir
    }
  }

  const configsDir = join(resolved.dataRoot, 'configs');
  if (existsSync(configsDir)) {
    try {
      for (const entry of readdirSync(configsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) {
          continue;
        }
        tryStamp(join(configsDir, entry.name), join('configs', entry.name), files);
      }
    } catch {
      // ignore unreadable subdir
    }
  }

  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return {
    formatVersion: CACHE_FORMAT_VERSION,
    kind: 'spt-data',
    locale,
    files,
  };
}

export function fingerprintsMatch(a: SourceFingerprint, b: SourceFingerprint): boolean {
  if (
    a.formatVersion !== b.formatVersion ||
    a.kind !== b.kind ||
    a.locale !== b.locale ||
    a.files.length !== b.files.length
  ) {
    return false;
  }
  for (let i = 0; i < a.files.length; i++) {
    const fa = a.files[i];
    const fb = b.files[i];
    if (!fa || !fb || fa.rel !== fb.rel || fa.size !== fb.size || fa.mtimeMs !== fb.mtimeMs) {
      return false;
    }
  }
  return true;
}

export function getCacheFilePath(cacheDir: string, sourcePath: string, locale: string): string {
  const normalizedPath = process.platform === 'win32' ? sourcePath.toLowerCase() : sourcePath;
  const hash = createHash('sha256')
    .update(`${CACHE_FORMAT_VERSION}\0${normalizedPath}\0${locale}`)
    .digest('hex')
    .slice(0, 24);
  return join(cacheDir, `spt-index-v${CACHE_FORMAT_VERSION}-${hash}.json.gz`);
}

function parseFingerprint(raw: unknown): SourceFingerprint | null {
  if (!isRecord(raw)) {
    return null;
  }
  const formatVersion = getNumber(raw, 'formatVersion');
  const kind = getString(raw, 'kind');
  const locale = getString(raw, 'locale');
  const filesRaw = getArray(raw, 'files');
  if (
    formatVersion === undefined ||
    (kind !== 'spt-data' && kind !== 'snapshot') ||
    locale === undefined ||
    filesRaw === undefined
  ) {
    return null;
  }
  const files: FileStamp[] = [];
  for (const item of filesRaw) {
    if (!isRecord(item)) {
      return null;
    }
    const rel = getString(item, 'rel');
    const size = getNumber(item, 'size');
    const mtimeMs = getNumber(item, 'mtimeMs');
    if (rel === undefined || size === undefined || mtimeMs === undefined) {
      return null;
    }
    files.push({ rel, size, mtimeMs });
  }
  return { formatVersion, kind, locale, files };
}

function isSerializedPayload(raw: unknown): raw is SerializedIndexPayload {
  if (!isRecord(raw)) {
    return false;
  }
  const summary = getRecord(raw, 'summary');
  const entities = getArray(raw, 'entities');
  const catalogIds = getArray(raw, 'catalogIds');
  if (!summary || !entities || !catalogIds) {
    return false;
  }
  return isRecord(summary['source']) && typeof summary['locale'] === 'string';
}

export function readCachedIndex(
  cacheDir: string,
  sourcePath: string,
  locale: string,
  expectedFingerprint: SourceFingerprint,
  maxInflatedBytes = MAX_CACHE_INFLATED_BYTES
): SerializedIndexPayload | null {
  const filePath = getCacheFilePath(cacheDir, sourcePath, locale);
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const compressed = readFileSync(filePath);
    const json = gunzipSync(compressed, { maxOutputLength: maxInflatedBytes }).toString('utf8');
    const parsed: unknown = JSON.parse(json);
    if (!isRecord(parsed)) {
      return null;
    }
    const fp = parseFingerprint(parsed['fingerprint']);
    const payload = parsed['payload'];
    if (!fp || !isSerializedPayload(payload)) {
      return null;
    }
    if (!fingerprintsMatch(fp, expectedFingerprint)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function writeCachedIndex(
  cacheDir: string,
  sourcePath: string,
  locale: string,
  fingerprint: SourceFingerprint,
  payload: SerializedIndexPayload
): void {
  mkdirSync(cacheDir, { recursive: true });
  const targetPath = getCacheFilePath(cacheDir, sourcePath, locale);
  const nonce = randomBytes(6).toString('hex');
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${nonce}.tmp`;
  const envelope: CacheEnvelope = { fingerprint, payload };
  const compressed = gzipSync(Buffer.from(JSON.stringify(envelope), 'utf8'), { level: 6 });
  try {
    writeFileSync(tmpPath, compressed);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) {
        unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}
