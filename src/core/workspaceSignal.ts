import { readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  hasUncOrDeviceTarget,
  isRegularNonSymlinkFileInsideRoot,
  readUtf8FileCapped,
  walkWorkspaceFiles,
} from './fsSecurity.js';
import { isSptIdsFilename, SPTIDS_FILENAMES } from './sptidsLoader.js';

const MAX_SIGNAL_FILE_BYTES = 512 * 1024;

export interface WorkspaceSignalResult {
  isSptWorkspace: boolean;
  reasons: string[];
}

export interface WorkspaceSignalOptions {
  workspaceFolders: readonly string[];
  /** Workspace- or workspace-folder-scoped `sptIdLens.dataSource` (never Global/User scope). */
  configuredDataSource?: string;
}

const CSPROJ_MARKER_RE =
  /\b(?:SPTarkov\.|SPTushonka\.|(?:spt-(?:common|reflection|singleplayer|custom|core|debugging)|aki-(?:common|reflection|singleplayer|custom)|SPTModType|SPTPath)\b)/i;
const PKG_MARKER_RE = /"@spt(?:-aki)?\//i;
const USER_MODS_PATH_RE = /(?:^|[/\\])user[/\\]mods(?:[/\\]|$)/i;
const BEPINEX_SPT_PLUGINS_PATH_RE =
  /(?:^|[/\\])BepInEx[/\\]plugins[/\\](?:spt|sptushonka)(?:[/\\]|$)/i;
const BEPINEX_CONFIG_PATH_RE = /(?:^|[/\\])BepInEx[/\\]config(?:[/\\]|$)/i;
const BEPINEX_PLUGINS_END_RE = /(?:^|[/\\])BepInEx[/\\]plugins[/\\]?$/i;
const SPT_PLUGIN_DLL_RE = /^(?:spt-|aki-|sptarkov\.|sptushonka\.).*\.dll$/i;
const SPT_ROOT_EXECUTABLE_NAMES = new Set([
  'spt.server.exe',
  'aki.server.exe',
  'spt.launcher.exe',
]);

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function findChildDirCaseInsensitive(dir: string, targetLower: string): string | null {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    if (entry.name.toLowerCase() === targetLower) {
      return join(dir, entry.name);
    }
  }
  return null;
}

function findAncestorNamed(dir: string, targetLower: string): string | null {
  let current = resolve(dir);
  while (true) {
    if (basename(current).toLowerCase() === targetLower) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function hasSptPluginEntry(pluginsDir: string): boolean {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(pluginsDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const lower = entry.name.toLowerCase();
    if (entry.isDirectory() && (lower === 'spt' || lower === 'sptushonka')) {
      return true;
    }
    if (entry.isFile() && SPT_PLUGIN_DLL_RE.test(entry.name)) {
      return true;
    }
  }
  return false;
}

function hasSptMarkersForBepInExDir(bepInExDir: string): boolean {
  const pluginsDir = findChildDirCaseInsensitive(bepInExDir, 'plugins');
  if (pluginsDir && hasSptPluginEntry(pluginsDir)) {
    return true;
  }

  const gameRoot = dirname(bepInExDir);
  if (gameRoot === bepInExDir) {
    return false;
  }

  let rootEntries: import('node:fs').Dirent[];
  try {
    rootEntries = readdirSync(gameRoot, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of rootEntries) {
    if (entry.isSymbolicLink()) {
      continue;
    }
    const lower = entry.name.toLowerCase();
    if (entry.isDirectory()) {
      if (lower === 'spt_data' || lower === 'aki_data') {
        return true;
      }
      if (lower === 'spt_runtime') {
        const runtimeDir = join(gameRoot, entry.name);
        if (findChildDirCaseInsensitive(runtimeDir, 'spt_data')) {
          return true;
        }
      }
    } else if (entry.isFile() && SPT_ROOT_EXECUTABLE_NAMES.has(lower)) {
      return true;
    }
  }

  return false;
}

export function detectSptWorkspaceSignal(options: WorkspaceSignalOptions): WorkspaceSignalResult {
  const reasons: string[] = [];
  const addReason = (reason: string): void => {
    if (!reasons.includes(reason)) {
      reasons.push(reason);
    }
  };

  const configuredDataSource = options.configuredDataSource?.trim();
  if (
    configuredDataSource &&
    configuredDataSource.length > 0 &&
    !hasUncOrDeviceTarget(configuredDataSource)
  ) {
    addReason('sptIdLens.dataSource');
  }

  for (const folder of options.workspaceFolders) {
    if (hasUncOrDeviceTarget(folder)) {
      continue;
    }
    const resolvedFolder = resolve(folder);
    if (!isDir(resolvedFolder)) {
      continue;
    }

    if (USER_MODS_PATH_RE.test(resolvedFolder)) {
      addReason('user/mods path');
    }

    // SPT-verified BepInEx plugins/config signals (never bare BepInEx or user/profiles)
    if (BEPINEX_SPT_PLUGINS_PATH_RE.test(resolvedFolder)) {
      addReason('BepInEx/plugins/spt path');
    } else if (BEPINEX_CONFIG_PATH_RE.test(resolvedFolder)) {
      const bepInExDir = findAncestorNamed(resolvedFolder, 'bepinex');
      if (bepInExDir && hasSptMarkersForBepInExDir(bepInExDir)) {
        addReason('BepInEx/config (SPT)');
      }
    } else if (BEPINEX_PLUGINS_END_RE.test(resolvedFolder)) {
      if (hasSptPluginEntry(resolvedFolder)) {
        addReason('BepInEx/plugins/spt');
      }
    } else {
      const bepInExDir =
        basename(resolvedFolder).toLowerCase() === 'bepinex'
          ? resolvedFolder
          : findChildDirCaseInsensitive(resolvedFolder, 'bepinex');
      if (bepInExDir) {
        const pluginsDir = findChildDirCaseInsensitive(bepInExDir, 'plugins');
        if (pluginsDir && hasSptPluginEntry(pluginsDir)) {
          addReason('BepInEx/plugins/spt');
        } else {
          const configDir = findChildDirCaseInsensitive(bepInExDir, 'config');
          if (configDir && hasSptMarkersForBepInExDir(bepInExDir)) {
            addReason('BepInEx/config (SPT)');
          }
        }
      }
    }

    // Check root markers first (regular non-symlink files inside folder only)
    for (const name of SPTIDS_FILENAMES) {
      if (isRegularNonSymlinkFileInsideRoot(join(resolvedFolder, name), resolvedFolder)) {
        addReason(name);
      }
    }
    if (isRegularNonSymlinkFileInsideRoot(join(resolvedFolder, 'mod.watch.jsonc'), resolvedFolder)) {
      addReason('mod.watch.jsonc');
    }

    // Shallow scan for .sptids*, mod.watch.jsonc, .csproj, and package.json
    const nestedMarkers = walkWorkspaceFiles(resolvedFolder, {
      maxDepth: 2,
      matchFile: (name) => {
        const lower = name.toLowerCase();
        return (
          SPTIDS_FILENAMES.includes(lower) ||
          lower === 'mod.watch.jsonc' ||
          lower.endsWith('.csproj') ||
          lower === 'package.json'
        );
      },
    }).map((entry) => entry.filePath);

    for (const filePath of nestedMarkers) {
      const lower = filePath.toLowerCase();
      if (isSptIdsFilename(filePath)) {
        addReason('.sptids');
      } else if (lower.endsWith('mod.watch.jsonc')) {
        addReason('mod.watch.jsonc');
      } else if (lower.endsWith('.csproj')) {
        const text = readUtf8FileCapped(filePath, MAX_SIGNAL_FILE_BYTES);
        if (text !== null && CSPROJ_MARKER_RE.test(text)) {
          addReason('.csproj (SPT)');
        }
      } else if (lower.endsWith('package.json')) {
        const text = readUtf8FileCapped(filePath, MAX_SIGNAL_FILE_BYTES);
        if (text !== null && PKG_MARKER_RE.test(text)) {
          addReason('package.json (@spt)');
        }
      }
    }
  }

  return {
    isSptWorkspace: reasons.length > 0,
    reasons,
  };
}
