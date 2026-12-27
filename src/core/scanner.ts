import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { getArray, getNumber, getRecord, isRecord, parseJsoncText } from './json.js';

export const MAX_SCAN_LINE_LENGTH = 2000;

export interface MongoIdOccurrence {
  id: string;
  raw: string;
  line: number;
  startCol: number;
  endCol: number;
}

const SUPPORTED_SCAN_EXTENSIONS = new Set([
  '.cs',
  '.json',
  '.jsonc',
  '.ts',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.cfg',
  '.yml',
  '.yaml',
  '.xml',
  '.toml',
  '.ini',
]);

export const SHARED_SKIP_DIR_SEGMENTS: ReadonlySet<string> = new Set([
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

const SKIPPED_NESTED_RUNTIME_DIRS: Readonly<Record<string, ReadonlySet<string>>> = {
  bepinex: new Set(['core', 'cache', 'patchers']),
  user: new Set(['logs', 'profiles', 'cache']),
};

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
    const nested = SKIPPED_NESTED_RUNTIME_DIRS[parentDirName.toLowerCase()];
    if (nested?.has(lower)) {
      return true;
    }
  }
  return false;
}

function normalizeComparePath(p: string): string {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

const UNC_OR_DEVICE_PATH_RE = /^[\\/]{2}/;

/**
 * Returns true for Windows UNC network paths (`\\server\share`, `//server/share`, `\/server\share`,
 * `\\?\UNC\...`) and Windows device paths (`\\.\...`, `\\?\...`). Call strictly BEFORE any `fs.*`
 * call to prevent outbound SMB/NTLM handshakes.
 */
export function isUncOrDevicePath(filePath: string): boolean {
  const trimmed = filePath.trim();
  return UNC_OR_DEVICE_PATH_RE.test(trimmed);
}

/**
 * Verifies that `targetPath` resolves inside `rootDir` (after resolving symlinks on existing paths).
 */
export function isPathContainedInRoot(targetPath: string, rootDir: string): boolean {
  if (isUncOrDevicePath(targetPath) || isUncOrDevicePath(rootDir)) {
    return false;
  }
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  if (isUncOrDevicePath(resolvedRoot) || isUncOrDevicePath(resolvedTarget)) {
    return false;
  }
  try {
    const realRoot = realpathSync(resolvedRoot);
    const realTarget = realpathSync(resolvedTarget);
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
 * Returns true iff `filePath` is a non-UNC regular non-symlink file whose realpath matches
 * its resolved path (blocking intermediate parent symlinks / Windows junctions).
 */
export function isSafeExternalFile(filePath: string): boolean {
  if (isUncOrDevicePath(filePath)) {
    return false;
  }
  const resolved = resolve(filePath);
  if (isUncOrDevicePath(resolved)) {
    return false;
  }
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
  if (isUncOrDevicePath(dirPath)) {
    return false;
  }
  const resolved = resolve(dirPath);
  if (isUncOrDevicePath(resolved)) {
    return false;
  }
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
  if (isUncOrDevicePath(filePath) || isUncOrDevicePath(rootDir)) {
    return false;
  }
  const resolvedFile = resolve(filePath);
  if (isUncOrDevicePath(resolvedFile)) {
    return false;
  }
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
  if (isUncOrDevicePath(filePath)) {
    return null;
  }
  const resolved = resolve(filePath);
  if (isUncOrDevicePath(resolved)) {
    return null;
  }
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

const SKIPPED_LOCKFILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'packages.lock.json',
  'cargo.lock',
  'composer.lock',
  'poetry.lock',
  'bun.lock',
  'bun.lockb',
]);

const SKIPPED_CONFIG_FILES = new Set([
  '.sptids',
  '.sptids.json',
  '.sptids.jsonc',
  'mod.watch.jsonc',
  'directory.build.props',
  'directory.build.targets',
]);

const DIFF_REPORT_ROOT_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'parentFilters',
  'unresolvedParentFilters',
  'items',
  'economy',
  'configs',
  'locations',
  'quests',
  'traders',
  'hideout',
  'globals',
  'bots',
  'impact',
]);

const WATCH_PROFILE_ROOT_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'scanDirs',
  'excludeDirs',
  'watchedParents',
  'watchedIds',
  'ignoredIds',
  'watchedProps',
  'watchedConfigs',
]);

const SNAPSHOT_ROOT_KEYS = new Set([
  '$schema',
  'schemaVersion',
  'locales',
  'items',
  'economy',
  'configs',
  'locations',
  'quests',
  'traders',
  'hideout',
  'globals',
  'bots',
  'customization',
]);

export function isSupportedModExtension(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) {
    return false;
  }
  return SUPPORTED_SCAN_EXTENSIONS.has(extname(lower));
}

export function hasSkippedDirectorySegment(
  filePath: string,
  workspaceRoot?: string
): boolean {
  const normalizedFull = filePath.replace(/\\/g, '/');

  // When a workspaceRoot is provided, inspect ONLY workspace-relative directory segments
  // so workspaces living inside `.worktrees/`, `~/.local/`, or a `build/` ancestor still scan.
  let inspectPath = normalizedFull;
  let rootBase: string | undefined;
  if (workspaceRoot) {
    const rel = relative(workspaceRoot, filePath).replace(/\\/g, '/');
    if (!rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) {
      inspectPath = rel;
      rootBase = basename(workspaceRoot.replace(/\\/g, '/'));
    }
  }

  const segments = inspectPath.split('/');
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!seg) {
      continue;
    }
    const prevSeg = i > 0 ? segments[i - 1] : rootBase;
    if (isSkippedRelativeDir(seg, prevSeg)) {
      return true;
    }
    if (seg.startsWith('.') && seg !== '.' && seg !== '..') {
      return true;
    }
  }

  return false;
}

export function shouldSkipPathForDiagnostics(
  filePath: string,
  workspaceRoot?: string
): boolean {
  const normalizedFull = filePath.replace(/\\/g, '/');
  const fileName = basename(normalizedFull).toLowerCase();

  if (
    fileName.endsWith('.d.ts') ||
    fileName.endsWith('.d.mts') ||
    fileName.endsWith('.d.cts') ||
    fileName.endsWith('.csproj') ||
    fileName.endsWith('.dll') ||
    SKIPPED_LOCKFILES.has(fileName) ||
    SKIPPED_CONFIG_FILES.has(fileName)
  ) {
    return true;
  }

  if (hasSkippedDirectorySegment(filePath, workspaceRoot)) {
    return true;
  }

  return !isSupportedModExtension(filePath);
}

export function isGeneratedSptDataDiffArtifact(filePath: string, text: string): boolean {
  const lower = filePath.toLowerCase();
  if (!lower.endsWith('.json') && !lower.endsWith('.jsonc') && !lower.endsWith('.sarif')) {
    return false;
  }
  // Quick pre-filter to avoid parsing unrelated JSON files that lack any artifact signature
  if (
    !text.includes('"schemaVersion"') &&
    !text.includes('"spt-data-diff"') &&
    !text.includes('"runs"')
  ) {
    return false;
  }

  let parsed: unknown;
  try {
    parsed = parseJsoncText(text, filePath);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) {
    return false;
  }

  // 1. SARIF 2.1.0 generated by spt-data-diff
  const runs = getArray(parsed, 'runs');
  if (runs) {
    for (const run of runs) {
      if (!isRecord(run)) {
        continue;
      }
      const tool = getRecord(run, 'tool');
      const driver = tool ? getRecord(tool, 'driver') : undefined;
      if (
        driver &&
        typeof driver['name'] === 'string' &&
        driver['name'].toLowerCase() === 'spt-data-diff'
      ) {
        return true;
      }
    }
  }

  const schemaVersion = getNumber(parsed, 'schemaVersion');
  if (schemaVersion === undefined || !Number.isInteger(schemaVersion)) {
    return false;
  }

  const keys = Object.keys(parsed);

  // 2. DiffReport JSON
  if (
    Array.isArray(parsed['parentFilters']) &&
    Array.isArray(parsed['unresolvedParentFilters']) &&
    keys.every((k) => DIFF_REPORT_ROOT_KEYS.has(k))
  ) {
    return true;
  }

  // 3. WatchProfile JSON
  if (keys.every((k) => WATCH_PROFILE_ROOT_KEYS.has(k))) {
    const schemaStr = typeof parsed['$schema'] === 'string' ? parsed['$schema'] : '';
    const hasWatchSignature =
      schemaStr.toLowerCase().includes('watch-profile') ||
      Array.isArray(parsed['scanDirs']) ||
      Array.isArray(parsed['watchedParents']) ||
      Array.isArray(parsed['watchedIds']) ||
      Array.isArray(parsed['ignoredIds']) ||
      Array.isArray(parsed['watchedProps']) ||
      Array.isArray(parsed['watchedConfigs']) ||
      Array.isArray(parsed['excludeDirs']) ||
      parsed['excludeDirs'] === null;
    if (hasWatchSignature) {
      return true;
    }
  }

  // 4. Uncompressed SptSnapshot JSON
  if (
    isRecord(parsed['locales']) &&
    isRecord(parsed['items']) &&
    isRecord(parsed['economy']) &&
    keys.every((k) => SNAPSHOT_ROOT_KEYS.has(k))
  ) {
    return true;
  }

  return false;
}

/**
 * Replaces comments with spaces while preserving exact character offsets and newlines.
 */
export function stripCommentsPreservingPositions(text: string, ext: string): string {
  const lowerExt = ext.toLowerCase();

  if (lowerExt === '.xml') {
    return stripXmlComments(text);
  }
  if (lowerExt === '.cfg' || lowerExt === '.ini') {
    return stripLinePrefixComments(text, true);
  }
  if (lowerExt === '.toml') {
    return stripTomlComments(text);
  }
  if (lowerExt === '.yml' || lowerExt === '.yaml') {
    return stripLinePrefixComments(text, false);
  }
  const mode =
    lowerExt === '.cs'
      ? 'csharp'
      : lowerExt === '.json' || lowerExt === '.jsonc'
        ? 'json'
        : 'jsts';
  return stripCStyleComments(text, mode);
}

function stripXmlComments(text: string): string {
  const len = text.length;
  const out = text.split('');
  let i = 0;
  while (i < len) {
    if (text.startsWith('<![CDATA[', i)) {
      const end = text.indexOf(']]>', i + 9);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      const stop = end === -1 ? len : end + 3;
      for (let j = i; j < stop; j++) {
        if (out[j] !== '\n' && out[j] !== '\r') {
          out[j] = ' ';
        }
      }
      i = stop;
      continue;
    }
    i++;
  }
  return out.join('');
}

function stripLinePrefixComments(text: string, allowSemicolon: boolean): string {
  const len = text.length;
  const out = text.split('');
  let i = 0;

  while (i < len) {
    const ch = text[i];
    // Single-line double-quoted string "..." (never treat apostrophe ' as a string opener in .cfg/.ini/.yml/.yaml)
    if (ch === '"') {
      i++;
      while (i < len && text[i] !== '\n' && text[i] !== '\r') {
        if (text[i] === '\\' && i + 1 < len && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '#') {
      while (i < len && text[i] !== '\n' && text[i] !== '\r') {
        out[i] = ' ';
        i++;
      }
      continue;
    }
    if (allowSemicolon && ch === ';') {
      // Only treat `;` as a comment at line start (after optional whitespace) so BepInEx `.cfg`
      // semicolon-delimited ID lists (`ItemIds = id1;id2`) stay intact.
      let lineStart = true;
      for (let j = i - 1; j >= 0; j--) {
        const prev = text[j];
        if (prev === '\n' || prev === '\r') {
          break;
        }
        if (prev !== ' ' && prev !== '\t') {
          lineStart = false;
          break;
        }
      }
      if (lineStart) {
        while (i < len && text[i] !== '\n' && text[i] !== '\r') {
          out[i] = ' ';
          i++;
        }
        continue;
      }
    }
    i++;
  }
  return out.join('');
}

function stripTomlComments(text: string): string {
  const len = text.length;
  const out = text.split('');
  let i = 0;

  while (i < len) {
    const ch = text[i];

    // 1. Multi-line basic string """ ... """
    if (ch === '"' && i + 2 < len && text[i + 1] === '"' && text[i + 2] === '"') {
      i += 3;
      while (i < len) {
        if (text[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (text[i] === '"' && i + 2 < len && text[i + 1] === '"' && text[i + 2] === '"') {
          i += 3;
          while (i < len && text[i] === '"') {
            i++;
          }
          break;
        }
        i++;
      }
      continue;
    }

    // 2. Multi-line literal string ''' ... '''
    if (ch === "'" && i + 2 < len && text[i + 1] === "'" && text[i + 2] === "'") {
      i += 3;
      while (i < len) {
        if (text[i] === "'" && i + 2 < len && text[i + 1] === "'" && text[i + 2] === "'") {
          i += 3;
          while (i < len && text[i] === "'") {
            i++;
          }
          break;
        }
        i++;
      }
      continue;
    }

    // 3. Single-line basic string "..."
    if (ch === '"') {
      i++;
      while (i < len && text[i] !== '\n' && text[i] !== '\r') {
        if (text[i] === '\\' && i + 1 < len && text[i + 1] !== '\n' && text[i + 1] !== '\r') {
          i += 2;
          continue;
        }
        if (text[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // 4. Single-line literal string '...' (no backslash escaping in TOML)
    if (ch === "'") {
      i++;
      while (i < len && text[i] !== '\n' && text[i] !== '\r') {
        if (text[i] === "'") {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '#') {
      while (i < len && text[i] !== '\n' && text[i] !== '\r') {
        out[i] = ' ';
        i++;
      }
      continue;
    }

    i++;
  }

  return out.join('');
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'delete',
  'void',
  'typeof',
  'in',
  'instanceof',
  'new',
  'of',
  'yield',
  'await',
  'else',
  'do',
]);

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function stripCStyleComments(text: string, mode: 'csharp' | 'json' | 'jsts'): string {
  const len = text.length;
  const out = text.split('');
  const isCSharp = mode === 'csharp';
  const isJson = mode === 'json';
  const isJsTs = mode === 'jsts';
  let i = 0;
  let canStartRegex = true;
  let prevWasDot = false;

  while (i < len) {
    const ch = text[i] ?? '';
    const next = i + 1 < len ? (text[i + 1] ?? '') : '';

    // 1. C# raw string literal """...""" (3+ quotes, including $"""...""" where $ was scanned before)
    if (isCSharp && ch === '"' && i + 2 < len && text[i + 1] === '"' && text[i + 2] === '"') {
      let quoteCount = 3;
      while (i + quoteCount < len && text[i + quoteCount] === '"') {
        quoteCount++;
      }
      i += quoteCount;
      while (i < len) {
        if (text[i] === '"') {
          let closeCount = 1;
          while (i + closeCount < len && text[i + closeCount] === '"') {
            closeCount++;
          }
          i += closeCount;
          if (closeCount >= quoteCount) {
            break;
          }
          continue;
        }
        i++;
      }
      continue;
    }

    // 2. C# verbatim / verbatim-interpolated string @"...", @$"...", $@"..."
    if (
      isCSharp &&
      ((ch === '@' && next === '"') ||
        (ch === '@' && next === '$' && i + 2 < len && text[i + 2] === '"') ||
        (ch === '$' && next === '@' && i + 2 < len && text[i + 2] === '"'))
    ) {
      i += next === '"' ? 2 : 3;
      while (i < len) {
        if (text[i] === '"') {
          if (i + 1 < len && text[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // 3. Normal string / char / template literals
    if (ch === '"' || (!isJson && ch === "'") || (isJsTs && ch === '`')) {
      const quote = ch;
      i++;
      while (i < len) {
        const c = text[i] ?? '';
        if (c === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === quote) {
          i++;
          break;
        }
        if ((c === '\n' || c === '\r') && quote !== '`') {
          i++;
          break;
        }
        i++;
      }
      canStartRegex = false;
      prevWasDot = false;
      continue;
    }

    // 4. Line comment //
    if (ch === '/' && next === '/') {
      while (i < len && text[i] !== '\n' && text[i] !== '\r') {
        out[i] = ' ';
        i++;
      }
      continue;
    }

    // 5. Block comment /* ... */
    if (ch === '/' && next === '*') {
      out[i] = ' ';
      out[i + 1] = ' ';
      i += 2;
      while (i < len) {
        const c = text[i] ?? '';
        if (c === '*' && i + 1 < len && text[i + 1] === '/') {
          out[i] = ' ';
          out[i + 1] = ' ';
          i += 2;
          break;
        }
        if (c !== '\n' && c !== '\r') {
          out[i] = ' ';
        }
        i++;
      }
      continue;
    }

    // 6. JS/TS regex literal /.../flags
    if (isJsTs && ch === '/' && canStartRegex) {
      let j = i + 1;
      let inCharClass = false;
      let closedAt = -1;
      while (j < len) {
        const c = text[j] ?? '';
        if (c === '\n' || c === '\r') {
          break;
        }
        if (c === '\\') {
          if (j + 1 < len && text[j + 1] !== '\n' && text[j + 1] !== '\r') {
            j += 2;
            continue;
          }
          break;
        }
        if (c === '[') {
          inCharClass = true;
          j++;
          continue;
        }
        if (c === ']' && inCharClass) {
          inCharClass = false;
          j++;
          continue;
        }
        if (c === '/' && !inCharClass) {
          closedAt = j;
          break;
        }
        j++;
      }
      if (closedAt !== -1) {
        i = closedAt + 1;
        while (i < len && /[a-zA-Z]/.test(text[i] ?? '')) {
          i++;
        }
        canStartRegex = false;
        prevWasDot = false;
        continue;
      }
      canStartRegex = true;
      prevWasDot = false;
      i++;
      continue;
    }

    // 7. Track JS/TS token context for regex vs division disambiguation
    if (isJsTs) {
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
        continue;
      }
      if (isIdentStart(ch)) {
        let j = i + 1;
        while (j < len && isIdentPart(text[j] ?? '')) {
          j++;
        }
        const word = text.slice(i, j);
        canStartRegex = !prevWasDot && REGEX_PRECEDING_KEYWORDS.has(word);
        prevWasDot = false;
        i = j;
        continue;
      }
      if (ch >= '0' && ch <= '9') {
        let j = i + 1;
        while (j < len && /[0-9a-zA-Z_.]/.test(text[j] ?? '')) {
          j++;
        }
        canStartRegex = false;
        prevWasDot = false;
        i = j;
        continue;
      }
      if ((ch === '+' && next === '+') || (ch === '-' && next === '-')) {
        canStartRegex = false;
        prevWasDot = false;
        i += 2;
        continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        canStartRegex = false;
        prevWasDot = false;
        i++;
        continue;
      }
      if (ch === '.') {
        canStartRegex = false;
        prevWasDot = true;
        i++;
        continue;
      }
      canStartRegex = true;
      prevWasDot = false;
    }

    i++;
  }

  return out.join('');
}

const WORD_CHAR_RE = /[A-Za-z0-9_]/;
const HEX_24_GLOBAL_RE = /[0-9a-fA-F]{24}/g;

export interface ScanOptions {
  maxLineLength?: number;
  /** Optional 0-based inclusive start line (for viewport scanning). */
  startLine?: number;
  /** Optional 0-based inclusive end line (for viewport scanning). */
  endLine?: number;
  /** Optional maximum number of occurrences to return. */
  maxMatches?: number;
  /** Whether to strip comments before scanning (default: true). */
  stripComments?: boolean;
}

export interface PrepareScanLinesOptions {
  maxLineLength?: number;
  /** Whether to strip comments before scanning (default: true). */
  stripComments?: boolean;
  /** Optional 0-based inclusive end line; lines past this index are not stripped. */
  maxEndLine?: number;
}

export function prepareScanLines(
  text: string,
  ext: string,
  options: PrepareScanLinesOptions = {}
): string[] {
  const maxLineLength = options.maxLineLength ?? MAX_SCAN_LINE_LENGTH;
  const shouldStrip = options.stripComments ?? true;

  let rawLines = text.split(/\r?\n/);
  const maxEndLine = options.maxEndLine;
  let sliced = false;
  if (maxEndLine !== undefined && maxEndLine >= 0 && maxEndLine + 1 < rawLines.length) {
    rawLines = rawLines.slice(0, maxEndLine + 1);
    sliced = true;
  }

  if (!shouldStrip) {
    return rawLines;
  }

  const hasOversizedLine = rawLines.some((l) => l.length > maxLineLength);
  if (hasOversizedLine) {
    // Blank oversized lines BEFORE comment stripping so a 5 MB minified line is O(1) skipped
    const sanitized = rawLines.map((l) => (l.length > maxLineLength ? '' : l)).join('\n');
    return stripCommentsPreservingPositions(sanitized, ext).split('\n');
  }
  if (sliced) {
    return stripCommentsPreservingPositions(rawLines.join('\n'), ext).split('\n');
  }
  return stripCommentsPreservingPositions(text, ext).split(/\r?\n/);
}

export function scanPreparedLines(
  scanLines: readonly string[],
  options: Omit<ScanOptions, 'stripComments'> = {}
): MongoIdOccurrence[] {
  const maxLineLength = options.maxLineLength ?? MAX_SCAN_LINE_LENGTH;
  const firstLine = Math.max(0, options.startLine ?? 0);
  const lastLine = Math.min(scanLines.length - 1, options.endLine ?? scanLines.length - 1);
  const maxMatches = options.maxMatches ?? Number.POSITIVE_INFINITY;
  const results: MongoIdOccurrence[] = [];

  for (let lineIdx = firstLine; lineIdx <= lastLine; lineIdx++) {
    const line = scanLines[lineIdx];
    if (!line || line.length < 24 || line.length > maxLineLength) {
      continue;
    }

    HEX_24_GLOBAL_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HEX_24_GLOBAL_RE.exec(line)) !== null) {
      const startCol = match.index;
      const endCol = startCol + 24;
      const before = startCol > 0 ? line.charAt(startCol - 1) : '';
      const after = endCol < line.length ? line.charAt(endCol) : '';

      if (
        (before.length > 0 && WORD_CHAR_RE.test(before)) ||
        (after.length > 0 && WORD_CHAR_RE.test(after))
      ) {
        // Advance past the rest of this longer hex/word token to prevent overlapping matches
        let skipEnd = endCol;
        while (skipEnd < line.length && WORD_CHAR_RE.test(line.charAt(skipEnd))) {
          skipEnd++;
        }
        HEX_24_GLOBAL_RE.lastIndex = skipEnd;
        continue;
      }

      const raw = match[0];
      results.push({
        id: raw.toLowerCase(),
        raw,
        line: lineIdx,
        startCol,
        endCol,
      });

      if (results.length >= maxMatches) {
        return results;
      }
    }
  }

  return results;
}

export function scanMongoIdOccurrences(
  text: string,
  ext: string,
  options: ScanOptions = {}
): MongoIdOccurrence[] {
  const scanLines = prepareScanLines(text, ext, {
    maxLineLength: options.maxLineLength,
    stripComments: options.stripComments,
    maxEndLine: options.endLine,
  });
  return scanPreparedLines(scanLines, options);
}
