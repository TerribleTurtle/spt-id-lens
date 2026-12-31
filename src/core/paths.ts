import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  hasUncOrDeviceTarget,
  isRegularNonSymlinkFileInsideRoot,
  isSafeExternalDirectory,
  isUncOrDevicePath,
  normalizePathKey,
  readUtf8FileCapped,
} from './fsSecurity.js';
import type { DataSourceDescriptor } from './types.js';

const MAX_DOTENV_BYTES = 64 * 1024;
export const MAX_SNAPSHOT_COMPRESSED_BYTES = 64 * 1024 * 1024;

export interface ResolvedSptDataPaths {
  /** Directory containing `database/` and optional `configs/`. */
  dataRoot: string;
  /** Resolved `database/` directory. */
  databaseDir: string;
}

const CANDIDATE_SUBPATHS: readonly string[] = [
  '',
  'Server',
  'SPT_Data',
  join('SPT_Data', 'Server'),
  join('SPT', 'SPT_Data'),
  join('SPT', 'SPT_Runtime', 'SPT_Data'),
  join('SPT_Runtime', 'SPT_Data'),
  join('SPT_Runtime', 'SPT_Data', 'Server'),
  join('Aki_Data', 'Server'),
  'Aki_Data',
];

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export function resolveSptDataPaths(inputPath: string): ResolvedSptDataPaths | null {
  const trimmed = inputPath.trim();
  if (trimmed.length === 0 || hasUncOrDeviceTarget(trimmed)) {
    return null;
  }
  const fullRoot = resolve(trimmed);
  if (!isDirectory(fullRoot)) {
    return null;
  }

  for (const sub of CANDIDATE_SUBPATHS) {
    const candidateRoot = sub.length === 0 ? fullRoot : join(fullRoot, sub);
    const databaseDir = join(candidateRoot, 'database');
    if (!hasUncOrDeviceTarget(databaseDir) && isDirectory(databaseDir)) {
      return { dataRoot: candidateRoot, databaseDir };
    }
  }

  // Direct `database/` directory fallback
  if (basename(fullRoot).toLowerCase() === 'database') {
    const templatesDir = join(fullRoot, 'templates');
    const globalsFile = join(fullRoot, 'globals.json');
    if (
      (!hasUncOrDeviceTarget(templatesDir) && isDirectory(templatesDir)) ||
      (!hasUncOrDeviceTarget(globalsFile) && isFile(globalsFile))
    ) {
      const parent = dirname(fullRoot);
      return {
        dataRoot: parent !== fullRoot ? parent : fullRoot,
        databaseDir: fullRoot,
      };
    }
  }

  // One-level-deep subdirectory inside `database/` (e.g., `database/templates`, `database/locales`)
  const immediateParent = dirname(fullRoot);
  if (
    immediateParent !== fullRoot &&
    basename(immediateParent).toLowerCase() === 'database'
  ) {
    const templatesDir = join(immediateParent, 'templates');
    const globalsFile = join(immediateParent, 'globals.json');
    if (
      (!hasUncOrDeviceTarget(templatesDir) && isDirectory(templatesDir)) ||
      (!hasUncOrDeviceTarget(globalsFile) && isFile(globalsFile))
    ) {
      const dataRoot = dirname(immediateParent);
      return {
        dataRoot: dataRoot !== immediateParent ? dataRoot : immediateParent,
        databaseDir: immediateParent,
      };
    }
  }

  return null;
}

export function isGzipFile(filePath: string): boolean {
  if (!isFile(filePath)) {
    return false;
  }
  let fd: number | undefined;
  try {
    fd = openSync(filePath, 'r');
    const header = Buffer.alloc(2);
    const bytesRead = readSync(fd, header, 0, 2, 0);
    return bytesRead === 2 && header[0] === 0x1f && header[1] === 0x8b;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function findSingleSnapshotInDirectory(dirPath: string): string | null {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: string[] = [];
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith('.json.gz')) {
      continue;
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }
    const childPath = join(dirPath, entry.name);
    if (
      hasUncOrDeviceTarget(childPath) ||
      !isRegularNonSymlinkFileInsideRoot(childPath, dirPath)
    ) {
      continue;
    }
    candidates.push(childPath);
  }

  if (candidates.length === 0) {
    return null;
  }
  if (candidates.length > 1) {
    candidates.sort((a, b) => a.localeCompare(b));
    const sample = candidates.slice(0, 3).map((p) => basename(p)).join(', ');
    throw new Error(
      `Multiple .json.gz snapshot files found in "${dirPath}" (${candidates.length} found: ${sample}${candidates.length > 3 ? ', ...' : ''}). Select a specific .json.gz snapshot file directly.`
    );
  }

  const soleCandidate = candidates[0]!;
  let size: number;
  try {
    const st = lstatSync(soleCandidate);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    size = st.size;
  } catch {
    return null;
  }
  if (size > MAX_SNAPSHOT_COMPRESSED_BYTES) {
    throw new Error(
      `Snapshot file "${soleCandidate}" exceeds the ${Math.round(MAX_SNAPSHOT_COMPRESSED_BYTES / (1024 * 1024))} MB compressed size limit.`
    );
  }
  if (!isGzipFile(soleCandidate)) {
    throw new Error(
      `File is not a valid gzipped spt-data-diff snapshot (.json.gz expected, gzip magic 0x1F 0x8B missing): ${soleCandidate}`
    );
  }
  return soleCandidate;
}

export function detectDataSource(inputPath: string): DataSourceDescriptor {
  const trimmed = inputPath.trim();
  if (trimmed.length === 0) {
    throw new Error('No SPT data source path provided.');
  }
  if (hasUncOrDeviceTarget(trimmed)) {
    throw new Error(`UNC and Windows device paths are blocked for SPT data sources: ${trimmed}`);
  }
  const fullPath = resolve(trimmed);
  if (!existsSync(fullPath)) {
    throw new Error(`SPT data source does not exist: ${fullPath}`);
  }

  if (isFile(fullPath)) {
    if (!isGzipFile(fullPath)) {
      throw new Error(
        `File is not a valid gzipped spt-data-diff snapshot (.json.gz expected, gzip magic 0x1F 0x8B missing): ${fullPath}`
      );
    }
    return {
      kind: 'snapshot',
      rootPath: fullPath,
    };
  }

  if (isDirectory(fullPath)) {
    const resolved = resolveSptDataPaths(fullPath);
    if (resolved) {
      return {
        kind: 'spt-data',
        rootPath: fullPath,
        resolvedDataRoot: resolved.dataRoot,
        resolvedDatabasePath: resolved.databaseDir,
      };
    }
    const snapshotChild = findSingleSnapshotInDirectory(fullPath);
    if (snapshotChild) {
      return {
        kind: 'snapshot',
        rootPath: snapshotChild,
      };
    }
    throw new Error(
      `Could not locate an SPT database/ directory under: ${fullPath}. Select an SPT install root, SPT_Data folder, database folder, or .json.gz snapshot.`
    );
  }

  throw new Error(`Unsupported SPT data source path: ${fullPath}`);
}

const SAFE_LOCALE_CODE_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function isSafeLocaleCode(locale: string): boolean {
  return SAFE_LOCALE_CODE_RE.test(locale);
}

export function listAvailableLocales(databaseDir: string): string[] {
  const localesDir = join(databaseDir, 'locales', 'global');
  if (!isDirectory(localesDir)) {
    return [];
  }
  try {
    return readdirSync(localesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.json'))
      .map((entry) => entry.name.slice(0, -5))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

const SPT_LOCALE_DISPLAY_NAMES: ReadonlyMap<string, string> = new Map([
  // Official SPT / EFT database/locales/global/*.json codes (includes non-ISO codes)
  ['ch', 'Chinese'],
  ['cz', 'Czech'],
  ['en', 'English'],
  ['es', 'Spanish'],
  ['es-mx', 'Spanish (Mexico)'],
  ['fr', 'French'],
  ['ge', 'German'],
  ['hu', 'Hungarian'],
  ['in', 'Indonesian'],
  ['it', 'Italian'],
  ['jp', 'Japanese'],
  ['kr', 'Korean'],
  ['pl', 'Polish'],
  ['po', 'Portuguese'],
  ['ro', 'Romanian'],
  ['ru', 'Russian'],
  ['sk', 'Slovak'],
  ['th', 'Thai'],
  ['tu', 'Turkish'],
  ['vi', 'Vietnamese'],
  // Common ISO-639 aliases used in fixtures or community translation packs
  ['cs', 'Czech'],
  ['de', 'German'],
  ['id', 'Indonesian'],
  ['ja', 'Japanese'],
  ['ko', 'Korean'],
  ['pt', 'Portuguese'],
  ['pt-br', 'Portuguese (Brazil)'],
  ['tr', 'Turkish'],
  ['uk', 'Ukrainian'],
  ['zh', 'Chinese'],
  ['zh-cn', 'Chinese (Simplified)'],
  ['zh-tw', 'Chinese (Traditional)'],
]);

const BCP47_FALLBACK_RE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/;

/**
 * Resolves a friendly English language name for an SPT locale code (covering Tarkov's
 * non-ISO codes like `ge`, `ch`, `jp`, `kr`, `po`, `cz`, `tu`, `in`) with a safe
 * BCP-47 fallback and zero disk I/O. Returns `undefined` for unrecognized custom codes.
 */
export function formatLocaleDisplayName(code: string): string | undefined {
  const normalized = code.trim().toLowerCase();
  if (normalized.length === 0) {
    return undefined;
  }
  const known = SPT_LOCALE_DISPLAY_NAMES.get(normalized);
  if (known) {
    return known;
  }
  if (!BCP47_FALLBACK_RE.test(normalized)) {
    return undefined;
  }
  try {
    const names = new Intl.DisplayNames(['en'], { type: 'language' });
    const resolved = names.of(normalized);
    if (resolved && resolved.toLowerCase() !== normalized) {
      return resolved;
    }
  } catch {
    // unsupported tag
  }
  return undefined;
}

export function readDotEnvValue(dotEnvPath: string, key: string): string | null {
  const raw = readUtf8FileCapped(dotEnvPath, MAX_DOTENV_BYTES);
  if (raw === null) {
    return null;
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const k = line.slice(0, eq).trim();
    if (k !== key) {
      continue;
    }
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return value.length > 0 ? value : null;
  }
  return null;
}

export interface DiscoverOptions {
  workspaceFolders?: readonly string[];
  env?: NodeJS.ProcessEnv;
  /** Override drive roots for testing (e.g. ['C:\\', 'D:\\']). */
  driveRoots?: readonly string[];
  /** Override home directory for testing (e.g. UNC/device path rejection). */
  homeDir?: string;
  /** Skip fixed-drive probing (useful for isolated tests). */
  skipDriveProbe?: boolean;
  /** Allow reading workspace `.env` `SPT_DATA_DIR` (set false in untrusted workspaces). */
  allowWorkspaceDotEnv?: boolean;
}

function getWindowsDriveRoots(): string[] {
  if (process.platform !== 'win32') {
    return [];
  }
  const roots: string[] = [];
  for (let code = 67; code <= 90; code++) {
    const letter = String.fromCharCode(code);
    const root = `${letter}:\\`;
    if (isDirectory(root)) {
      roots.push(root);
    }
  }
  return roots;
}

export type SptInstallOrigin = 'env' | 'dotenv' | 'workspace-parent' | 'drive-probe';

export interface DiscoveredSptInstall {
  dataRoot: string;
  origin: SptInstallOrigin;
}

export interface StaleExplicitSptPath {
  rawValue: string;
  resolvedPath: string;
  origin: 'env' | 'dotenv';
}

export interface SptDiscoveryReport {
  installs: DiscoveredSptInstall[];
  explicitMatches: DiscoveredSptInstall[];
  staleExplicitPaths: StaleExplicitSptPath[];
}

const GENERIC_SPT_INTERIOR_SEGMENTS: ReadonlySet<string> = new Set([
  'database',
  'server',
  'spt_data',
  'aki_data',
  'spt_runtime',
]);

const GENERIC_CONTAINER_SEGMENTS: ReadonlySet<string> = new Set([
  'games',
]);

function stripTrailingSlashes(p: string): string {
  const trimmed = p.trim();
  if (trimmed.length <= 1) {
    return trimmed;
  }
  // Preserve Windows drive roots like "C:\" or "C:/"
  if (/^[A-Za-z]:[\\/]+$/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}${trimmed.charAt(2)}`;
  }
  return trimmed.replace(/[\\/]+$/, '');
}

/**
 * Formats a distinguishing human-readable label for a live SPT data source or snapshot
 * (e.g. `SPT_5.0.1` instead of bare `SPT_Data`, or `spt-5.0.1.json.gz` for snapshots).
 */
export function formatInstallLabel(sourcePath: string): string {
  const cleaned = stripTrailingSlashes(sourcePath);
  if (cleaned.length === 0) {
    return '';
  }
  const normalized = cleaned.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  const leaf = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  if (leaf.toLowerCase().endsWith('.gz')) {
    return leaf;
  }

  const parts = normalized.split('/').filter((seg) => seg.length > 0);
  // Keep drive prefix like "C:" out of candidate labels
  const minIndex = parts.length > 0 && /^[A-Za-z]:$/.test(parts[0]!) ? 1 : 0;
  let idx = parts.length - 1;

  while (idx > minIndex) {
    const seg = parts[idx]!.toLowerCase();
    if (GENERIC_SPT_INTERIOR_SEGMENTS.has(seg)) {
      idx--;
      continue;
    }
    // Step above an interior `SPT/` folder (e.g. `C:\Games\SPT_4.0\SPT\SPT_Data` -> `SPT_4.0`),
    // but keep `SPT` when its parent is root or a generic container like `Games` (`D:\Games\SPT\SPT_Data`).
    if (seg === 'spt') {
      const parentIdx = idx - 1;
      const parentSeg = parts[parentIdx]!.toLowerCase();
      if (parentIdx >= minIndex && !GENERIC_CONTAINER_SEGMENTS.has(parentSeg)) {
        idx--;
        continue;
      }
    }
    break;
  }

  return parts[idx] ?? leaf ?? cleaned;
}

export function discoverSptInstallsDetailed(options: DiscoverOptions = {}): SptDiscoveryReport {
  const seenDb = new Set<string>();
  const seenExplicitDb = new Set<string>();
  const installs: DiscoveredSptInstall[] = [];
  const explicitMatches: DiscoveredSptInstall[] = [];
  const staleExplicitPaths: StaleExplicitSptPath[] = [];

  const tryAdd = (
    candidatePath: string | null | undefined,
    origin: SptInstallOrigin,
    baseDir?: string
  ): void => {
    const rawTrimmed = candidatePath?.trim();
    if (!rawTrimmed) {
      return;
    }
    if (isUncOrDevicePath(rawTrimmed)) {
      if (origin === 'env' || origin === 'dotenv') {
        staleExplicitPaths.push({
          rawValue: rawTrimmed,
          resolvedPath: rawTrimmed,
          origin,
        });
      }
      return;
    }
    const resolvedInput = baseDir ? resolve(baseDir, rawTrimmed) : resolve(rawTrimmed);
    const resolved = resolveSptDataPaths(resolvedInput);
    if (!resolved) {
      if (origin === 'env' || origin === 'dotenv') {
        staleExplicitPaths.push({
          rawValue: rawTrimmed,
          resolvedPath: resolvedInput,
          origin,
        });
      }
      return;
    }
    const dbKey = normalizePathKey(resolved.databaseDir);
    const entry: DiscoveredSptInstall = { dataRoot: resolved.dataRoot, origin };
    if ((origin === 'env' || origin === 'dotenv') && !seenExplicitDb.has(dbKey)) {
      seenExplicitDb.add(dbKey);
      explicitMatches.push(entry);
    }
    if (seenDb.has(dbKey)) {
      return;
    }
    seenDb.add(dbKey);
    installs.push(entry);
  };

  const env = options.env ?? process.env;
  // 1. SPT_DATA_DIR environment variable
  tryAdd(env['SPT_DATA_DIR'], 'env');

  // 2. Workspace .env files (disabled in untrusted workspaces)
  const folders = options.workspaceFolders ?? [];
  if (options.allowWorkspaceDotEnv !== false) {
    for (const folder of folders) {
      const envVal = readDotEnvValue(join(folder, '.env'), 'SPT_DATA_DIR');
      if (envVal) {
        tryAdd(envVal, 'dotenv', folder);
      }
    }
  }

  // 3. Parent walk from workspace folders (up to 6 levels; skipped in untrusted workspaces)
  if (options.allowWorkspaceDotEnv !== false) {
    for (const folder of folders) {
      let current = resolve(folder);
      for (let depth = 0; depth < 6; depth++) {
        tryAdd(current, 'workspace-parent');
        const parent = dirname(current);
        if (parent === current) {
          break;
        }
        current = parent;
      }
    }
  }

  // 4. Shallow fixed-drive and common user-folder probe (depth 1, `spt*` dirs only)
  if (!options.skipDriveProbe) {
    const driveRoots = options.driveRoots ?? getWindowsDriveRoots();
    const probeParents: string[] = [];
    for (const root of driveRoots) {
      probeParents.push(root, join(root, 'Games'));
    }
    if (options.homeDir !== undefined || !options.driveRoots) {
      const home = (options.homeDir ?? homedir()).trim();
      if (home && !isUncOrDevicePath(home)) {
        probeParents.push(home, join(home, 'Games'), join(home, 'Desktop'));
      }
    }
    const seenParents = new Set<string>();
    for (const parent of probeParents) {
      if (hasUncOrDeviceTarget(parent)) {
        continue;
      }
      const parentKey = normalizePathKey(parent);
      if (seenParents.has(parentKey)) {
        continue;
      }
      seenParents.add(parentKey);
      let entries: import('node:fs').Dirent[];
      try {
        entries = readdirSync(parent, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        if (!entry.name.toLowerCase().startsWith('spt')) {
          continue;
        }
        tryAdd(join(parent, entry.name), 'drive-probe');
      }
    }
  }

  return { installs, explicitMatches, staleExplicitPaths };
}

export function discoverSptInstalls(options: DiscoverOptions = {}): string[] {
  return discoverSptInstallsDetailed(options).installs.map((item) => item.dataRoot);
}

export type AutoDetectInstallResolution =
  | {
      readonly kind: 'selected';
      readonly install: DiscoveredSptInstall;
      readonly reason: 'explicit' | 'workspace-parent' | 'single';
    }
  | {
      readonly kind: 'ambiguous';
      readonly installs: readonly DiscoveredSptInstall[];
    }
  | { readonly kind: 'none' };

/**
 * Resolves the highest-precedence local SPT install for automatic onboarding:
 * 1. Explicit `SPT_DATA_DIR` / trusted workspace `.env`
 * 2. A unique `workspace-parent` install enclosing the open trusted workspace
 * 3. A single auto-detected local install
 * 4. Otherwise `ambiguous` (2+ installs) or `none`.
 */
export function selectAutoDetectedInstall(
  report: SptDiscoveryReport
): AutoDetectInstallResolution {
  if (report.explicitMatches.length >= 1 && report.explicitMatches[0]) {
    return {
      kind: 'selected',
      install: report.explicitMatches[0],
      reason: 'explicit',
    };
  }
  const workspaceParents = report.installs.filter(
    (entry) => entry.origin === 'workspace-parent'
  );
  if (workspaceParents.length === 1 && workspaceParents[0]) {
    return {
      kind: 'selected',
      install: workspaceParents[0],
      reason: 'workspace-parent',
    };
  }
  if (report.installs.length === 1 && report.installs[0]) {
    return {
      kind: 'selected',
      install: report.installs[0],
      reason: 'single',
    };
  }
  if (report.installs.length >= 2) {
    return {
      kind: 'ambiguous',
      installs: report.installs,
    };
  }
  return { kind: 'none' };
}

/**
 * Resolves the installed `user/mods` directory for a live SPT 3.x / 4.x / 5.x data source.
 * Returns `null` for `.json.gz` snapshots, UNC/device paths, symlinks, or when no `user/mods` exists.
 */
export function resolveInstalledModsDir(sourcePath: string): string | null {
  const trimmed = sourcePath.trim();
  if (trimmed.length === 0 || hasUncOrDeviceTarget(trimmed)) {
    return null;
  }
  const fullPath = resolve(trimmed);
  if (isFile(fullPath)) {
    // Snapshots and UNC/device paths have no local user/mods directory
    return null;
  }

  const candidates: string[] = [];
  const seenKeys = new Set<string>();
  const pushUnique = (dir: string): void => {
    const norm = resolve(dir);
    const key = normalizePathKey(norm);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      candidates.push(norm);
    }
  };

  const resolvedData = resolveSptDataPaths(fullPath);
  if (resolvedData) {
    const dataRoot = resolvedData.dataRoot;
    const parent1 = dirname(dataRoot);
    const parent2 = dirname(parent1);
    // 5.x (SPT_Runtime/SPT_Data -> SPT_Runtime/user/mods) & 4.x (SPT/SPT_Data -> SPT/user/mods)
    pushUnique(join(parent1, 'user', 'mods'));
    // 3.x (Aki_Data/Server or SPT_Data/Server -> <root>/user/mods)
    pushUnique(join(parent2, 'user', 'mods'));
  }

  // Direct install root fallbacks (SPT 5.x, 4.x, 3.x)
  pushUnique(join(fullPath, 'SPT_Runtime', 'user', 'mods'));
  pushUnique(join(fullPath, 'SPT', 'user', 'mods'));
  pushUnique(join(fullPath, 'user', 'mods'));

  for (const cand of candidates) {
    if (isSafeExternalDirectory(cand)) {
      return cand;
    }
  }
  return null;
}
