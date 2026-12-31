import { basename, dirname, join } from 'node:path';
import {
  applyEdits,
  modify,
  parseTree,
  type Edit as JsoncEdit,
  type FormattingOptions,
  type Node as JsoncNode,
  type ParseError,
} from 'jsonc-parser';
import {
  normalizePathKey,
  readUtf8FileCapped,
  resolveNearestWorkspaceConfigFile,
  walkWorkspaceFiles,
} from './fsSecurity.js';
import {
  buildLineStarts,
  getJsoncStringSpan,
  getNonEmptyString,
  isRecord,
  normalizeMongoId,
  parseJsoncText,
  stripBom,
  type JsonRecord,
} from './json.js';
import { stripCommentsPreservingPositions } from './scanner.js';
import {
  isValidEntityKind,
  type CompactEntity,
  type EntityKind,
  type EntityLocation,
} from './types.js';

export const MAX_SPTIDS_FILE_BYTES = 10 * 1024 * 1024;
const MAX_SPTIDS_FILE_MB = Math.round(MAX_SPTIDS_FILE_BYTES / (1024 * 1024));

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
  const span = getJsoncStringSpan(clean, lineStarts, keyNode, rawId.length);
  if (!span) {
    return null;
  }
  return {
    id,
    raw: rawId,
    line: span.line,
    startCol: span.startCol,
    endCol: span.endCol,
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
  const found = walkWorkspaceFiles(root, {
    maxDepth,
    matchFile: (name) => SPTIDS_FILENAMES.includes(name.toLowerCase()),
  });

  // Deepest first so root-level .sptids overrides nested ones deterministically
  // and .sptids.jsonc loads after .sptids at the same depth.
  found.sort((a, b) =>
    b.depth !== a.depth ? b.depth - a.depth : a.filePath.localeCompare(b.filePath)
  );
  return found.map((f) => f.filePath);
}

export interface LoadSptIdsFileIntoOptions {
  filePath: string;
  textOverride?: string;
  preferredLocale?: string;
  entities: Map<string, CompactEntity>;
  locations: Map<string, EntityLocation>;
  filesLoaded: string[];
  warnings: string[];
  skipWarning?: string;
  errorPrefix?: string;
}

/**
 * Reads (or uses `textOverride`), parses, and records entities + exact key locations
 * from a single `.sptids*` file into the caller's accumulator maps.
 */
export function loadSptIdsFileInto(options: LoadSptIdsFileIntoOptions): boolean {
  const preferredLocale = options.preferredLocale ?? 'en';
  const text =
    options.textOverride !== undefined
      ? Buffer.byteLength(options.textOverride, 'utf8') <= MAX_SPTIDS_FILE_BYTES
        ? options.textOverride
        : null
      : readUtf8FileCapped(options.filePath, MAX_SPTIDS_FILE_BYTES);
  if (text === null) {
    if (options.skipWarning) {
      options.warnings.push(options.skipWarning);
    }
    return false;
  }
  try {
    const parsed = parseSptIdsText(text, options.filePath, preferredLocale);
    for (const [id, entity] of parsed) {
      options.entities.set(id, entity);
    }
    const seenLocsInFile = new Set<string>();
    for (const loc of extractSptIdsKeyLocations(text, preferredLocale)) {
      if (parsed.has(loc.id) && !seenLocsInFile.has(loc.id)) {
        seenLocsInFile.add(loc.id);
        options.locations.set(loc.id, {
          filePath: options.filePath,
          line: loc.line,
          startCol: loc.startCol,
          endCol: loc.endCol,
        });
      }
    }
    options.filesLoaded.push(options.filePath);
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const prefix = options.errorPrefix ?? `Failed to load ${options.filePath}`;
    options.warnings.push(`${prefix}: ${msg}`);
    return false;
  }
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
      const overrideKey = normalizePathKey(fullPath);
      loadSptIdsFileInto({
        filePath: fullPath,
        textOverride: openFileOverrides?.get(overrideKey),
        preferredLocale,
        entities,
        locations,
        filesLoaded,
        warnings,
        skipWarning: `Skipped ${fullPath}: file is a symlink, unreadable, or exceeds ${MAX_SPTIDS_FILE_MB} MB.`,
      });
    }
  }

  return { entities, locations, filesLoaded, warnings };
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
      : readUtf8FileCapped(candidatePath, MAX_SPTIDS_FILE_BYTES);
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
  const overrideKey = normalizePathKey(candidate);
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

export const CLONED_FROM_META_KEY = 'Cloned From';

const MAX_CLONE_RESOLUTION_HOPS = 8;

export interface ExportModSptIdsInput {
  existingText: string | null;
  extracted: ReadonlyMap<string, CompactEntity>;
  vanillaCatalogHasId?: (id: string) => boolean;
  /** Optional vanilla entity lookup used to resolve omitted `parentId` from WTT `itemTplToClone`. */
  resolveVanillaEntity?: (id: string) => Pick<CompactEntity, 'id' | 'kind' | 'parentId'> | undefined;
  overwriteExisting?: boolean;
}

export interface ExportModSptIdsResult {
  text: string;
  addedCount: number;
  updatedCount: number;
  skippedExistingCount: number;
  skippedVanillaCount: number;
}

type SptIdsSchemaObjectValue = {
  name: string;
  shortName?: string;
  kind?: EntityKind;
  parentId?: string;
  description?: string;
};

function getClonedTemplateId(entity: CompactEntity): string | undefined {
  const raw = entity.meta?.[CLONED_FROM_META_KEY] ?? entity.meta?.['itemTplToClone'];
  return typeof raw === 'string' ? normalizeMongoId(raw) ?? undefined : undefined;
}

function resolveExportParentId(
  entity: CompactEntity,
  normalizedId: string,
  extractedByNormId: ReadonlyMap<string, CompactEntity>,
  resolveVanillaEntity?: (id: string) => Pick<CompactEntity, 'id' | 'kind' | 'parentId'> | undefined
): string | undefined {
  const explicit = normalizeMongoId(entity.parentId);
  if (explicit && explicit !== normalizedId) {
    return explicit;
  }

  let currentCloneId = getClonedTemplateId(entity);
  if (!currentCloneId) {
    return undefined;
  }

  const visited = new Set<string>([normalizedId]);
  for (let hop = 0; hop < MAX_CLONE_RESOLUTION_HOPS && currentCloneId; hop++) {
    if (visited.has(currentCloneId)) {
      break;
    }
    visited.add(currentCloneId);

    const vanilla = resolveVanillaEntity?.(currentCloneId);
    if (vanilla) {
      const vanillaParent = normalizeMongoId(vanilla.parentId);
      return vanillaParent && vanillaParent !== normalizedId ? vanillaParent : undefined;
    }

    const customBase = extractedByNormId.get(currentCloneId);
    if (!customBase) {
      break;
    }
    const baseExplicit = normalizeMongoId(customBase.parentId);
    if (baseExplicit && baseExplicit !== normalizedId) {
      return baseExplicit;
    }
    currentCloneId = getClonedTemplateId(customBase);
  }

  return undefined;
}

function toSptIdsSchemaValue(
  entity: CompactEntity,
  resolvedParentId?: string
): string | SptIdsSchemaObjectValue {
  const cleanId = normalizeMongoId(entity.id);
  const cleanName = entity.name.trim() || `Custom ID ${entity.id.slice(0, 8)}`;
  const cleanShort =
    entity.shortName && entity.shortName.trim().length > 0 && entity.shortName.trim() !== cleanName
      ? entity.shortName.trim()
      : undefined;
  const cleanDesc =
    entity.description && entity.description.trim().length > 0
      ? entity.description.trim()
      : undefined;
  const validKind =
    entity.kind !== 'custom' && isValidEntityKind(entity.kind) ? entity.kind : undefined;
  const candidateParent = normalizeMongoId(resolvedParentId ?? entity.parentId);
  const cleanParentId =
    candidateParent && candidateParent !== cleanId ? candidateParent : undefined;

  if (!cleanShort && !cleanDesc && !validKind && !cleanParentId) {
    return cleanName;
  }

  const obj: SptIdsSchemaObjectValue = {
    name: cleanName,
  };
  if (cleanShort) {
    obj.shortName = cleanShort;
  }
  if (validKind) {
    obj.kind = validKind;
  }
  if (cleanParentId) {
    obj.parentId = cleanParentId;
  }
  if (cleanDesc) {
    obj.description = cleanDesc;
  }
  return obj;
}

function appendBatchEntriesToJsoncRoot(
  text: string,
  additions: ReadonlyArray<{ key: string; value: string | SptIdsSchemaObjectValue }>
): string | null {
  if (additions.length === 0) {
    return text;
  }
  const clean = stripBom(text);
  const bomOffset = text.length - clean.length;
  const errors: ParseError[] = [];
  const root = parseTree(clean, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (!root || errors.length > 0 || root.type !== 'object') {
    return null;
  }

  const closeBraceAt = bomOffset + root.offset + root.length - 1;
  if (text.charAt(closeBraceAt) !== '}') {
    return null;
  }

  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indent = '  ';
  const block = additions
    .map(({ key, value }) => {
      const serialized = JSON.stringify(value, null, 2).replace(/\n/g, `${eol}${indent}`);
      return `${indent}${JSON.stringify(key)}: ${serialized}`;
    })
    .join(`,${eol}`);

  let closeLineStart = closeBraceAt;
  while (
    closeLineStart > 0 &&
    (text.charAt(closeLineStart - 1) === ' ' || text.charAt(closeLineStart - 1) === '\t')
  ) {
    closeLineStart--;
  }
  const closeOnOwnLine = closeLineStart > 0 && text.charAt(closeLineStart - 1) === '\n';

  const edits: JsoncEdit[] = [];
  if (root.children && root.children.length > 0) {
    const lastProp = root.children[root.children.length - 1]!;
    const lastPropEnd = bomOffset + lastProp.offset + lastProp.length;
    const tailCode = stripCommentsPreservingPositions(
      text.slice(lastPropEnd, closeBraceAt),
      '.jsonc'
    );
    const hasTrailingComma = tailCode.includes(',');
    if (!hasTrailingComma) {
      edits.push({ offset: lastPropEnd, length: 0, content: ',' });
    }
    if (closeOnOwnLine && closeLineStart > lastPropEnd) {
      edits.push({ offset: closeLineStart, length: 0, content: `${block}${eol}` });
    } else {
      edits.push({ offset: closeBraceAt, length: 0, content: `${eol}${block}${eol}` });
    }
  } else if (closeOnOwnLine) {
    edits.push({ offset: closeLineStart, length: 0, content: `${block}${eol}` });
  } else {
    edits.push({ offset: closeBraceAt, length: 0, content: `${eol}${block}${eol}` });
  }

  return applyEdits(text, edits);
}

/**
 * Comment-safely merges extracted mod entities into `.sptids.jsonc` via `jsonc-parser`:
 * - Excludes vanilla catalog IDs (avoiding `sptIdLens.vanillaShadow` warnings)
 * - Deduplicates existing keys case-insensitively (skipping user-edited entries unless `overwriteExisting: true`)
 * - Produces output strictly conforming to `schemas/sptids.v1.schema.json` (draft-07).
 */
export function exportModToSptIdsJsonc(
  input: ExportModSptIdsInput
): ExportModSptIdsResult {
  const overwriteExisting = input.overwriteExisting ?? false;
  if (input.existingText !== null && isLegacySptIdsText(input.existingText)) {
    throw new Error(
      'Cannot export v1 entries into a legacy .sptids file; export to sibling .sptids.jsonc instead.'
    );
  }
  const isFreshTarget =
    input.existingText === null || input.existingText.trim().length === 0;
  let text = isFreshTarget ? '{\n  "schemaVersion": 1\n}\n' : input.existingText!;

  // Map normalized lowercase ID -> existing raw key casing so we never emit duplicate-case keys
  const existingKeyByNorm = new Map<string, string>();
  if (!isFreshTarget) {
    for (const loc of extractSptIdsKeyLocations(text)) {
      existingKeyByNorm.set(loc.id, loc.raw);
    }
  }

  const extractedByNormId = new Map<string, CompactEntity>();
  for (const [rawKey, entity] of input.extracted.entries()) {
    const norm = normalizeMongoId(rawKey);
    if (norm) {
      extractedByNormId.set(norm, entity);
    }
  }

  let addedCount = 0;
  let updatedCount = 0;
  let skippedExistingCount = 0;
  let skippedVanillaCount = 0;

  const updates: Array<{ key: string; value: string | SptIdsSchemaObjectValue }> = [];
  const additions: Array<{ key: string; value: string | SptIdsSchemaObjectValue }> = [];

  const sortedIds = [...input.extracted.keys()].sort((a, b) => a.localeCompare(b));
  for (const rawId of sortedIds) {
    const id = normalizeMongoId(rawId);
    const entity = input.extracted.get(rawId);
    if (!id || !entity) {
      continue;
    }
    if (input.vanillaCatalogHasId?.(id)) {
      skippedVanillaCount++;
      continue;
    }

    const existingRawKey = existingKeyByNorm.get(id);
    if (existingRawKey !== undefined && !overwriteExisting) {
      skippedExistingCount++;
      continue;
    }

    const targetKey = existingRawKey ?? id;
    const resolvedParentId = resolveExportParentId(
      entity,
      id,
      extractedByNormId,
      input.resolveVanillaEntity
    );
    const value = toSptIdsSchemaValue(entity, resolvedParentId);

    if (existingRawKey !== undefined) {
      updates.push({ key: targetKey, value });
      updatedCount++;
    } else {
      existingKeyByNorm.set(id, targetKey);
      additions.push({ key: targetKey, value });
      addedCount++;
    }
  }

  if (isFreshTarget) {
    const rootObj: Record<string, unknown> = { schemaVersion: 1 };
    for (const entry of additions) {
      rootObj[entry.key] = entry.value;
    }
    text = `${JSON.stringify(rootObj, null, 2)}\n`;
  } else {
    for (const entry of updates) {
      const edits = modify(text, [entry.key], entry.value, {
        formattingOptions: DEFAULT_FORMATTING,
      });
      text = applyEdits(text, edits);
    }

    if (additions.length > 0) {
      const batched =
        additions.length > 16 ? appendBatchEntriesToJsoncRoot(text, additions) : null;
      if (batched !== null) {
        text = batched;
      } else {
        for (const entry of additions) {
          const edits = modify(text, [entry.key], entry.value, {
            formattingOptions: DEFAULT_FORMATTING,
          });
          text = applyEdits(text, edits);
        }
      }
    }
  }

  return {
    text,
    addedCount,
    updatedCount,
    skippedExistingCount,
    skippedVanillaCount,
  };
}
