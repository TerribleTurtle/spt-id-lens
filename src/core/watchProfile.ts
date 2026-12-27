import { readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { applyEdits, modify, type FormattingOptions } from 'jsonc-parser';
import { getArray, getNumber, isRecord, normalizeMongoId, parseJsoncText } from './json.js';
import {
  isSkippedRelativeDir,
  readUtf8FileCapped,
  resolveNearestWorkspaceConfigFile,
} from './scanner.js';

export const WATCH_PROFILE_FILENAME = 'mod.watch.jsonc';
const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;

export function isWatchProfileFilename(filePath: string): boolean {
  return basename(filePath).toLowerCase() === WATCH_PROFILE_FILENAME;
}
export const WATCH_PROFILE_V2_SCHEMA_URI =
  'https://raw.githubusercontent.com/TerribleTurtle/spt-data-diff/main/schemas/watch-profile.v2.schema.json';

const DEFAULT_FORMATTING: FormattingOptions = {
  tabSize: 2,
  insertSpaces: true,
  eol: '\n',
};

export interface ParsedWatchProfile {
  filePath?: string;
  schemaVersion: number;
  watchedIds: Set<string>;
  watchedParents: Set<string>;
  ignoredIds: Set<string>;
  scanDirs: string[];
  excludeDirs: string[] | null;
}

export type WatchProfileTargetArray = 'watchedIds' | 'watchedParents';

export function parseWatchProfileText(
  text: string,
  filePath?: string
): ParsedWatchProfile {
  const parsed = parseJsoncText(text, filePath ?? WATCH_PROFILE_FILENAME);
  if (!isRecord(parsed)) {
    throw new Error(`Watch profile must be a JSON object: ${filePath ?? WATCH_PROFILE_FILENAME}`);
  }

  const schemaVersion = getNumber(parsed, 'schemaVersion') ?? 2;
  const watchedIds = new Set<string>();
  const watchedParents = new Set<string>();
  const ignoredIds = new Set<string>();

  const watchedArr = getArray(parsed, 'watchedIds');
  if (watchedArr) {
    for (const item of watchedArr) {
      const id = normalizeMongoId(item);
      if (id) {
        watchedIds.add(id);
      }
    }
  }

  const watchedParentsArr = getArray(parsed, 'watchedParents');
  if (watchedParentsArr) {
    for (const item of watchedParentsArr) {
      if (typeof item !== 'string') {
        continue;
      }
      const trimmed = item.trim();
      if (trimmed.length === 0) {
        continue;
      }
      watchedParents.add(normalizeMongoId(trimmed) ?? trimmed);
    }
  }

  const ignoredArr = getArray(parsed, 'ignoredIds');
  if (ignoredArr) {
    for (const item of ignoredArr) {
      const id = normalizeMongoId(item);
      if (id) {
        ignoredIds.add(id);
      }
    }
  }

  const scanDirs: string[] = [];
  const scanArr = getArray(parsed, 'scanDirs');
  if (scanArr) {
    for (const item of scanArr) {
      if (typeof item === 'string' && item.trim().length > 0) {
        scanDirs.push(item);
      }
    }
  }

  let excludeDirs: string[] | null = null;
  if (Array.isArray(parsed['excludeDirs'])) {
    excludeDirs = parsed['excludeDirs'].filter(
      (item): item is string => typeof item === 'string' && item.trim().length > 0
    );
  }

  return {
    filePath,
    schemaVersion,
    watchedIds,
    watchedParents,
    ignoredIds,
    scanDirs,
    excludeDirs,
  };
}

function discoverWatchProfilesInFolder(root: string, maxDepth = 2): string[] {
  const found: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];

  while (stack.length > 0) {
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
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = join(current.dir, entry.name);
      if (entry.isDirectory()) {
        if (
          current.depth < maxDepth &&
          !entry.name.startsWith('.') &&
          !isSkippedRelativeDir(entry.name, basename(current.dir))
        ) {
          stack.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else if (entry.isFile() && entry.name.toLowerCase() === WATCH_PROFILE_FILENAME) {
        found.push(fullPath);
      }
    }
  }

  found.sort((a, b) => a.localeCompare(b));
  return found;
}

export function loadWorkspaceWatchProfiles(
  workspaceFolders: readonly string[],
  openFileOverrides?: ReadonlyMap<string, string>
): {
  watchedIds: Set<string>;
  watchedParents: Set<string>;
  ignoredIds: Set<string>;
  filesLoaded: string[];
  warnings: string[];
} {
  const watchedIds = new Set<string>();
  const watchedParents = new Set<string>();
  const ignoredIds = new Set<string>();
  const filesLoaded: string[] = [];
  const warnings: string[] = [];

  for (const folder of workspaceFolders) {
    const discovered = discoverWatchProfilesInFolder(folder, 2);
    for (const fullPath of discovered) {
      try {
        const overrideKey =
          process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
        const text =
          openFileOverrides?.get(overrideKey) ??
          readUtf8FileCapped(fullPath, MAX_CONFIG_FILE_BYTES);
        if (text === null) {
          warnings.push(`Skipped ${fullPath}: file is a symlink, unreadable, or exceeds 2 MB.`);
          continue;
        }
        const profile = parseWatchProfileText(text, fullPath);
        for (const id of profile.watchedIds) {
          watchedIds.add(id);
        }
        for (const parent of profile.watchedParents) {
          watchedParents.add(parent);
        }
        for (const id of profile.ignoredIds) {
          ignoredIds.add(id);
        }
        filesLoaded.push(fullPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to load ${fullPath}: ${msg}`);
      }
    }
  }

  return { watchedIds, watchedParents, ignoredIds, filesLoaded, warnings };
}

export function resolveTargetWatchProfileFile(
  workspaceFolder: string,
  documentPath?: string,
  loadedFiles: readonly string[] = []
): string {
  return resolveNearestWorkspaceConfigFile({
    workspaceFolder,
    filenames: [WATCH_PROFILE_FILENAME],
    defaultFilename: WATCH_PROFILE_FILENAME,
    documentPath,
    loadedFiles,
  });
}

function addEntryToWatchProfileArray(
  existingText: string | null,
  field: 'ignoredIds' | 'watchedIds' | 'watchedParents',
  rawValue: string
): { updatedText: string; alreadyPresent: boolean } {
  const requireMongoId = field !== 'watchedParents';
  const normalizedId = normalizeMongoId(rawValue);
  let value: string;
  if (requireMongoId) {
    if (!normalizedId) {
      throw new Error(`Invalid 24-hex MongoId: ${rawValue}`);
    }
    value = normalizedId;
  } else {
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      throw new Error('Watched parent value cannot be empty.');
    }
    value = normalizedId ?? trimmed;
  }

  if (existingText === null || existingText.trim().length === 0) {
    const fresh = `${JSON.stringify(
      {
        $schema: WATCH_PROFILE_V2_SCHEMA_URI,
        schemaVersion: 2,
        scanDirs: ['.'],
        [field]: [value],
      },
      null,
      2
    )}\n`;
    return { updatedText: fresh, alreadyPresent: false };
  }

  const parsed = parseJsoncText(existingText, WATCH_PROFILE_FILENAME);
  if (!isRecord(parsed)) {
    throw new Error('Existing mod.watch.jsonc root is not a JSON object.');
  }

  const existingArray = getArray(parsed, field);
  if (existingArray) {
    const valueLower = value.toLowerCase();
    for (const item of existingArray) {
      if (normalizedId) {
        if (normalizeMongoId(item) === normalizedId) {
          return { updatedText: existingText, alreadyPresent: true };
        }
      } else if (typeof item === 'string' && item.trim().toLowerCase() === valueLower) {
        return { updatedText: existingText, alreadyPresent: true };
      }
    }
    const edits = modify(existingText, [field, -1], value, {
      formattingOptions: DEFAULT_FORMATTING,
    });
    return { updatedText: applyEdits(existingText, edits), alreadyPresent: false };
  }

  const edits = modify(existingText, [field], [value], {
    formattingOptions: DEFAULT_FORMATTING,
  });
  return { updatedText: applyEdits(existingText, edits), alreadyPresent: false };
}

/**
 * Comment-safely adds an ID to `ignoredIds` in `mod.watch.jsonc` using jsonc-parser `modify()` / `applyEdits()`,
 * preserving all comments and watch-profile.v2.schema.json validity.
 */
export function addIgnoredIdToWatchProfile(
  existingText: string | null,
  rawId: string
): { updatedText: string; alreadyPresent: boolean } {
  return addEntryToWatchProfileArray(existingText, 'ignoredIds', rawId);
}

/**
 * Comment-safely adds an ID or parent node to `watchedIds` / `watchedParents` in `mod.watch.jsonc`
 * using jsonc-parser `modify()` / `applyEdits()`, preserving all comments and schema v2 validity.
 */
export function addWatchedTargetToWatchProfile(
  existingText: string | null,
  target: WatchProfileTargetArray,
  rawValue: string
): { updatedText: string; alreadyPresent: boolean } {
  return addEntryToWatchProfileArray(existingText, target, rawValue);
}
