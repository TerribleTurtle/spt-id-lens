import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  applyEdits,
  modify,
  parseTree,
  type FormattingOptions,
  type Node as JsoncNode,
  type ParseError,
} from 'jsonc-parser';
import {
  buildLineStarts,
  getNonEmptyString,
  isRecord,
  normalizeMongoId,
  offsetToLineCol,
  parseJsoncText,
  stripBom,
  type JsonRecord,
} from './json.js';
import {
  isRegularNonSymlinkFileInsideRoot,
  isSkippedRelativeDir,
  readUtf8FileCapped,
  resolveNearestWorkspaceConfigFile,
} from './scanner.js';
import {
  isValidEntityKind,
  type CompactEntity,
  type EntityKind,
  type EntityLocation,
} from './types.js';

const MAX_CONFIG_FILE_BYTES = 2 * 1024 * 1024;

const LOCALE_KEY_RE = /^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,4})?$/;
const SUFFIX_KEY_RE = /^([0-9a-fA-F]{24}) (Name|ShortName|Description)$/i;

const LEGACY_TYPE_TO_KIND: ReadonlyMap<string, EntityKind> = new Map<string, EntityKind>([
  ['item', 'item'],
  ['ammo', 'item'],
  ['currency', 'item'],
  ['questitem', 'item'],
  ['quest', 'quest'],
  ['trader', 'trader'],
  ['location', 'location'],
  ['customization', 'customization'],
  ['achievement', 'achievement'],
  ['node', 'node'],
]);

const LEGACY_PASCAL_KEYS: readonly string[] = [
  'Name',
  'ShortName',
  'Description',
  'Type',
  'Parent',
  'ParentID',
];

export const SPTIDS_FILENAMES: readonly string[] = [
  '.sptids',
  '.sptids.json',
  '.sptids.jsonc',
];

export interface SptIdsKeyLocation {
  id: string;
  raw: string;
  line: number;
  startCol: number;
  endCol: number;
}

export function isSptIdsFilename(filePath: string): boolean {
  const fileName = basename(filePath.replace(/\\/g, '/')).toLowerCase();
  return SPTIDS_FILENAMES.includes(fileName);
}

function isLocaleKey(key: string): boolean {
  return LOCALE_KEY_RE.test(key);
}

function parseSuffixKey(key: string): { id: string; rawId: string; field: 'name' | 'shortName' | 'description' } | null {
  const match = SUFFIX_KEY_RE.exec(key);
  if (!match || !match[1] || !match[2]) {
    return null;
  }
  const lowerField = match[2].toLowerCase();
  const field =
    lowerField === 'name'
      ? 'name'
      : lowerField === 'shortname'
        ? 'shortName'
        : 'description';
  return {
    id: match[1].toLowerCase(),
    rawId: match[1],
    field,
  };
}

function getLocalePriorityRank(localeKey: string, preferredLocale: string): number {
  const lower = localeKey.toLowerCase();
  const pref = preferredLocale.trim().toLowerCase() || 'en';
  if (lower === pref) {
    return 0;
  }
  if (lower === 'en') {
    return 1;
  }
  return 2;
}

function sortLocaleKeysByPriority(keys: readonly string[], preferredLocale: string): string[] {
  return keys
    .map((key, idx) => ({ key, idx, rank: getLocalePriorityRank(key, preferredLocale) }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.idx - b.idx))
    .map((item) => item.key);
}

function buildKeyNodeLocation(
  clean: string,
  lineStarts: readonly number[],
  keyNode: JsoncNode,
  id: string,
  rawId: string
): SptIdsKeyLocation | null {
  const tokenText = clean.slice(keyNode.offset, keyNode.offset + keyNode.length);
  const hasQuotes = tokenText.length >= 2 && tokenText.startsWith('"') && tokenText.endsWith('"');
  const startOffset = hasQuotes ? keyNode.offset + 1 : keyNode.offset;
  const endOffset = startOffset + rawId.length;
  const start = offsetToLineCol(lineStarts, startOffset);
  const end = offsetToLineCol(lineStarts, endOffset);
  if (start.line !== end.line) {
    return null;
  }
  return {
    id,
    raw: rawId,
    line: start.line,
    startCol: start.col,
    endCol: end.col,
  };
}

function collectLocationsFromObjectNode(
  clean: string,
  lineStarts: readonly number[],
  objNode: JsoncNode
): SptIdsKeyLocation[] {
  if (objNode.type !== 'object' || !objNode.children) {
    return [];
  }
  const primary: SptIdsKeyLocation[] = [];
  const secondary: SptIdsKeyLocation[] = [];

  for (const prop of objNode.children) {
    if (prop.type !== 'property' || !prop.children || prop.children.length === 0) {
      continue;
    }
    const keyNode = prop.children[0];
    if (!keyNode || keyNode.type !== 'string' || typeof keyNode.value !== 'string') {
      continue;
    }
    if (keyNode.value === '$schema' || keyNode.value === 'schemaVersion') {
      continue;
    }

    const directId = normalizeMongoId(keyNode.value);
    if (directId) {
      const loc = buildKeyNodeLocation(clean, lineStarts, keyNode, directId, keyNode.value);
      if (loc) {
        primary.push(loc);
      }
      continue;
    }

    const suffix = parseSuffixKey(keyNode.value);
    if (suffix) {
      const loc = buildKeyNodeLocation(clean, lineStarts, keyNode, suffix.id, suffix.rawId);
      if (loc) {
        if (suffix.field === 'name') {
          primary.push(loc);
        } else {
          secondary.push(loc);
        }
      }
    }
  }

  return [...primary, ...secondary];
}

/**
 * Extracts exact 0-based line/column positions for all 24-hex MongoId entry keys
 * in a `.sptids*` JSON/JSONC document (including legacy nested locale blocks and
 * `<id> Name`/`<id> ShortName`/`<id> Description` suffix keys), ordered by locale
 * priority (`preferredLocale` -> `en` -> document order) with `Name` before suffixes.
 */
export function extractSptIdsKeyLocations(
  text: string,
  preferredLocale = 'en'
): SptIdsKeyLocation[] {
  const clean = stripBom(text);
  const errors: ParseError[] = [];
  const root = parseTree(clean, errors, { allowTrailingComma: true });
  if (!root || root.type !== 'object' || !root.children) {
    return [];
  }

  const lineStarts = buildLineStarts(clean);
  const hasSchemaVersion = root.children.some(
    (prop) =>
      prop.type === 'property' &&
      prop.children?.[0]?.type === 'string' &&
      prop.children[0].value === 'schemaVersion'
  );

  const locations = collectLocationsFromObjectNode(clean, lineStarts, root);

  if (!hasSchemaVersion) {
    const localeBlocks: Array<{ localeKey: string; objNode: JsoncNode; idx: number }> = [];
    root.children.forEach((prop, idx) => {
      if (prop.type !== 'property' || !prop.children || prop.children.length < 2) {
        return;
      }
      const keyNode = prop.children[0];
      const valNode = prop.children[1];
      if (
        !keyNode ||
        keyNode.type !== 'string' ||
        typeof keyNode.value !== 'string' ||
        !valNode ||
        valNode.type !== 'object'
      ) {
        return;
      }
      if (keyNode.value === '$schema' || keyNode.value === 'schemaVersion') {
        return;
      }
      if (normalizeMongoId(keyNode.value) || parseSuffixKey(keyNode.value)) {
        return;
      }
      if (isLocaleKey(keyNode.value)) {
        localeBlocks.push({ localeKey: keyNode.value, objNode: valNode, idx });
      }
    });

    localeBlocks.sort((a, b) => {
      const rankA = getLocalePriorityRank(a.localeKey, preferredLocale);
      const rankB = getLocalePriorityRank(b.localeKey, preferredLocale);
      return rankA !== rankB ? rankA - rankB : a.idx - b.idx;
    });

    for (const block of localeBlocks) {
      locations.push(...collectLocationsFromObjectNode(clean, lineStarts, block.objNode));
    }
  }

  return locations;
}

function isNestedLocaleMap(obj: JsonRecord): boolean {
  if (getNonEmptyString(obj, 'name') || getNonEmptyString(obj, 'Name')) {
    return false;
  }
  let hasLocaleEntry = false;
  for (const [k, v] of Object.entries(obj)) {
    if (!isLocaleKey(k)) {
      return false;
    }
    if (isRecord(v) || (typeof v === 'string' && v.trim().length > 0)) {
      hasLocaleEntry = true;
    } else {
      return false;
    }
  }
  return hasLocaleEntry;
}

/**
 * Returns true if the document uses a legacy SPT ID Highlighter `.sptids` shape
 * (nested locale-outer blocks, per-ID locale maps, `<id> Name` suffix keys, or
 * PascalCase entity objects without `schemaVersion`).
 */
export function isLegacySptIdsText(text: string): boolean {
  let parsed: unknown;
  try {
    parsed = parseJsoncText(text, '.sptids');
  } catch {
    return false;
  }
  if (!isRecord(parsed)) {
    return false;
  }
  if (Object.hasOwn(parsed, 'schemaVersion')) {
    return false;
  }

  for (const [key, value] of Object.entries(parsed)) {
    if (key === '$schema') {
      continue;
    }
    if (parseSuffixKey(key)) {
      return true;
    }
    const id = normalizeMongoId(key);
    if (id) {
      if (isRecord(value)) {
        if (isNestedLocaleMap(value)) {
          return true;
        }
        if (
          !Object.hasOwn(value, 'name') &&
          LEGACY_PASCAL_KEYS.some((legacyKey) => Object.hasOwn(value, legacyKey))
        ) {
          return true;
        }
      }
      continue;
    }
    if (isLocaleKey(key) && isRecord(value)) {
      return true;
    }
  }

  return false;
}

function parseEntityRecord(id: string, value: JsonRecord): CompactEntity | null {
  const name = getNonEmptyString(value, 'name') ?? getNonEmptyString(value, 'Name');
  if (!name) {
    return null;
  }
  const shortName =
    getNonEmptyString(value, 'shortName') ?? getNonEmptyString(value, 'ShortName');
  const description =
    getNonEmptyString(value, 'description') ?? getNonEmptyString(value, 'Description');
  const rawKind =
    getNonEmptyString(value, 'kind') ??
    getNonEmptyString(value, 'Type') ??
    getNonEmptyString(value, 'type');

  let kind: EntityKind = 'custom';
  const meta: Record<string, string | number | boolean> = {};
  if (rawKind) {
    if (isValidEntityKind(rawKind)) {
      kind = rawKind;
    } else {
      const mapped = LEGACY_TYPE_TO_KIND.get(rawKind.toLowerCase());
      if (mapped) {
        kind = mapped;
      } else {
        meta['Category'] = rawKind;
      }
    }
  }

  const parentId = normalizeMongoId(value['ParentID'] ?? value['parentId']) ?? undefined;
  const parentName =
    getNonEmptyString(value, 'Parent') ?? getNonEmptyString(value, 'parentName');

  return {
    id,
    kind,
    name,
    shortName: shortName && shortName !== name ? shortName : undefined,
    description,
    parentId,
    parentName,
    source: 'sptids',
    meta: Object.keys(meta).length > 0 ? meta : undefined,
  };
}

function parseIdValueEntry(
  id: string,
  value: unknown,
  preferredLocale: string
): CompactEntity | null {
  if (typeof value === 'string') {
    const name = value.trim();
    return name.length > 0
      ? { id, kind: 'custom', name, source: 'sptids' }
      : null;
  }

  if (!isRecord(value)) {
    return null;
  }

  // Direct modern or PascalCase object entry
  const direct = parseEntityRecord(id, value);
  if (direct) {
    return direct;
  }

  // Legacy per-ID locale map: { "<id>": { "en": { "Name": "..." }, "fr": { ... } } }
  if (isNestedLocaleMap(value)) {
    const orderedLocales = sortLocaleKeysByPriority(Object.keys(value), preferredLocale);
    for (const locKey of orderedLocales) {
      const locVal = value[locKey];
      if (typeof locVal === 'string') {
        const name = locVal.trim();
        if (name.length > 0) {
          return { id, kind: 'custom', name, source: 'sptids' };
        }
      } else if (isRecord(locVal)) {
        const entity = parseEntityRecord(id, locVal);
        if (entity) {
          return entity;
        }
      }
    }
  }

  return null;
}

function parseFlatEntriesObject(
  obj: JsonRecord,
  preferredLocale: string
): Map<string, CompactEntity> {
  const map = new Map<string, CompactEntity>();
  const suffixAccum = new Map<
    string,
    { name?: string; shortName?: string; description?: string }
  >();

  for (const [key, value] of Object.entries(obj)) {
    if (key === '$schema' || key === 'schemaVersion') {
      continue;
    }

    const suffix = parseSuffixKey(key);
    if (suffix && typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        let bucket = suffixAccum.get(suffix.id);
        if (!bucket) {
          bucket = {};
          suffixAccum.set(suffix.id, bucket);
        }
        bucket[suffix.field] = trimmed;
      }
      continue;
    }

    const id = normalizeMongoId(key);
    if (!id) {
      continue;
    }

    const entity = parseIdValueEntry(id, value, preferredLocale);
    if (entity) {
      map.set(id, entity);
    }
  }

  for (const [id, parts] of suffixAccum.entries()) {
    if (map.has(id)) {
      continue;
    }
    const name = parts.name ?? parts.shortName;
    if (!name) {
      continue;
    }
    map.set(id, {
      id,
      kind: 'custom',
      name,
      shortName: parts.shortName && parts.shortName !== name ? parts.shortName : undefined,
      description: parts.description,
      source: 'sptids',
    });
  }

  return map;
}

const DEFAULT_FORMATTING: FormattingOptions = {
  tabSize: 2,
  insertSpaces: true,
  eol: '\n',
};

export function parseSptIdsText(
  text: string,
  sourceLabel = '.sptids.jsonc',
  preferredLocale = 'en'
): Map<string, CompactEntity> {
  const parsed = parseJsoncText(text, sourceLabel);
  if (!isRecord(parsed)) {
    return new Map<string, CompactEntity>();
  }

  const map = new Map<string, CompactEntity>();
  const hasSchemaVersion = Object.hasOwn(parsed, 'schemaVersion');

  // Legacy locale-outer blocks (merged lowest-priority first so preferredLocale > en > first locale)
  if (!hasSchemaVersion) {
    const localeKeys = Object.keys(parsed).filter(
      (k) =>
        k !== '$schema' &&
        !normalizeMongoId(k) &&
        !parseSuffixKey(k) &&
        isLocaleKey(k) &&
        isRecord(parsed[k])
    );
    if (localeKeys.length > 0) {
      const orderedHighFirst = sortLocaleKeysByPriority(localeKeys, preferredLocale);
      for (let i = orderedHighFirst.length - 1; i >= 0; i--) {
        const locKey = orderedHighFirst[i]!;
        const block = parsed[locKey];
        if (!isRecord(block)) {
          continue;
        }
        for (const [id, entity] of parseFlatEntriesObject(block, preferredLocale)) {
          map.set(id, entity);
        }
      }
    }
  }

  // Root-level v1 / ID-outer / suffix entries
  for (const [id, entity] of parseFlatEntriesObject(parsed, preferredLocale)) {
    map.set(id, entity);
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
  // and .sptids.jsonc loads after .sptids at the same depth.
  found.sort((a, b) => (b.depth !== a.depth ? b.depth - a.depth : a.path.localeCompare(b.path)));
  return found.map((f) => f.path);
}

export function loadWorkspaceSptIds(
  workspaceFolders: readonly string[],
  openFileOverrides?: ReadonlyMap<string, string>,
  preferredLocale = 'en'
): {
  entities: Map<string, CompactEntity>;
  locations: Map<string, EntityLocation>;
  filesLoaded: string[];
  warnings: string[];
} {
  const entities = new Map<string, CompactEntity>();
  const locations = new Map<string, EntityLocation>();
  const filesLoaded: string[] = [];
  const warnings: string[] = [];

  for (const folder of workspaceFolders) {
    const discovered = discoverSptIdsFilesInFolder(folder, 2);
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
        const parsed = parseSptIdsText(text, fullPath, preferredLocale);
        for (const [id, entity] of parsed) {
          entities.set(id, entity);
        }
        const seenLocsInFile = new Set<string>();
        for (const loc of extractSptIdsKeyLocations(text, preferredLocale)) {
          if (parsed.has(loc.id) && !seenLocsInFile.has(loc.id)) {
            seenLocsInFile.add(loc.id);
            locations.set(loc.id, {
              filePath: fullPath,
              line: loc.line,
              startCol: loc.startCol,
              endCol: loc.endCol,
            });
          }
        }
        filesLoaded.push(fullPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to load ${fullPath}: ${msg}`);
      }
    }
  }

  return { entities, locations, filesLoaded, warnings };
}

export function findPreferredSptIdsFile(workspaceFolder: string): string {
  for (const filename of SPTIDS_FILENAMES) {
    const candidate = join(workspaceFolder, filename);
    if (isRegularNonSymlinkFileInsideRoot(candidate, workspaceFolder)) {
      return candidate;
    }
  }
  return join(workspaceFolder, '.sptids.jsonc');
}

/**
 * Routes writes away from a legacy nested `.sptids` file to a sibling `.sptids.jsonc`
 * so legacy files are never mutated into hybrid JSON.
 */
export function resolveWritableSptIdsTarget(
  candidatePath: string,
  candidateText?: string | null
): string {
  const text =
    candidateText !== undefined
      ? candidateText
      : readUtf8FileCapped(candidatePath, MAX_CONFIG_FILE_BYTES);
  if (text !== null && isLegacySptIdsText(text)) {
    return join(dirname(candidatePath), '.sptids.jsonc');
  }
  return candidatePath;
}

export function resolveTargetSptIdsFile(
  workspaceFolder: string,
  documentPath?: string,
  loadedFiles: readonly string[] = [],
  openFileOverrides?: ReadonlyMap<string, string>
): string {
  const candidate = resolveNearestWorkspaceConfigFile({
    workspaceFolder,
    filenames: SPTIDS_FILENAMES,
    defaultFilename: '.sptids.jsonc',
    documentPath,
    loadedFiles,
  });
  const overrideKey = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const overrideText = openFileOverrides?.get(overrideKey);
  return resolveWritableSptIdsTarget(candidate, overrideText);
}

/**
 * Comment-safely adds or updates a custom ID entry in `.sptids.jsonc` using jsonc-parser.
 * Refuses to corrupt legacy nested `.sptids` documents into hybrid JSON.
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

  if (isLegacySptIdsText(existingText)) {
    throw new Error(
      'Cannot write v1 entries into a legacy .sptids file; route writes to sibling .sptids.jsonc instead.'
    );
  }

  const edits = modify(existingText, [id], cleanLabel, {
    formattingOptions: DEFAULT_FORMATTING,
  });
  return applyEdits(existingText, edits);
}
