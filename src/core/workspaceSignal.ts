import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isSkippedRelativeDir } from './scanner.js';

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

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function walkShallowFiles(
  root: string,
  maxDepth: number,
  matcher: (name: string) => boolean
): string[] {
  const results: string[] = [];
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
      } else if (entry.isFile() && matcher(entry.name)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

export function detectSptWorkspaceSignal(options: WorkspaceSignalOptions): WorkspaceSignalResult {
  const reasons: string[] = [];

  if (options.configuredDataSource && options.configuredDataSource.trim().length > 0) {
    reasons.push('sptIdLens.dataSource');
  }

  for (const folder of options.workspaceFolders) {
    if (!isDir(folder)) {
      continue;
    }

    if (USER_MODS_PATH_RE.test(folder)) {
      reasons.push('user/mods path');
    }

    // Check root markers first
    const rootSptids = ['.sptids', '.sptids.json', '.sptids.jsonc'];
    for (const name of rootSptids) {
      if (existsSync(join(folder, name))) {
        reasons.push(name);
      }
    }
    if (existsSync(join(folder, 'mod.watch.jsonc'))) {
      reasons.push('mod.watch.jsonc');
    }

    // Shallow scan for .sptids*, mod.watch.jsonc, .csproj, and package.json
    const nestedMarkers = walkShallowFiles(folder, 2, (name) => {
      const lower = name.toLowerCase();
      return (
        lower === '.sptids' ||
        lower === '.sptids.json' ||
        lower === '.sptids.jsonc' ||
        lower === 'mod.watch.jsonc' ||
        lower.endsWith('.csproj') ||
        lower === 'package.json'
      );
    });

    for (const filePath of nestedMarkers) {
      const lower = filePath.toLowerCase();
      if (lower.endsWith('.sptids') || lower.endsWith('.sptids.json') || lower.endsWith('.sptids.jsonc')) {
        if (!reasons.includes('.sptids')) {
          reasons.push('.sptids');
        }
      } else if (lower.endsWith('mod.watch.jsonc')) {
        if (!reasons.includes('mod.watch.jsonc')) {
          reasons.push('mod.watch.jsonc');
        }
      } else if (lower.endsWith('.csproj')) {
        try {
          const text = readFileSync(filePath, 'utf8');
          if (CSPROJ_MARKER_RE.test(text) && !reasons.includes('.csproj (SPT)')) {
            reasons.push('.csproj (SPT)');
          }
        } catch {
          // ignore unreadable file
        }
      } else if (lower.endsWith('package.json')) {
        try {
          const text = readFileSync(filePath, 'utf8');
          if (PKG_MARKER_RE.test(text) && !reasons.includes('package.json (@spt)')) {
            reasons.push('package.json (@spt)');
          }
        } catch {
          // ignore unreadable file
        }
      }
    }
  }

  return {
    isSptWorkspace: reasons.length > 0,
    reasons,
  };
}
