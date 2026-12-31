import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';

const SHARED_SKIP_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  'node_modules',
  'bin',
  'obj',
  'dist',
  'build',
  'out',
  'artifacts',
  '.git',
  '.vs',
  '.vscode',
  'spt_data',
  'aki_data',
  'spt_runtime',
  'escapefromtarkov_data',
]);

const SKIPPED_NESTED_RUNTIME_DIRS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['bepinex', new Set(['core', 'cache', 'patchers'])],
  ['user', new Set(['logs', 'profiles', 'cache'])],
]);

export function normalizePathKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

function normalizeComparePath(p: string): string {
  return normalizePathKey(resolve(p));
}

export function isSkippedRelativeDir(
  dirName: string,
  parentDirName?: string,
  extraSkipDirs?: ReadonlySet<string>
): boolean {
  const lower = dirName.toLowerCase();
  if (SHARED_SKIP_DIR_SEGMENTS.has(lower) || (extraSkipDirs?.has(lower) ?? false)) {
    return true;
  }
  if (parentDirName) {
    const nested = SKIPPED_NESTED_RUNTIME_DIRS.get(parentDirName.toLowerCase());
    if (nested?.has(lower)) {
      return true;
    }
  }
  return false;
}

const UNC_OR_DEVICE_PATH_RE = /^(?:[\\/]{2}|[\\/]\?\?[\\/])/;
const MAX_SYMLINK_HOPS = 16;

/**
 * Returns true for Windows UNC network paths (`\\server\share`, `//server/share`, `\/server\share`,
 * `\\?\UNC\...`, `\??\UNC\...`) and Windows device paths (`\\.\...`, `\\?\...`). Call strictly
 * BEFORE any `fs.*` call to prevent outbound SMB/NTLM handshakes.
 */
export function isUncOrDevicePath(filePath: string): boolean {
  const trimmed = filePath.trim();
  return UNC_OR_DEVICE_PATH_RE.test(trimmed);
}

/**
 * Returns true if `filePath` is a UNC/device path OR traverses/resolves through any symlink or
 * reparse point targeting a UNC/device path. Inspects path prefixes top-down via `lstatSync` +
 * `readlinkSync` before calling `realpathSync`, failing closed on unreadable links or >16 hops.
 */
export function hasUncOrDeviceTarget(filePath: string): boolean {
  if (isUncOrDevicePath(filePath)) {
    return true;
  }
  let current = resolve(filePath);
  if (isUncOrDevicePath(current)) {
    return true;
  }

  let resolvedWithoutLink = false;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop++) {
    const parsed = parse(current);
    const root = parsed.root;
    const rest = current.slice(root.length);
    const segments = rest.split(/[\\/]+/).filter((s) => s.length > 0);

    let prefix = root;
    let followedLink = false;
    for (let i = 0; i < segments.length; i++) {
      prefix = join(prefix, segments[i]!);
      let st: import('node:fs').Stats;
      try {
        st = lstatSync(prefix);
      } catch {
        return false;
      }
      if (st.isSymbolicLink()) {
        let linkTarget: string;
        try {
          linkTarget = readlinkSync(prefix);
        } catch {
          // Confirmed symlink/reparse point whose target cannot be read: fail closed
          return true;
        }
        if (isUncOrDevicePath(linkTarget)) {
          return true;
        }
        const resolvedTarget = resolve(dirname(prefix), linkTarget);
        if (isUncOrDevicePath(resolvedTarget)) {
          return true;
        }
        const remaining = segments.slice(i + 1);
        current = remaining.length > 0 ? join(resolvedTarget, ...remaining) : resolvedTarget;
        followedLink = true;
        break;
      }
    }

    if (!followedLink) {
      resolvedWithoutLink = true;
      break;
    }
  }

  if (!resolvedWithoutLink) {
    // Exceeded MAX_SYMLINK_HOPS without resolving all symlinks: fail closed before realpathSync
    return true;
  }

  try {
    const real = realpathSync(current);
    return isUncOrDevicePath(real);
  } catch {
    return false;
  }
}

function isRealPathInside(targetPath: string, realRoot: string): boolean {
  try {
    const realTarget = realpathSync(targetPath);
    if (isUncOrDevicePath(realTarget)) {
      return false;
    }
    const rel = relative(realRoot, realTarget);
    if (rel === '') {
      return true;
    }
    return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

/**
 * Verifies that `targetPath` resolves inside `rootDir` (after resolving symlinks on existing paths).
 */
export function isPathContainedInRoot(targetPath: string, rootDir: string): boolean {
  if (hasUncOrDeviceTarget(targetPath) || hasUncOrDeviceTarget(rootDir)) {
    return false;
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  try {
    const realRoot = realpathSync(resolvedRoot);
    if (isUncOrDevicePath(realRoot)) {
      return false;
    }
    return isRealPathInside(resolvedTarget, realRoot);
  } catch {
    return false;
  }
}

/**
 * Returns true iff `filePath` is a non-UNC regular non-symlink file whose realpath matches
 * its resolved path (blocking intermediate parent symlinks / Windows junctions).
 */
export function isSafeExternalFile(filePath: string): boolean {
  if (hasUncOrDeviceTarget(filePath)) {
    return false;
  }
  const resolved = resolve(filePath);
  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) {
      return false;
    }
    return normalizeComparePath(realpathSync(resolved)) === normalizeComparePath(resolved);
  } catch {
    return false;
  }
}

/**
 * Returns true iff `dirPath` is a non-UNC real non-symlink directory whose realpath matches
 * its resolved path (blocking intermediate parent symlinks / Windows junctions).
 */
export function isSafeExternalDirectory(dirPath: string): boolean {
  if (hasUncOrDeviceTarget(dirPath)) {
    return false;
  }
  const resolved = resolve(dirPath);
  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return false;
    }
    return normalizeComparePath(realpathSync(resolved)) === normalizeComparePath(resolved);
  } catch {
    return false;
  }
}

/**
 * Returns true iff `filePath` exists as a regular non-symlink file whose real path stays inside `rootDir`.
 */
export function isRegularNonSymlinkFileInsideRoot(filePath: string, rootDir: string): boolean {
  if (hasUncOrDeviceTarget(filePath) || hasUncOrDeviceTarget(rootDir)) {
    return false;
  }
  const resolvedFile = resolve(filePath);
  try {
    const st = lstatSync(resolvedFile);
    if (st.isSymbolicLink() || !st.isFile()) {
      return false;
    }
    return isPathContainedInRoot(resolvedFile, rootDir);
  } catch {
    return false;
  }
}

/**
 * Reads a regular non-symlink UTF-8 file only if its size is within `maxBytes`.
 * Returns `null` when the file is UNC/device, missing, a symlink/directory, unreadable, or exceeds `maxBytes`.
 */
export function readUtf8FileCapped(filePath: string, maxBytes: number): string | null {
  if (hasUncOrDeviceTarget(filePath)) {
    return null;
  }
  const resolved = resolve(filePath);
  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
      return null;
    }
    return readFileSync(resolved, 'utf8');
  } catch {
    return null;
  }
}

function hasHiddenOrSkippedRelativeSegment(dir: string, root: string): boolean {
  const rel = relative(root, dir);
  if (rel === '') {
    return false;
  }
  const parts = rel.split(/[/\\]/).filter((p) => p.length > 0);
  let parentName = basename(root);
  for (const part of parts) {
    if (part.startsWith('.') || isSkippedRelativeDir(part, parentName)) {
      return true;
    }
    parentName = part;
  }
  return false;
}

function getRelativeDepthWithinRoot(dir: string, root: string): number | null {
  const rel = relative(root, dir);
  if (rel === '') {
    return 0;
  }
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return null;
  }
  return rel.split(/[/\\]/).length;
}

/**
 * Resolves the target workspace config file for Quick Fixes (e.g. `.sptids*` or `mod.watch.jsonc`):
 * 1. Nearest existing/loaded ancestor config (within discovery depth <= `maxDepth`, skipping hidden/excluded dirs) of `documentPath`.
 * 2. Existing/loaded workspace-root config.
 * 3. Sole loaded config inside `workspaceFolder` (e.g. `Server/mod.watch.jsonc`).
 * 4. Default `<workspaceFolder>/<defaultFilename>`.
 */
export function resolveNearestWorkspaceConfigFile(options: {
  workspaceFolder: string;
  filenames: readonly string[];
  defaultFilename: string;
  documentPath?: string;
  loadedFiles?: readonly string[];
  maxDepth?: number;
}): string {
  const maxDepth = options.maxDepth ?? 2;
  const loadedFiles = options.loadedFiles ?? [];
  const wsRoot = resolve(options.workspaceFolder);
  const wsRootKey = normalizeComparePath(wsRoot);
  const loadedByKey = new Map<string, string>();
  for (const file of loadedFiles) {
    if (isRegularNonSymlinkFileInsideRoot(file, wsRoot)) {
      loadedByKey.set(normalizeComparePath(file), file);
    }
  }

  const findInDir = (dir: string): string | null => {
    if (hasHiddenOrSkippedRelativeSegment(dir, wsRoot)) {
      return null;
    }
    for (const filename of options.filenames) {
      const candidate = join(dir, filename);
      const loaded = loadedByKey.get(normalizeComparePath(candidate));
      if (loaded) {
        return loaded;
      }
      if (isRegularNonSymlinkFileInsideRoot(candidate, wsRoot)) {
        return candidate;
      }
    }
    return null;
  };

  if (options.documentPath) {
    let dir = dirname(resolve(options.documentPath));
    if (getRelativeDepthWithinRoot(dir, wsRoot) !== null) {
      while (true) {
        const depth = getRelativeDepthWithinRoot(dir, wsRoot);
        if (depth === null) {
          break;
        }
        if (depth <= maxDepth) {
          const hit = findInDir(dir);
          if (hit) {
            return hit;
          }
        }
        if (normalizeComparePath(dir) === wsRootKey) {
          break;
        }
        const parent = dirname(dir);
        if (parent === dir) {
          break;
        }
        dir = parent;
      }
    }
  }

  const rootHit = findInDir(wsRoot);
  if (rootHit) {
    return rootHit;
  }

  const inFolderLoaded = loadedFiles.filter((file) => {
    const dir = dirname(resolve(file));
    const depth = getRelativeDepthWithinRoot(dir, wsRoot);
    return (
      depth !== null &&
      depth <= maxDepth &&
      !hasHiddenOrSkippedRelativeSegment(dir, wsRoot) &&
      isRegularNonSymlinkFileInsideRoot(file, wsRoot)
    );
  });
  if (inFolderLoaded.length === 1 && inFolderLoaded[0]) {
    return inFolderLoaded[0];
  }

  return join(options.workspaceFolder, options.defaultFilename);
}

export interface WalkedFileEntry {
  filePath: string;
  depth: number;
}

export interface WalkWorkspaceFilesOptions {
  maxDepth?: number;
  maxFiles?: number;
  /** Invoked once when traversal hits `maxFiles` and stops with additional matching files remaining. */
  onMaxFilesReached?: (maxFiles: number) => void;
  extraSkipDirs?: ReadonlySet<string>;
  skipDir?: (dirName: string, fullPath: string, depth: number) => boolean;
  matchFile: (fileName: string, fullPath: string, depth: number) => boolean;
  /** Verify every descended dir and yielded file resolves inside realpath(rootDir) (default: true). */
  enforceContainment?: boolean;
  /** Sort directory entries deterministically (A-to-Z pre-order). */
  deterministicOrder?: boolean;
}

/**
 * Symlink-safe, bounded workspace directory walker shared by `.sptids*`, `mod.watch.jsonc`,
 * workspace signal detection, diagnostic scanning, and mod indexing.
 */
export function walkWorkspaceFiles(
  rootDir: string,
  options: WalkWorkspaceFilesOptions
): WalkedFileEntry[] {
  if (hasUncOrDeviceTarget(rootDir)) {
    return [];
  }
  const resolvedRoot = resolve(rootDir);

  const maxDepth = options.maxDepth ?? 32;
  const maxFiles =
    options.maxFiles !== undefined && options.maxFiles > 0
      ? Math.trunc(options.maxFiles)
      : Number.POSITIVE_INFINITY;
  const enforceContainment = options.enforceContainment ?? true;
  const detectTruncation =
    options.onMaxFilesReached !== undefined && Number.isFinite(maxFiles);

  const startDir = resolvedRoot;
  let realRoot: string | undefined;
  if (enforceContainment) {
    try {
      realRoot = realpathSync(resolvedRoot);
    } catch {
      return [];
    }
    if (isUncOrDevicePath(realRoot)) {
      return [];
    }
  }

  const results: WalkedFileEntry[] = [];
  let hitMaxFiles = false;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: startDir, depth: 0 }];

  while (stack.length > 0 && !hitMaxFiles && (detectTruncation || results.length < maxFiles)) {
    const current = stack.pop();
    if (!current) {
      break;
    }
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    if (options.deterministicOrder) {
      entries.sort((a, b) => a.name.localeCompare(b.name));
    }
    const subdirs: Array<{ dir: string; depth: number }> = [];
    const currentBase = basename(current.dir);
    for (const entry of entries) {
      if (!detectTruncation && results.length >= maxFiles) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (
          current.depth >= maxDepth ||
          entry.name.startsWith('.') ||
          isSkippedRelativeDir(entry.name, currentBase, options.extraSkipDirs) ||
          (options.skipDir?.(entry.name, fullPath, current.depth) ?? false)
        ) {
          continue;
        }
        if (realRoot !== undefined && !isRealPathInside(fullPath, realRoot)) {
          continue;
        }
        if (options.deterministicOrder) {
          subdirs.push({ dir: fullPath, depth: current.depth + 1 });
        } else {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && options.matchFile(entry.name, fullPath, current.depth)) {
        if (realRoot !== undefined && !isRealPathInside(fullPath, realRoot)) {
          continue;
        }
        if (results.length >= maxFiles) {
          hitMaxFiles = true;
          break;
        }
        results.push({ filePath: fullPath, depth: current.depth });
      }
    }
    if (!hitMaxFiles && options.deterministicOrder) {
      for (let i = subdirs.length - 1; i >= 0; i--) {
        stack.push(subdirs[i]!);
      }
    }
  }

  if (hitMaxFiles) {
    options.onMaxFilesReached?.(maxFiles);
  }

  return results;
}
