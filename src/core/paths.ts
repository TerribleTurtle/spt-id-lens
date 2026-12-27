import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isSafeExternalDirectory, isUncOrDevicePath, readUtf8FileCapped } from './scanner.js';
import type { DataSourceDescriptor } from './types.js';

const MAX_DOTENV_BYTES = 64 * 1024;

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
  if (trimmed.length === 0 || isUncOrDevicePath(trimmed)) {
    return null;
  }
  const fullRoot = resolve(trimmed);
  if (isUncOrDevicePath(fullRoot) || !isDirectory(fullRoot)) {
    return null;
  }

  for (const sub of CANDIDATE_SUBPATHS) {
    const candidateRoot = sub.length === 0 ? fullRoot : join(fullRoot, sub);
    const databaseDir = join(candidateRoot, 'database');
    if (isDirectory(databaseDir)) {
      return { dataRoot: candidateRoot, databaseDir };
    }
  }

  // Direct `database/` directory fallback
  if (basename(fullRoot).toLowerCase() === 'database') {
    if (isDirectory(join(fullRoot, 'templates')) || isFile(join(fullRoot, 'globals.json'))) {
      const parent = dirname(fullRoot);
      return {
        dataRoot: parent !== fullRoot ? parent : fullRoot,
        databaseDir: fullRoot,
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

export function detectDataSource(inputPath: string): DataSourceDescriptor {
  const trimmed = inputPath.trim();
  if (trimmed.length === 0) {
    throw new Error('No SPT data source path provided.');
  }
  if (isUncOrDevicePath(trimmed)) {
    throw new Error(`UNC and Windows device paths are blocked for SPT data sources: ${trimmed}`);
  }
  const fullPath = resolve(trimmed);
  if (isUncOrDevicePath(fullPath)) {
    throw new Error(`UNC and Windows device paths are blocked for SPT data sources: ${trimmed}`);
  }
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
    if (!resolved) {
      throw new Error(
        `Could not locate an SPT database/ directory under: ${fullPath}. Select an SPT install root, SPT_Data folder, database folder, or .json.gz snapshot.`
      );
    }
    return {
      kind: 'spt-data',
      rootPath: fullPath,
      resolvedDataRoot: resolved.dataRoot,
      resolvedDatabasePath: resolved.databaseDir,
    };
  }

  throw new Error(`Unsupported SPT data source path: ${fullPath}`);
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

export function discoverSptInstalls(options: DiscoverOptions = {}): string[] {
  const seenDb = new Set<string>();
  const discovered: string[] = [];

  const tryAdd = (candidatePath: string | null | undefined, baseDir?: string): void => {
    if (!candidatePath) {
      return;
    }
    const resolvedInput = baseDir ? resolve(baseDir, candidatePath) : resolve(candidatePath);
    const resolved = resolveSptDataPaths(resolvedInput);
    if (!resolved) {
      return;
    }
    const dbKey =
      process.platform === 'win32'
        ? resolved.databaseDir.toLowerCase()
        : resolved.databaseDir;
    if (seenDb.has(dbKey)) {
      return;
    }
    seenDb.add(dbKey);
    discovered.push(resolved.dataRoot);
  };

  const env = options.env ?? process.env;
  // 1. SPT_DATA_DIR environment variable
  tryAdd(env['SPT_DATA_DIR']);

  // 2. Workspace .env files (disabled in untrusted workspaces)
  const folders = options.workspaceFolders ?? [];
  if (options.allowWorkspaceDotEnv !== false) {
    for (const folder of folders) {
      const envVal = readDotEnvValue(join(folder, '.env'), 'SPT_DATA_DIR');
      if (envVal && !isUncOrDevicePath(envVal)) {
        tryAdd(envVal, folder);
      }
    }
  }

  // 3. Parent walk from workspace folders (up to 6 levels; skipped in untrusted workspaces)
  if (options.allowWorkspaceDotEnv !== false) {
    for (const folder of folders) {
      let current = resolve(folder);
      for (let depth = 0; depth < 6; depth++) {
        tryAdd(current);
        const parent = dirname(current);
        if (parent === current) {
          break;
        }
        current = parent;
      }
    }
  }

  // 4. Shallow fixed-drive probe: <Drive>:\SPT* and <Drive>:\Games\SPT* (depth 1)
  if (!options.skipDriveProbe) {
    const driveRoots = options.driveRoots ?? getWindowsDriveRoots();
    for (const root of driveRoots) {
      const probeParents = [root, join(root, 'Games')];
      for (const parent of probeParents) {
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
          tryAdd(join(parent, entry.name));
        }
      }
    }
  }

  return discovered;
}

/**
 * Resolves the installed `user/mods` directory for a live SPT 3.x / 4.x / 5.x data source.
 * Returns `null` for `.json.gz` snapshots, UNC/device paths, symlinks, or when no `user/mods` exists.
 */
export function resolveInstalledModsDir(sourcePath: string): string | null {
  const trimmed = sourcePath.trim();
  if (trimmed.length === 0 || isUncOrDevicePath(trimmed)) {
    return null;
  }
  const fullPath = resolve(trimmed);
  if (isUncOrDevicePath(fullPath) || isFile(fullPath)) {
    // Snapshots and UNC/device paths have no local user/mods directory
    return null;
  }

  const candidates: string[] = [];
  const pushUnique = (dir: string): void => {
    const norm = resolve(dir);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (
      !candidates.some(
        (existing) => (process.platform === 'win32' ? existing.toLowerCase() : existing) === key
      )
    ) {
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
