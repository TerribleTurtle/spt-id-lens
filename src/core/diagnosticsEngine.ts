import { readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { CompactIndex } from './compactIndex.js';
import {
  hasSkippedDirectorySegment,
  isGeneratedSptDataDiffArtifact,
  isSkippedRelativeDir,
  scanMongoIdOccurrences,
  shouldSkipPathForDiagnostics,
} from './scanner.js';
import { extractSelfIdsFromFile } from './selfIds.js';
import {
  extractSptIdsKeyLocations,
  isSptIdsFilename,
  loadWorkspaceSptIds,
} from './sptidsLoader.js';
import { ENTITY_KIND_LABELS, type CompactEntity } from './types.js';
import { loadWorkspaceWatchProfiles } from './watchProfile.js';

export const UNKNOWN_ID_DIAGNOSTIC_CODE = 'sptIdLens.unknownId';
export const VANILLA_SHADOW_DIAGNOSTIC_CODE = 'sptIdLens.vanillaShadow';

export interface UnknownIdDiagnostic {
  code: typeof UNKNOWN_ID_DIAGNOSTIC_CODE;
  id: string;
  raw: string;
  line: number;
  startCol: number;
  endCol: number;
  message: string;
}

export interface VanillaShadowDiagnostic {
  code: typeof VANILLA_SHADOW_DIAGNOSTIC_CODE;
  id: string;
  raw: string;
  line: number;
  startCol: number;
  endCol: number;
  message: string;
}

export type FileDiagnostic = UnknownIdDiagnostic | VanillaShadowDiagnostic;

export type CatalogIdLookup = Pick<CompactIndex, 'hasCatalogId'> &
  Partial<Pick<CompactIndex, 'get'>>;

export interface EvaluateDiagnosticsInput {
  filePath: string;
  workspaceRoot?: string;
  text: string;
  isSptWorkspace: boolean;
  index: CatalogIdLookup;
  customEntities?: ReadonlyMap<string, CompactEntity>;
  ignoredIds?: ReadonlySet<string>;
  watchedIds?: ReadonlySet<string>;
  workspaceSelfIds?: ReadonlySet<string>;
}

export interface EvaluateSptIdsShadowInput {
  filePath: string;
  workspaceRoot?: string;
  text: string;
  isSptWorkspace: boolean;
  index: CatalogIdLookup;
}

export function evaluateSptIdsShadowDiagnostics(
  input: EvaluateSptIdsShadowInput
): VanillaShadowDiagnostic[] {
  if (!input.isSptWorkspace) {
    return [];
  }
  if (!isSptIdsFilename(input.filePath)) {
    return [];
  }
  if (hasSkippedDirectorySegment(input.filePath, input.workspaceRoot)) {
    return [];
  }

  const locations = extractSptIdsKeyLocations(input.text);
  if (locations.length === 0) {
    return [];
  }

  const diagnostics: VanillaShadowDiagnostic[] = [];
  for (const loc of locations) {
    if (!input.index.hasCatalogId(loc.id)) {
      continue;
    }
    const entity = input.index.get?.(loc.id);
    const message = entity
      ? `ID "${loc.raw}" shadows vanilla SPT ${ENTITY_KIND_LABELS[entity.kind] ?? entity.kind} "${entity.name}". Vanilla database entries take precedence over .sptids.`
      : `ID "${loc.raw}" shadows a vanilla SPT catalog ID. Vanilla database entries take precedence over .sptids.`;

    diagnostics.push({
      code: VANILLA_SHADOW_DIAGNOSTIC_CODE,
      id: loc.id,
      raw: loc.raw,
      line: loc.line,
      startCol: loc.startCol,
      endCol: loc.endCol,
      message,
    });
  }

  return diagnostics;
}

export function evaluateFileDiagnostics(
  input: EvaluateDiagnosticsInput
): FileDiagnostic[] {
  if (!input.isSptWorkspace) {
    return [];
  }
  if (isSptIdsFilename(input.filePath)) {
    return evaluateSptIdsShadowDiagnostics({
      filePath: input.filePath,
      workspaceRoot: input.workspaceRoot,
      text: input.text,
      isSptWorkspace: input.isSptWorkspace,
      index: input.index,
    });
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
  diagnostics: FileDiagnostic[];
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

function normalizeOverrideKey(filePath: string): string {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

export interface WorkspaceScanOptions {
  includeTests?: boolean;
  openFileOverrides?: ReadonlyMap<string, string>;
}

/**
 * Full workspace diagnostic scan across one or more workspace folders
 * (mirrors spt-data-diff mod scan semantics while honoring optional unsaved open buffers).
 */
export function scanWorkspaceFoldersForDiagnostics(
  workspaceFolders: readonly string[],
  index: CatalogIdLookup,
  options: WorkspaceScanOptions = {}
): {
  filesScanned: number;
  totalDiagnostics: number;
  results: WorkspaceScanFileResult[];
} {
  let normalizedOverrides: Map<string, string> | undefined;
  if (options.openFileOverrides && options.openFileOverrides.size > 0) {
    normalizedOverrides = new Map<string, string>();
    for (const [filePath, text] of options.openFileOverrides.entries()) {
      normalizedOverrides.set(normalizeOverrideKey(filePath), text);
    }
  }

  const sptids = loadWorkspaceSptIds(workspaceFolders, normalizedOverrides);
  const watch = loadWorkspaceWatchProfiles(workspaceFolders, normalizedOverrides);

  const seenPaths = new Set<string>();
  const discovered: Array<{ filePath: string; workspaceRoot: string }> = [];
  for (const folder of workspaceFolders) {
    const files = discoverScannableWorkspaceFiles(folder, options);
    for (const filePath of files) {
      const key = normalizeOverrideKey(filePath);
      if (seenPaths.has(key)) {
        continue;
      }
      seenPaths.add(key);
      discovered.push({ filePath, workspaceRoot: folder });
    }
  }

  // Pass 1: read files (honoring open dirty overrides) & collect workspace-wide self-IDs
  const loadedFiles: Array<{ filePath: string; workspaceRoot: string; text: string }> = [];
  const workspaceSelfIds = new Set<string>();
  for (const { filePath, workspaceRoot } of discovered) {
    try {
      const override = normalizedOverrides?.get(normalizeOverrideKey(filePath));
      const text = override ?? readFileSync(filePath, 'utf8');
      if (isGeneratedSptDataDiffArtifact(filePath, text)) {
        continue;
      }
      loadedFiles.push({ filePath, workspaceRoot, text });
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
  for (const { filePath, workspaceRoot, text } of loadedFiles) {
    const diagnostics = evaluateFileDiagnostics({
      filePath,
      workspaceRoot,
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

/**
 * Full workspace diagnostic scan (mirrors spt-data-diff mod scan semantics).
 */
export function scanWorkspaceForDiagnostics(
  workspaceDir: string,
  index: CatalogIdLookup,
  options: WorkspaceScanOptions = {}
): {
  filesScanned: number;
  totalDiagnostics: number;
  results: WorkspaceScanFileResult[];
} {
  return scanWorkspaceFoldersForDiagnostics([workspaceDir], index, options);
}
