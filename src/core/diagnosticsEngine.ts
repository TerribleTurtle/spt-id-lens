import { readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { CompactIndex } from './compactIndex.js';
import {
  isGeneratedSptDataDiffArtifact,
  isSkippedRelativeDir,
  scanMongoIdOccurrences,
  shouldSkipPathForDiagnostics,
} from './scanner.js';
import { extractSelfIdsFromFile } from './selfIds.js';
import { loadWorkspaceSptIds } from './sptidsLoader.js';
import type { CompactEntity } from './types.js';
import { loadWorkspaceWatchProfiles } from './watchProfile.js';

export const UNKNOWN_ID_DIAGNOSTIC_CODE = 'sptIdLens.unknownId';

export interface UnknownIdDiagnostic {
  code: typeof UNKNOWN_ID_DIAGNOSTIC_CODE;
  id: string;
  raw: string;
  line: number;
  startCol: number;
  endCol: number;
  message: string;
}

export interface EvaluateDiagnosticsInput {
  filePath: string;
  workspaceRoot?: string;
  text: string;
  isSptWorkspace: boolean;
  index: CompactIndex;
  customEntities?: ReadonlyMap<string, CompactEntity>;
  ignoredIds?: ReadonlySet<string>;
  watchedIds?: ReadonlySet<string>;
  workspaceSelfIds?: ReadonlySet<string>;
}

export function evaluateFileDiagnostics(
  input: EvaluateDiagnosticsInput
): UnknownIdDiagnostic[] {
  if (!input.isSptWorkspace) {
    return [];
  }
  if (shouldSkipPathForDiagnostics(input.filePath, input.workspaceRoot)) {
    return [];
  }
  if (isGeneratedSptDataDiffArtifact(input.filePath, input.text)) {
    return [];
  }

  const ext = extname(input.filePath);
  const occurrences = scanMongoIdOccurrences(input.text, ext);
  if (occurrences.length === 0) {
    return [];
  }

  const fileSelfIds = extractSelfIdsFromFile(input.filePath, input.text);
  const diagnostics: UnknownIdDiagnostic[] = [];

  for (const occ of occurrences) {
    // Precedence:
    // 1. Vanilla catalog (all 16+ domains + achievements)
    if (input.index.hasCatalogId(occ.id)) {
      continue;
    }
    // 2. .sptids custom definitions (provides labels + suppresses BrokenId)
    if (input.customEntities?.has(occ.id)) {
      continue;
    }
    // 3. mod.watch.jsonc ignoredIds (suppresses BrokenId only)
    if (input.ignoredIds?.has(occ.id)) {
      continue;
    }
    // 4. ModDeclaredIds self-ID suppression (overridden by explicit watchedIds)
    const isWatched = input.watchedIds?.has(occ.id) ?? false;
    if (!isWatched && (fileSelfIds.has(occ.id) || input.workspaceSelfIds?.has(occ.id))) {
      continue;
    }

    diagnostics.push({
      code: UNKNOWN_ID_DIAGNOSTIC_CODE,
      id: occ.id,
      raw: occ.raw,
      line: occ.line,
      startCol: occ.startCol,
      endCol: occ.endCol,
      message: `Unrecognized 24-hex SPT ID "${occ.raw}" (not in loaded SPT database, .sptids, or ignoredIds).`,
    });
  }

  return diagnostics;
}

export interface WorkspaceScanFileResult {
  filePath: string;
  diagnostics: UnknownIdDiagnostic[];
}

const EXTRA_WALK_SKIP_DIRS: ReadonlySet<string> = new Set([
  'schemas',
  'tools',
]);

/**
 * Collects ModDeclaredIds across a workspace directory (skipping build/vendor/test/symlink dirs).
 */
export function collectWorkspaceSelfIds(
  rootDir: string,
  options: { includeTests?: boolean } = {}
): Set<string> {
  const selfIds = new Set<string>();
  const files = discoverScannableWorkspaceFiles(rootDir, options);
  for (const filePath of files) {
    try {
      const text = readFileSync(filePath, 'utf8');
      if (isGeneratedSptDataDiffArtifact(filePath, text)) {
        continue;
      }
      for (const id of extractSelfIdsFromFile(filePath, text)) {
        selfIds.add(id);
      }
    } catch {
      // skip unreadable files
    }
  }
  return selfIds;
}

export function discoverScannableWorkspaceFiles(
  rootDir: string,
  options: { includeTests?: boolean; maxDepth?: number } = {}
): string[] {
  const maxDepth = options.maxDepth ?? 32;
  const includeTests = options.includeTests ?? false;
  const files: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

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
        const lower = entry.name.toLowerCase();
        if (
          current.depth >= maxDepth ||
          entry.name.startsWith('.') ||
          isSkippedRelativeDir(entry.name, basename(current.dir), EXTRA_WALK_SKIP_DIRS) ||
          (!includeTests && (lower === 'tests' || lower.includes('tests')))
        ) {
          continue;
        }
        stack.push({ dir: fullPath, depth: current.depth + 1 });
      } else if (entry.isFile() && !shouldSkipPathForDiagnostics(fullPath, rootDir)) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

/**
 * Full workspace diagnostic scan (mirrors spt-data-diff mod scan semantics).
 */
export function scanWorkspaceForDiagnostics(
  workspaceDir: string,
  index: CompactIndex,
  options: { includeTests?: boolean } = {}
): {
  filesScanned: number;
  totalDiagnostics: number;
  results: WorkspaceScanFileResult[];
} {
  const sptids = loadWorkspaceSptIds([workspaceDir]);
  const watch = loadWorkspaceWatchProfiles([workspaceDir]);
  const files = discoverScannableWorkspaceFiles(workspaceDir, options);

  // Pass 1: read files & collect workspace-wide self-IDs
  const loadedFiles: Array<{ filePath: string; text: string }> = [];
  const workspaceSelfIds = new Set<string>();
  for (const filePath of files) {
    try {
      const text = readFileSync(filePath, 'utf8');
      if (isGeneratedSptDataDiffArtifact(filePath, text)) {
        continue;
      }
      loadedFiles.push({ filePath, text });
      for (const id of extractSelfIdsFromFile(filePath, text)) {
        workspaceSelfIds.add(id);
      }
    } catch {
      // ignore unreadable files
    }
  }

  // Pass 2: evaluate diagnostics
  const results: WorkspaceScanFileResult[] = [];
  let totalDiagnostics = 0;
  for (const { filePath, text } of loadedFiles) {
    const diagnostics = evaluateFileDiagnostics({
      filePath,
      workspaceRoot: workspaceDir,
      text,
      isSptWorkspace: true,
      index,
      customEntities: sptids.entities,
      ignoredIds: watch.ignoredIds,
      watchedIds: watch.watchedIds,
      workspaceSelfIds,
    });
    if (diagnostics.length > 0) {
      results.push({ filePath, diagnostics });
      totalDiagnostics += diagnostics.length;
    }
  }

  return {
    filesScanned: loadedFiles.length,
    totalDiagnostics,
    results,
  };
}
