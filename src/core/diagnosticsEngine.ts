import { readdirSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { CompactIndex } from './compactIndex.js';
import {
  hasSkippedDirectorySegment,
  isGeneratedSptDataDiffArtifact,
  isSkippedRelativeDir,
  readUtf8FileCapped,
  scanMongoIdOccurrences,
  shouldSkipPathForDiagnostics,
} from './scanner.js';
import {
  extractSelfIdLocationsFromFile,
  extractSelfIdsFromFile,
} from './selfIds.js';
import {
  extractSptIdsKeyLocations,
  isSptIdsFilename,
  loadWorkspaceSptIds,
} from './sptidsLoader.js';
import {
  ENTITY_KIND_LABELS,
  type CompactEntity,
  type EntityLocation,
} from './types.js';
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

export interface WorkspaceScanInputsSnapshot {
  readonly index: unknown;
  readonly customEntities: ReadonlyMap<string, CompactEntity>;
  readonly ignoredIds: ReadonlySet<string>;
  readonly watchedIds: ReadonlySet<string>;
  readonly watchedParents: ReadonlySet<string>;
  readonly locale: string;
  readonly enabledFoldersKey: string;
}

/**
 * Returns true when non-selfId workspace scan inputs changed (index, .sptids*, external mods,
 * mod.watch.jsonc, locale, or diagnostics-enabled SPT folders), false on routine file saves
 * that only refresh workspace self-IDs.
 */
export function hasWorkspaceScanInputsChanged(
  prev: WorkspaceScanInputsSnapshot | null,
  next: WorkspaceScanInputsSnapshot
): boolean {
  if (!prev) {
    return true;
  }
  return (
    prev.index !== next.index ||
    prev.customEntities !== next.customEntities ||
    prev.ignoredIds !== next.ignoredIds ||
    prev.watchedIds !== next.watchedIds ||
    prev.watchedParents !== next.watchedParents ||
    prev.locale !== next.locale ||
    prev.enabledFoldersKey !== next.enabledFoldersKey
  );
}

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

export const MAX_SCAN_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_LOCATIONS_PER_SELF_ID = 20;

export interface WorkspaceSelfIdData {
  selfIds: Set<string>;
  locations: Map<string, EntityLocation[]>;
}

export function appendUniqueEntityLocation(
  target: EntityLocation[],
  loc: EntityLocation,
  maxCount = MAX_LOCATIONS_PER_SELF_ID
): void {
  if (target.length >= maxCount) {
    return;
  }
  const nextPath = normalizeOverrideKey(loc.filePath);
  const duplicate = target.some(
    (existing) =>
      normalizeOverrideKey(existing.filePath) === nextPath &&
      existing.line === loc.line &&
      existing.startCol === loc.startCol
  );
  if (!duplicate) {
    target.push({
      filePath: loc.filePath,
      line: loc.line,
      startCol: loc.startCol,
      endCol: loc.endCol,
    });
  }
}

/**
 * Collects ModDeclaredIds and their exact declaration locations across a workspace directory
 * (skipping build/vendor/test/symlink dirs).
 */
export function collectWorkspaceSelfIdData(
  rootDir: string,
  options: { includeTests?: boolean } = {}
): WorkspaceSelfIdData {
  const selfIds = new Set<string>();
  const locations = new Map<string, EntityLocation[]>();
  const files = discoverScannableWorkspaceFiles(rootDir, {
    ...options,
    includeSptIds: false,
  });
  for (const filePath of files) {
    const text = readUtf8FileCapped(filePath, MAX_SCAN_FILE_BYTES);
    if (text === null || isGeneratedSptDataDiffArtifact(filePath, text)) {
      continue;
    }
    for (const loc of extractSelfIdLocationsFromFile(filePath, text)) {
      selfIds.add(loc.id);
      let list = locations.get(loc.id);
      if (!list) {
        list = [];
        locations.set(loc.id, list);
      }
      appendUniqueEntityLocation(list, loc);
    }
  }
  return { selfIds, locations };
}

/**
 * Collects ModDeclaredIds across a workspace directory (skipping build/vendor/test/symlink dirs).
 */
export function collectWorkspaceSelfIds(
  rootDir: string,
  options: { includeTests?: boolean } = {}
): Set<string> {
  return collectWorkspaceSelfIdData(rootDir, options).selfIds;
}

export function discoverScannableWorkspaceFiles(
  rootDir: string,
  options: {
    includeTests?: boolean;
    includeSptIds?: boolean;
    maxDepth?: number;
    maxFiles?: number;
  } = {}
): string[] {
  const maxDepth = options.maxDepth ?? 32;
  const includeTests = options.includeTests ?? false;
  const includeSptIds = options.includeSptIds ?? true;
  const maxFiles =
    options.maxFiles !== undefined && options.maxFiles > 0
      ? Math.trunc(options.maxFiles)
      : Number.POSITIVE_INFINITY;
  const files: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

  while (stack.length > 0 && files.length < maxFiles) {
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
      if (files.length >= maxFiles) {
        break;
      }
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
      } else if (
        entry.isFile() &&
        (!shouldSkipPathForDiagnostics(fullPath, rootDir) ||
          (includeSptIds &&
            isSptIdsFilename(fullPath) &&
            !hasSkippedDirectorySegment(fullPath, rootDir)))
      ) {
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
  /** Optional upper bound on discovered workspace files (enforced during directory traversal). */
  maxFiles?: number;
  openFileOverrides?: ReadonlyMap<string, string>;
  /** Preferred locale for legacy `.sptids` custom ID files (defaults to `'en'`). */
  preferredLocale?: string;
  /**
   * Optional custom entities from trusted external sources (`extraIdFiles` / `user/mods/`).
   * Kept strictly separate from vanilla `index.hasCatalogId` so `.sptids*` entries overriding
   * external mod IDs never trigger false `sptIdLens.vanillaShadow` warnings.
   */
  externalCustomEntities?: ReadonlyMap<string, CompactEntity>;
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
  truncatedByFileCap: boolean;
  results: WorkspaceScanFileResult[];
} {
  let normalizedOverrides: Map<string, string> | undefined;
  if (options.openFileOverrides && options.openFileOverrides.size > 0) {
    normalizedOverrides = new Map<string, string>();
    for (const [filePath, text] of options.openFileOverrides.entries()) {
      normalizedOverrides.set(normalizeOverrideKey(filePath), text);
    }
  }

  const sptids = loadWorkspaceSptIds(
    workspaceFolders,
    normalizedOverrides,
    options.preferredLocale
  );
  const watch = loadWorkspaceWatchProfiles(workspaceFolders, normalizedOverrides);

  // Merge external custom entities below workspace .sptids (workspace .sptids wins)
  let mergedCustomEntities: ReadonlyMap<string, CompactEntity> = sptids.entities;
  if (options.externalCustomEntities && options.externalCustomEntities.size > 0) {
    const combined = new Map<string, CompactEntity>(options.externalCustomEntities);
    for (const [id, entity] of sptids.entities) {
      combined.set(id, entity);
    }
    mergedCustomEntities = combined;
  }

  const maxFiles =
    options.maxFiles !== undefined && options.maxFiles > 0
      ? Math.trunc(options.maxFiles)
      : undefined;
  let truncatedByFileCap = false;
  const seenPaths = new Set<string>();
  const discovered: Array<{ filePath: string; workspaceRoot: string }> = [];
  for (const folder of workspaceFolders) {
    const remaining = maxFiles !== undefined ? maxFiles - discovered.length : undefined;
    if (remaining !== undefined && remaining <= 0) {
      // Probe 1 file to determine if additional unvisited files exist in remaining folders
      const probe = discoverScannableWorkspaceFiles(folder, {
        includeTests: options.includeTests,
        maxFiles: seenPaths.size + 1,
      });
      if (probe.some((p) => !seenPaths.has(normalizeOverrideKey(p)))) {
        truncatedByFileCap = true;
        break;
      }
      continue;
    }

    const files = discoverScannableWorkspaceFiles(folder, {
      includeTests: options.includeTests,
      maxFiles: remaining !== undefined ? remaining + seenPaths.size + 1 : undefined,
    });
    for (const filePath of files) {
      const key = normalizeOverrideKey(filePath);
      if (seenPaths.has(key)) {
        continue;
      }
      if (maxFiles !== undefined && discovered.length >= maxFiles) {
        truncatedByFileCap = true;
        break;
      }
      seenPaths.add(key);
      discovered.push({ filePath, workspaceRoot: folder });
    }
    if (truncatedByFileCap) {
      break;
    }
  }

  // Pass 1: read files (honoring open dirty overrides) & collect workspace-wide self-IDs
  const loadedFiles: Array<{ filePath: string; workspaceRoot: string; text: string }> = [];
  const workspaceSelfIds = new Set<string>();
  for (const { filePath, workspaceRoot } of discovered) {
    const override = normalizedOverrides?.get(normalizeOverrideKey(filePath));
    const text = override ?? readUtf8FileCapped(filePath, MAX_SCAN_FILE_BYTES);
    if (text === null) {
      continue;
    }
    const isSptIds = isSptIdsFilename(filePath);
    if (!isSptIds && isGeneratedSptDataDiffArtifact(filePath, text)) {
      continue;
    }
    loadedFiles.push({ filePath, workspaceRoot, text });
    if (!isSptIds) {
      for (const id of extractSelfIdsFromFile(filePath, text)) {
        workspaceSelfIds.add(id);
      }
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
      customEntities: mergedCustomEntities,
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
    truncatedByFileCap,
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
  truncatedByFileCap: boolean;
  results: WorkspaceScanFileResult[];
} {
  return scanWorkspaceFoldersForDiagnostics([workspaceDir], index, options);
}
