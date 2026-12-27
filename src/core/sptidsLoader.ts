import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyEdits, modify, type FormattingOptions } from 'jsonc-parser';
import { getNonEmptyString, isRecord, normalizeMongoId, parseJsoncText } from './json.js';
import { ENTITY_KIND_LABELS, type CompactEntity, type EntityKind } from './types.js';

export const SPTIDS_FILENAMES: readonly string[] = [
  '.sptids',
  '.sptids.json',
  '.sptids.jsonc',
];

export const SPTIDS_SCHEMA_URI =
  'https://raw.githubusercontent.com/TerribleTurtle/spt-id-lens/main/schemas/sptids.v1.schema.json';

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

export function loadWorkspaceSptIds(workspaceFolders: readonly string[]): {
  entities: Map<string, CompactEntity>;
  filesLoaded: string[];
  warnings: string[];
} {
  const entities = new Map<string, CompactEntity>();
  const filesLoaded: string[] = [];
  const warnings: string[] = [];

  for (const folder of workspaceFolders) {
    for (const filename of SPTIDS_FILENAMES) {
      const fullPath = join(folder, filename);
      if (!existsSync(fullPath)) {
        continue;
      }
      try {
        const text = readFileSync(fullPath, 'utf8');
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
        $schema: SPTIDS_SCHEMA_URI,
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
