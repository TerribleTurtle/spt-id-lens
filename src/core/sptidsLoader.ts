import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { applyEdits, modify, type FormattingOptions } from 'jsonc-parser';
import { getNonEmptyString, isRecord, normalizeMongoId, parseJsoncText } from './json.js';
import { isSkippedRelativeDir, resolveNearestWorkspaceConfigFile } from './scanner.js';
import { ENTITY_KIND_LABELS, type CompactEntity, type EntityKind } from './types.js';

export const SPTIDS_FILENAMES: readonly string[] = [
  '.sptids',
  '.sptids.json',
  '.sptids.jsonc',
];

const DEFAULT_FORMATTING: FormattingOptions = {
  tabSize: 2,
  insertSpaces: true,
  eol: '\n',
};

function isKnownEntityKind(value: string): value is EntityKind {
  return value in ENTITY_KIND_LABELS;
}

export function parseSptIdsText(text: string, sourceLabel = '.sptids.jsonc'): Map<string, CompactEntity> {
  const map = new Map<string, CompactEntity>();
  const parsed = parseJsoncText(text, sourceLabel);
  if (!isRecord(parsed)) {
    return map;
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (key === '$schema' || key === 'schemaVersion') {
      continue;
    }
    const id = normalizeMongoId(key);
    if (!id) {
      continue;
    }

    if (typeof value === 'string') {
      const name = value.trim();
      if (name.length > 0) {
        map.set(id, {
          id,
          kind: 'custom',
          name,
          source: 'sptids',
        });
      }
      continue;
    }

    if (isRecord(value)) {
      const name = getNonEmptyString(value, 'name');
      if (!name) {
        continue;
      }
      const shortName = getNonEmptyString(value, 'shortName');
      const description = getNonEmptyString(value, 'description');
      const rawKind = getNonEmptyString(value, 'kind');
      const kind: EntityKind = rawKind && isKnownEntityKind(rawKind) ? rawKind : 'custom';
      const meta: Record<string, string | number | boolean> = {};
      if (rawKind && !isKnownEntityKind(rawKind)) {
        meta['Category'] = rawKind;
      }
      map.set(id, {
        id,
        kind,
        name,
        shortName: shortName !== name ? shortName : undefined,
        description,
        source: 'sptids',
        meta: Object.keys(meta).length > 0 ? meta : undefined,
      });
    }
  }

  return map;
}

function discoverSptIdsFilesInFolder(root: string, maxDepth = 2): string[] {
  const found: Array<{ depth: number; path: string }> = [];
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
      } else if (entry.isFile() && SPTIDS_FILENAMES.includes(entry.name.toLowerCase())) {
        found.push({ depth: current.depth, path: fullPath });
      }
    }
  }

  // Deepest first so root-level .sptids overrides nested ones deterministically
  found.sort((a, b) => (b.depth !== a.depth ? b.depth - a.depth : a.path.localeCompare(b.path)));
  return found.map((f) => f.path);
}

export function loadWorkspaceSptIds(
  workspaceFolders: readonly string[],
  openFileOverrides?: ReadonlyMap<string, string>
): {
  entities: Map<string, CompactEntity>;
  filesLoaded: string[];
  warnings: string[];
} {
  const entities = new Map<string, CompactEntity>();
  const filesLoaded: string[] = [];
  const warnings: string[] = [];

  for (const folder of workspaceFolders) {
    const discovered = discoverSptIdsFilesInFolder(folder, 2);
    for (const fullPath of discovered) {
      try {
        const overrideKey =
          process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
        const text = openFileOverrides?.get(overrideKey) ?? readFileSync(fullPath, 'utf8');
        const parsed = parseSptIdsText(text, fullPath);
        for (const [id, entity] of parsed) {
          entities.set(id, entity);
        }
        filesLoaded.push(fullPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to load ${fullPath}: ${msg}`);
      }
    }
  }

  return { entities, filesLoaded, warnings };
}

export function findPreferredSptIdsFile(workspaceFolder: string): string {
  for (const filename of SPTIDS_FILENAMES) {
    const candidate = join(workspaceFolder, filename);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return join(workspaceFolder, '.sptids.jsonc');
}

export function resolveTargetSptIdsFile(
  workspaceFolder: string,
  documentPath?: string,
  loadedFiles: readonly string[] = []
): string {
  return resolveNearestWorkspaceConfigFile({
    workspaceFolder,
    filenames: SPTIDS_FILENAMES,
    defaultFilename: '.sptids.jsonc',
    documentPath,
    loadedFiles,
  });
}

/**
 * Comment-safely adds or updates a custom ID entry in `.sptids.jsonc` using jsonc-parser.
 */
export function upsertSptIdsEntry(
  existingText: string | null,
  rawId: string,
  label: string
): string {
  const id = normalizeMongoId(rawId);
  if (!id) {
    throw new Error(`Invalid 24-hex MongoId: ${rawId}`);
  }
  const cleanLabel = label.trim() || `Custom ID ${id.slice(0, 8)}`;

  if (existingText === null || existingText.trim().length === 0) {
    return `${JSON.stringify(
      {
        schemaVersion: 1,
        [id]: cleanLabel,
      },
      null,
      2
    )}\n`;
  }

  const edits = modify(existingText, [id], cleanLabel, {
    formattingOptions: DEFAULT_FORMATTING,
  });
  return applyEdits(existingText, edits);
}
