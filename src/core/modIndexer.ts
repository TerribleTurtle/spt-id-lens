import { readdirSync, realpathSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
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
  getArray,
  getNonEmptyString,
  getRecord,
  isRecord,
  normalizeMongoId,
  offsetToLineCol,
  parseJsoncText,
  stripBom,
  type JsonRecord,
} from './json.js';
import {
  isPathContainedInRoot,
  isSafeExternalDirectory,
  isSafeExternalFile,
  isSkippedRelativeDir,
  isUncOrDevicePath,
  readUtf8FileCapped,
  stripCommentsPreservingPositions,
} from './scanner.js';
import { extractSelfIdLocationsFromFile } from './selfIds.js';
import {
  extractSptIdsKeyLocations,
  isLegacySptIdsText,
  isSptIdsFilename,
  parseSptIdsText,
} from './sptidsLoader.js';
import {
  ENTITY_KIND_LABELS,
  type CompactEntity,
  type EntityKind,
  type EntityLocation,
} from './types.js';

const MAX_MOD_FILE_BYTES = 5 * 1024 * 1024;
const MAX_MOD_FILES_PER_SCAN = 1500;
const MAX_INSTALLED_MOD_DIRS = 100;
const MAX_INSTALLED_MOD_FILES_PER_MOD = 500;
const MAX_TOTAL_INSTALLED_MOD_FILES = 3000;
const MAX_MOD_WALK_DEPTH = 12;

const DEFAULT_FORMATTING: FormattingOptions = {
  tabSize: 2,
  insertSpaces: true,
  eol: '\n',
};

const EXTRA_MOD_SKIP_DIRS: ReadonlySet<string> = new Set([
  'schemas',
  'tools',
  'tests',
  '__tests__',
  'images',
  'bundles',
]);

export interface IndexedModData {
  entities: Map<string, CompactEntity>;
  locations: Map<string, EntityLocation>;
  filesLoaded: string[];
  filesScanned: number;
  warnings: string[];
}

function isJsonOrJsonc(filePath: string): boolean {
  const lower = extname(filePath).toLowerCase();
  return lower === '.json' || lower === '.jsonc';
}

function isRelevantModFile(filePath: string): boolean {
  return (
    isJsonOrJsonc(filePath) ||
    extname(filePath).toLowerCase() === '.cs' ||
    isSptIdsFilename(filePath)
  );
}

function isRealPathInside(targetPath: string, realRoot: string): boolean {
  try {
    const realTarget = realpathSync(targetPath);
    const rel = relative(realRoot, realTarget);
    if (rel === '') {
      return true;
    }
    return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

function walkContainedFiles(
  rootDir: string,
  maxFiles = MAX_MOD_FILES_PER_SCAN
): string[] {
  let realRoot: string;
  try {
    realRoot = realpathSync(resolve(rootDir));
  } catch {
    return [];
  }
  const files: string[] = [];
  const stack: Array<{ dir: string; depth: number }> = [{ dir: resolve(rootDir), depth: 0 }];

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
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: Array<{ dir: string; depth: number }> = [];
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
          current.depth >= MAX_MOD_WALK_DEPTH ||
          entry.name.startsWith('.') ||
          isSkippedRelativeDir(entry.name, basename(current.dir), EXTRA_MOD_SKIP_DIRS) ||
          lower.includes('tests')
        ) {
          continue;
        }
        if (isRealPathInside(fullPath, realRoot)) {
          subdirs.push({ dir: fullPath, depth: current.depth + 1 });
        }
      } else if (
        entry.isFile() &&
        isRelevantModFile(fullPath) &&
        isRealPathInside(fullPath, realRoot)
      ) {
        files.push(fullPath);
      }
    }
    // Push in reverse so LIFO stack pops in deterministic A-to-Z order (`db/` before `res/`/`src/`).
    for (let i = subdirs.length - 1; i >= 0; i--) {
      stack.push(subdirs[i]!);
    }
  }

  return files;
}

/**
 * Extracts first 0-based line/column occurrence per normalized 24-hex ID in a JSON/JSONC file
 * (matches both object keys and string values so WTT dicts, arrays, and presets get exact Go-to-Definition targets).
 */
function buildJsonIdLocationIndex(text: string, filePath: string): Map<string, EntityLocation> {
  const map = new Map<string, EntityLocation>();
  const clean = stripBom(text);
  const errors: ParseError[] = [];
  const root = parseTree(clean, errors, { allowTrailingComma: true, disallowComments: false });
  if (!root || errors.length > 0) {
    return map;
  }

  const lineStarts = buildLineStarts(clean);
  const stack: JsoncNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) {
      continue;
    }
    if (node.type === 'string' && typeof node.value === 'string') {
      const id = normalizeMongoId(node.value);
      if (id && !map.has(id)) {
        const tokenText = clean.slice(node.offset, node.offset + node.length);
        const hasQuotes =
          tokenText.length >= 2 && tokenText.startsWith('"') && tokenText.endsWith('"');
        const startOffset = hasQuotes ? node.offset + 1 : node.offset;
        const endOffset = hasQuotes
          ? node.offset + node.length - 1
          : node.offset + node.length;
        const start = offsetToLineCol(lineStarts, startOffset);
        const end = offsetToLineCol(lineStarts, endOffset);
        if (start.line === end.line) {
          map.set(id, {
            filePath,
            line: start.line,
            startCol: start.col,
            endCol: end.col,
          });
        }
      }
      continue;
    }
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const child = node.children[i];
        if (child) {
          stack.push(child);
        }
      }
    }
  }
  return map;
}

function readLocaleDetails(
  obj: JsonRecord
): { name?: string; shortName?: string; description?: string } {
  const locales = getRecord(obj, 'locales') ?? getRecord(obj, 'Locales');
  if (!locales) {
    return {};
  }
  const preferred =
    locales['en'] ??
    locales['EN'] ??
    Object.values(locales).find((v) => isRecord(v) || typeof v === 'string');

  if (typeof preferred === 'string') {
    const trimmed = preferred.trim();
    return trimmed.length > 0 ? { name: trimmed } : {};
  }
  if (isRecord(preferred)) {
    const name = getNonEmptyString(preferred, 'name') ?? getNonEmptyString(preferred, 'Name');
    const shortName =
      getNonEmptyString(preferred, 'shortName') ?? getNonEmptyString(preferred, 'ShortName');
    const description =
      getNonEmptyString(preferred, 'description') ?? getNonEmptyString(preferred, 'Description');
    return {
      name,
      shortName: shortName && shortName !== name ? shortName : undefined,
      description,
    };
  }
  return {};
}

const LEADING_HEX_KEY_RE = /^([0-9a-fA-F]{24})(.*)$/;

function normalizeOverlayKey(key: string): string {
  const match = LEADING_HEX_KEY_RE.exec(key);
  return match ? `${match[1]!.toLowerCase()}${match[2] ?? ''}` : key;
}

function lookupLocaleOverlay(
  overlay: ReadonlyMap<string, string>,
  ...keys: Array<string | undefined>
): string | undefined {
  for (const key of keys) {
    if (!key) {
      continue;
    }
    const val = overlay.get(normalizeOverlayKey(key));
    if (val && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function normalizeRelSegments(modRoot: string, filePath: string): string[] {
  return relative(modRoot, filePath)
    .split(/[/\\]+/)
    .filter((s) => s.length > 0)
    .map((s) => s.toLowerCase());
}

const CS_CLONE_HEADER_RE = /new\s+(?:[\w.]+\.)?NewItemFromCloneDetails\s*\{/gm;
const CS_STR_FIELD_RE = (field: string): RegExp =>
  new RegExp(`\\b${field}\\s*=\\s*(?:@\\$|\\$@|@|\\$)?"([^"\\r\\n]+)"`);

function findMatchingBraceEnd(text: string, openBraceIdx: number, maxSpan = 8000): number {
  let depth = 0;
  let mode: 'code' | 'string' | 'verbatim' | 'char' = 'code';
  const limit = Math.min(text.length, openBraceIdx + maxSpan);
  for (let i = openBraceIdx; i < limit; i++) {
    const ch = text.charAt(i);
    if (mode === 'string') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') {
        mode = 'code';
      }
      continue;
    }
    if (mode === 'verbatim') {
      if (ch === '"') {
        if (i + 1 < limit && text.charAt(i + 1) === '"') {
          i++;
          continue;
        }
        mode = 'code';
      }
      continue;
    }
    if (mode === 'char') {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '\'') {
        mode = 'code';
      }
      continue;
    }
    if (ch === '"') {
      const prev = i > openBraceIdx ? text.charAt(i - 1) : '';
      const prev2 = i > openBraceIdx + 1 ? text.charAt(i - 2) : '';
      mode = prev === '@' || (prev === '$' && prev2 === '@') ? 'verbatim' : 'string';
    } else if (ch === '\'') {
      mode = 'char';
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function extractCSharpCloneItemMetadata(
  text: string,
  filePath: string
): Array<{ entity: CompactEntity; location: EntityLocation }> {
  const clean = stripBom(text);
  const stripped = stripCommentsPreservingPositions(clean, '.cs');
  const lineStarts = buildLineStarts(stripped);
  const results: Array<{ entity: CompactEntity; location: EntityLocation }> = [];

  CS_CLONE_HEADER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CS_CLONE_HEADER_RE.exec(stripped)) !== null) {
    const openBraceIdx = match.index + match[0].length - 1;
    const closeBraceIdx = findMatchingBraceEnd(stripped, openBraceIdx);
    if (closeBraceIdx < 0) {
      continue;
    }
    const bodyStart = openBraceIdx + 1;
    const body = stripped.slice(bodyStart, closeBraceIdx);
    const newIdMatch = /\bNewId\s*=\s*(?:new(?:\s+[\w.]*MongoId)?\s*\(\s*)?"([0-9a-fA-F]{24})"/.exec(
      body
    );
    const id = normalizeMongoId(newIdMatch?.[1]);
    if (!id || !newIdMatch || !newIdMatch[1]) {
      continue;
    }

    const nameMatch = CS_STR_FIELD_RE('Name').exec(body);
    const newItemNameMatch = CS_STR_FIELD_RE('NewItemName').exec(body);
    const shortNameMatch = CS_STR_FIELD_RE('ShortName').exec(body);
    const descMatch = CS_STR_FIELD_RE('Description').exec(body);
    const parentMatch = /\bParentId\s*=\s*(?:new(?:\s+[\w.]*MongoId)?\s*\(\s*)?"([0-9a-fA-F]{24})"/.exec(
      body
    );

    const name = nameMatch?.[1]?.trim() || newItemNameMatch?.[1]?.trim() || id;
    const shortName = shortNameMatch?.[1]?.trim();
    const description = descMatch?.[1]?.trim();
    const parentId = normalizeMongoId(parentMatch?.[1]) ?? undefined;

    const idInBody = body.indexOf(newIdMatch[1], newIdMatch.index);
    const startOffset = bodyStart + idInBody;
    const start = offsetToLineCol(lineStarts, startOffset);
    const end = offsetToLineCol(lineStarts, startOffset + 24);
    if (start.line === end.line) {
      results.push({
        entity: {
          id,
          kind: 'item',
          name,
          shortName: shortName && shortName !== name ? shortName : undefined,
          description,
          parentId,
          source: 'sptids',
        },
        location: {
          filePath,
          line: start.line,
          startCol: start.col,
          endCol: end.col,
        },
      });
    }
  }

  return results;
}

/**
 * Indexes a single mod directory (`.sptids*`, WTT-CommonLib `db/*` multi-shape schemas,
 * native C# `NewItemFromCloneDetails`, and generic JSON/JSONC custom templates) with
 * strict non-UNC / non-symlink containment and exact `EntityLocation` tracking.
 */
export function indexModDirectory(
  modDir: string,
  options: { maxFiles?: number; preferredLocale?: string } = {}
): IndexedModData {
  const entities = new Map<string, CompactEntity>();
  const locations = new Map<string, EntityLocation>();
  const filesLoaded: string[] = [];
  const warnings: string[] = [];

  if (!isSafeExternalDirectory(modDir)) {
    warnings.push(`Skipped mod directory ${modDir}: UNC path, symlink, or unreadable.`);
    return { entities, locations, filesLoaded, filesScanned: 0, warnings };
  }

  const root = resolve(modDir);
  const allFiles = walkContainedFiles(root, options.maxFiles ?? MAX_MOD_FILES_PER_SCAN);

  // Helper to record entity + location without clobbering richer entries from .sptids*
  const putEntity = (
    entity: CompactEntity,
    loc?: EntityLocation,
    overwrite = true
  ): void => {
    if (!overwrite && entities.has(entity.id)) {
      return;
    }
    entities.set(entity.id, entity);
    if (loc) {
      locations.set(entity.id, loc);
    }
  };

  // Pass 1: Load WTT locale overlays (enrichment-only — NEVER creates standalone entities!)
  const localeOverlay = new Map<string, string>();
  const isLocaleOverlayFile = (segs: readonly string[]): boolean => {
    const dbIdx = segs.indexOf('db');
    if (dbIdx < 0) {
      return false;
    }
    const domain = segs[dbIdx + 1];
    if (domain === 'customlocales') {
      return true;
    }
    if (domain === 'customquests' && segs.includes('locales')) {
      return true;
    }
    if (domain === 'customachievements' && segs.includes('locales')) {
      return true;
    }
    return false;
  };

  for (const filePath of allFiles) {
    if (!isJsonOrJsonc(filePath)) {
      continue;
    }
    const segs = normalizeRelSegments(root, filePath);
    if (!isLocaleOverlayFile(segs)) {
      continue;
    }
    const fileLower = basename(filePath).toLowerCase();
    // Prefer English locale overlays (or fallback if no 'en' yet)
    const isEn = fileLower === 'en.json' || fileLower === 'en.jsonc';
    const text = readUtf8FileCapped(filePath, MAX_MOD_FILE_BYTES);
    if (text === null) {
      continue;
    }
    try {
      const parsed = parseJsoncText(text, filePath);
      if (isRecord(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          const normKey = normalizeOverlayKey(k);
          if (typeof v === 'string' && v.trim().length > 0 && (isEn || !localeOverlay.has(normKey))) {
            localeOverlay.set(normKey, v.trim());
          }
        }
      }
    } catch {
      // ignore malformed optional locale overlay
    }
  }

  // Pass 2: WTT db/* schemas, native C# clone registrations, and generic JSON custom templates
  const sptidsFiles: string[] = [];

  for (const filePath of allFiles) {
    if (isSptIdsFilename(filePath)) {
      sptidsFiles.push(filePath);
      continue;
    }

    const lowerExt = extname(filePath).toLowerCase();
    const segs = normalizeRelSegments(root, filePath);
    if (isLocaleOverlayFile(segs)) {
      continue;
    }

    if (lowerExt === '.cs') {
      const text = readUtf8FileCapped(filePath, MAX_MOD_FILE_BYTES);
      if (text === null) {
        continue;
      }
      const csItems = extractCSharpCloneItemMetadata(text, filePath);
      if (csItems.length > 0) {
        filesLoaded.push(filePath);
        for (const item of csItems) {
          putEntity(item.entity, item.location, false);
        }
      }
      continue;
    }

    if (!isJsonOrJsonc(filePath)) {
      continue;
    }

    const dbIdx = segs.indexOf('db');
    const domain = dbIdx >= 0 ? segs[dbIdx + 1] : undefined;
    const text = readUtf8FileCapped(filePath, MAX_MOD_FILE_BYTES);
    if (text === null) {
      continue;
    }

    let parsed: unknown;
    try {
      parsed = parseJsoncText(text, filePath);
    } catch {
      continue;
    }

    const locIndex = buildJsonIdLocationIndex(text, filePath);
    let addedFromFile = false;

    const record = (entity: CompactEntity, overwrite = true): void => {
      putEntity(entity, locIndex.get(entity.id), overwrite);
      addedFromFile = true;
    };

    if (domain === 'customitems' || domain === 'customquestitems') {
      if (isRecord(parsed)) {
        for (const [key, rawVal] of Object.entries(parsed)) {
          const id = normalizeMongoId(key);
          if (!id || !isRecord(rawVal)) {
            continue;
          }
          const locInfo = readLocaleDetails(rawVal);
          const name =
            locInfo.name ??
            lookupLocaleOverlay(localeOverlay, `${id} Name`) ??
            getNonEmptyString(rawVal, 'newName') ??
            id;
          const parentId = normalizeMongoId(rawVal['parentId']) ?? undefined;
          record({
            id,
            kind: 'item',
            name,
            shortName: locInfo.shortName ?? lookupLocaleOverlay(localeOverlay, `${id} ShortName`),
            description:
              locInfo.description ?? lookupLocaleOverlay(localeOverlay, `${id} Description`),
            parentId,
            source: 'sptids',
          });

          const presets = getArray(rawVal, 'weaponPresets');
          if (presets) {
            for (const p of presets) {
              if (!isRecord(p)) {
                continue;
              }
              const pid = normalizeMongoId(p['_id'] ?? p['Id'] ?? p['id']);
              if (pid) {
                record({
                  id: pid,
                  kind: 'itemPreset',
                  name: getNonEmptyString(p, '_name') ?? getNonEmptyString(p, 'Name') ?? `${name} preset`,
                  parentId: id,
                  source: 'sptids',
                });
              }
            }
          }
        }
      }
    } else if (domain === 'customparents') {
      const items: Array<{ key?: string; obj: JsonRecord }> = [];
      if (Array.isArray(parsed)) {
        for (const el of parsed) {
          if (isRecord(el)) {
            items.push({ obj: el });
          }
        }
      } else if (isRecord(parsed)) {
        const rootId = normalizeMongoId(parsed['_id'] ?? parsed['Id'] ?? parsed['id']);
        if (rootId) {
          items.push({ obj: parsed });
        } else {
          for (const [k, v] of Object.entries(parsed)) {
            if (isRecord(v)) {
              items.push({ key: k, obj: v });
            }
          }
        }
      }
      for (const { key, obj } of items) {
        const id = normalizeMongoId(obj['_id'] ?? obj['Id'] ?? obj['id'] ?? key);
        if (!id) {
          continue;
        }
        const name =
          lookupLocaleOverlay(localeOverlay, `${id} Name`) ??
          getNonEmptyString(obj, '_name') ??
          getNonEmptyString(obj, 'Name') ??
          id;
        record({
          id,
          kind: 'node',
          name,
          parentId: normalizeMongoId(obj['_parent'] ?? obj['Parent']) ?? undefined,
          source: 'sptids',
        });
      }
    } else if (domain === 'customquests') {
      const fileLower = basename(filePath).toLowerCase();
      const inQuestsDir = segs.includes('quests');
      const isIgnoredQuestMeta =
        segs.includes('questassort') ||
        fileLower.startsWith('questtimedata') ||
        fileLower.startsWith('questsidedata');
      if (inQuestsDir && !isIgnoredQuestMeta && isRecord(parsed)) {
        for (const [key, rawVal] of Object.entries(parsed)) {
          if (!isRecord(rawVal)) {
            continue;
          }
          const id = normalizeMongoId(rawVal['_id'] ?? rawVal['id'] ?? key);
          if (!id) {
            continue;
          }
          const nameLocaleKey = getNonEmptyString(rawVal, 'name');
          const name =
            lookupLocaleOverlay(localeOverlay, nameLocaleKey, `${id} name`, `${id} Name`) ??
            getNonEmptyString(rawVal, 'QuestName') ??
            id;
          record({
            id,
            kind: 'quest',
            name,
            parentId: normalizeMongoId(rawVal['traderId']) ?? undefined,
            source: 'sptids',
          });
        }
      }
    } else if (domain === 'customclothing') {
      const entries = Array.isArray(parsed) ? parsed : isRecord(parsed) ? [parsed] : [];
      for (const entry of entries) {
        if (!isRecord(entry)) {
          continue;
        }
        const locInfo = readLocaleDetails(entry);
        const suiteId = normalizeMongoId(entry['suiteId']);
        const outfitId = normalizeMongoId(entry['outfitId']);
        const topId = normalizeMongoId(entry['topId']);
        const handsId = normalizeMongoId(entry['handsId']);
        const bottomId = normalizeMongoId(entry['bottomId']);
        const baseName =
          locInfo.name ??
          (suiteId ? lookupLocaleOverlay(localeOverlay, `${suiteId} Name`) : undefined) ??
          suiteId ??
          outfitId ??
          'Custom Clothing';

        if (suiteId) {
          record({
            id: suiteId,
            kind: 'customization',
            name: baseName,
            description: locInfo.description,
            source: 'sptids',
          });
        }
        if (outfitId) {
          record({
            id: outfitId,
            kind: 'suit',
            name: `${baseName} (outfit)`,
            parentId: suiteId ?? undefined,
            source: 'sptids',
          });
        }
        if (topId) {
          record({
            id: topId,
            kind: 'customization',
            name: `${baseName} (top)`,
            parentId: suiteId ?? undefined,
            source: 'sptids',
          });
        }
        if (handsId) {
          record({
            id: handsId,
            kind: 'customization',
            name: `${baseName} (hands)`,
            parentId: suiteId ?? undefined,
            source: 'sptids',
          });
        }
        if (bottomId) {
          record({
            id: bottomId,
            kind: 'customization',
            name: `${baseName} (bottom)`,
            parentId: suiteId ?? undefined,
            source: 'sptids',
          });
        }
      }
    } else if (domain === 'customcustomization') {
      const sub = segs[dbIdx + 2];
      if (sub === 'customization' && isRecord(parsed)) {
        for (const [key, rawVal] of Object.entries(parsed)) {
          if (!isRecord(rawVal)) {
            continue;
          }
          const id = normalizeMongoId(rawVal['_id'] ?? rawVal['id'] ?? key);
          if (!id) {
            continue;
          }
          record({
            id,
            kind: 'customization',
            name:
              lookupLocaleOverlay(localeOverlay, `${id} Name`) ??
              getNonEmptyString(rawVal, '_name') ??
              id,
            parentId: normalizeMongoId(rawVal['_parent']) ?? undefined,
            source: 'sptids',
          });
        }
      } else if (sub === 'customizationstorage' && Array.isArray(parsed)) {
        for (const el of parsed) {
          if (!isRecord(el)) {
            continue;
          }
          const id = normalizeMongoId(el['id'] ?? el['_id']);
          if (id) {
            record(
              {
                id,
                kind: 'customization',
                name: lookupLocaleOverlay(localeOverlay, `${id} Name`) ?? id,
                source: 'sptids',
              },
              false
            );
          }
        }
      } else if (sub === 'hideoutcustomizationglobals' && Array.isArray(parsed)) {
        for (const el of parsed) {
          if (!isRecord(el)) {
            continue;
          }
          const id = normalizeMongoId(el['id'] ?? el['_id']);
          if (id) {
            record({
              id,
              kind: 'hideoutCustomisation',
              name:
                lookupLocaleOverlay(localeOverlay, `${id} Name`) ??
                getNonEmptyString(el, 'systemName') ??
                id,
              source: 'sptids',
            });
          }
        }
      }
    } else if (domain === 'customheads' || domain === 'customvoices') {
      if (isRecord(parsed)) {
        for (const [key, rawVal] of Object.entries(parsed)) {
          const id = normalizeMongoId(key);
          if (!id || !isRecord(rawVal)) {
            continue;
          }
          const locInfo = readLocaleDetails(rawVal);
          const name =
            locInfo.name ??
            lookupLocaleOverlay(localeOverlay, `${id} Name`) ??
            getNonEmptyString(rawVal, 'name') ??
            id;
          record({
            id,
            kind: 'customization',
            name,
            source: 'sptids',
          });
        }
      }
    } else if (domain === 'customhideoutrecipes') {
      const recipes = Array.isArray(parsed) ? parsed : isRecord(parsed) ? [parsed] : [];
      for (const rec of recipes) {
        if (!isRecord(rec)) {
          continue;
        }
        const id = normalizeMongoId(rec['_id'] ?? rec['id']);
        if (!id) {
          continue;
        }
        const endProduct = normalizeMongoId(rec['endProduct']) ?? undefined;
        record({
          id,
          kind: 'hideoutRecipe',
          name: endProduct ? `Craft: ${endProduct}` : `Custom Recipe ${id.slice(0, 8)}`,
          parentId: endProduct,
          source: 'sptids',
        });
      }
    } else if (domain === 'customachievements') {
      if (segs.includes('achievements') && Array.isArray(parsed)) {
        for (const ach of parsed) {
          if (!isRecord(ach)) {
            continue;
          }
          const id = normalizeMongoId(ach['id'] ?? ach['_id']);
          if (!id) {
            continue;
          }
          const name =
            lookupLocaleOverlay(localeOverlay, `${id} name`, `${id} Name`) ??
            getNonEmptyString(ach, 'name') ??
            id;
          record({
            id,
            kind: 'achievement',
            name,
            source: 'sptids',
          });
        }
      }
    } else if (domain === 'customweaponpresets') {
      const presets: JsonRecord[] = [];
      if (Array.isArray(parsed)) {
        for (const el of parsed) {
          if (isRecord(el)) {
            presets.push(el);
          }
        }
      } else if (isRecord(parsed)) {
        if (normalizeMongoId(parsed['_id'] ?? parsed['Id'] ?? parsed['id'])) {
          presets.push(parsed);
        } else {
          for (const v of Object.values(parsed)) {
            if (isRecord(v)) {
              presets.push(v);
            }
          }
        }
      }
      for (const preset of presets) {
        const id = normalizeMongoId(preset['_id'] ?? preset['Id'] ?? preset['id']);
        if (!id) {
          continue;
        }
        const name =
          lookupLocaleOverlay(localeOverlay, id, `${id} Name`) ??
          getNonEmptyString(preset, '_name') ??
          getNonEmptyString(preset, 'Name') ??
          id;
        record({
          id,
          kind: 'itemPreset',
          name,
          source: 'sptids',
        });
      }
    } else {
      // Generic non-WTT JSON/JSONC custom item/quest declarations via self-ID extractor
      const selfLocs = extractSelfIdLocationsFromFile(filePath, text);
      for (const loc of selfLocs) {
        if (entities.has(loc.id)) {
          continue;
        }
        const name = lookupLocaleOverlay(localeOverlay, `${loc.id} Name`, `${loc.id} name`) ??
          `Custom ID ${loc.id.slice(0, 8)}`;
        putEntity(
          {
            id: loc.id,
            kind: 'custom',
            name,
            source: 'sptids',
          },
          {
            filePath: loc.filePath,
            line: loc.line,
            startCol: loc.startCol,
            endCol: loc.endCol,
          },
          false
        );
        addedFromFile = true;
      }
    }

    if (addedFromFile) {
      filesLoaded.push(filePath);
    }
  }

  // Pass 3: .sptids* files inside the mod take highest precedence within that mod
  const preferredLocale = options.preferredLocale ?? 'en';
  for (const fullPath of sptidsFiles) {
    const text = readUtf8FileCapped(fullPath, 2 * 1024 * 1024);
    if (text === null) {
      continue;
    }
    try {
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

  return { entities, locations, filesLoaded, filesScanned: allFiles.length, warnings };
}

export interface IndexExternalSourcesInput {
  extraIdFiles: readonly string[];
  installedModsDir?: string | null;
  workspaceFolders?: readonly string[];
  preferredLocale?: string;
  /** Optional tighter cap (clamped to MAX_TOTAL_INSTALLED_MOD_FILES) on total walked installed-mod files. */
  maxTotalInstalledModFiles?: number;
}

/**
 * Indexes external custom-ID sources with deterministic precedence:
 * `user/mods/` (lowest) -> `extraIdFiles` in configured order (highest).
 * Strictly rejects UNC/device paths, symlinks, and parent-directory junctions.
 */
export function indexExternalIdSources(
  input: IndexExternalSourcesInput
): IndexedModData {
  const entities = new Map<string, CompactEntity>();
  const locations = new Map<string, EntityLocation>();
  const filesLoaded: string[] = [];
  let filesScanned = 0;
  const warnings: string[] = [];

  const mergeModData = (data: IndexedModData): void => {
    for (const [id, entity] of data.entities) {
      entities.set(id, entity);
    }
    for (const [id, loc] of data.locations) {
      locations.set(id, loc);
    }
    for (const f of data.filesLoaded) {
      filesLoaded.push(f);
    }
    filesScanned += data.filesScanned;
    for (const w of data.warnings) {
      warnings.push(w);
    }
  };

  // 1. Installed user/mods/ subdirectories (opt-in)
  if (input.installedModsDir && input.installedModsDir.trim().length > 0) {
    if (!isSafeExternalDirectory(input.installedModsDir)) {
      warnings.push(
        `Skipped installed mods directory ${input.installedModsDir}: UNC path, symlink, or unreadable.`
      );
    } else {
      let modEntries: import('node:fs').Dirent[] = [];
      try {
        modEntries = readdirSync(input.installedModsDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch {
        modEntries = [];
      }
      const maxTotalFiles =
        input.maxTotalInstalledModFiles !== undefined && input.maxTotalInstalledModFiles > 0
          ? Math.min(Math.trunc(input.maxTotalInstalledModFiles), MAX_TOTAL_INSTALLED_MOD_FILES)
          : MAX_TOTAL_INSTALLED_MOD_FILES;
      let totalModFiles = 0;
      const cappedModEntries = modEntries.slice(0, MAX_INSTALLED_MOD_DIRS);
      for (const entry of cappedModEntries) {
        if (totalModFiles >= maxTotalFiles) {
          break;
        }
        const modPath = join(input.installedModsDir, entry.name);
        if (!isPathContainedInRoot(modPath, input.installedModsDir)) {
          continue;
        }
        const remaining = Math.min(
          MAX_INSTALLED_MOD_FILES_PER_MOD,
          maxTotalFiles - totalModFiles
        );
        const modData = indexModDirectory(modPath, {
          maxFiles: remaining,
          preferredLocale: input.preferredLocale,
        });
        totalModFiles += modData.filesScanned;
        mergeModData(modData);
      }
    }
  }

  // 2. Explicit extraIdFiles (files or mod directories, overriding user/mods/)
  const baseFolder = input.workspaceFolders?.[0];
  for (const rawEntry of input.extraIdFiles) {
    const trimmed = rawEntry.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (isUncOrDevicePath(trimmed)) {
      warnings.push(`Blocked extraIdFiles UNC/device path: ${trimmed}`);
      continue;
    }
    const candidate = isAbsolute(trimmed)
      ? resolve(trimmed)
      : baseFolder
        ? resolve(baseFolder, trimmed)
        : resolve(trimmed);

    if (isUncOrDevicePath(candidate)) {
      warnings.push(`Blocked extraIdFiles UNC/device path: ${trimmed}`);
      continue;
    }

    if (isSafeExternalFile(candidate)) {
      filesScanned++;
      const text = readUtf8FileCapped(candidate, 2 * 1024 * 1024);
      if (text === null) {
        warnings.push(`Skipped extraIdFiles entry ${candidate}: unreadable or exceeds 2 MB.`);
        continue;
      }
      try {
        const preferredLocale = input.preferredLocale ?? 'en';
        const parsed = parseSptIdsText(text, candidate, preferredLocale);
        for (const [id, entity] of parsed) {
          entities.set(id, entity);
        }
        const seenLocsInFile = new Set<string>();
        for (const loc of extractSptIdsKeyLocations(text, preferredLocale)) {
          if (parsed.has(loc.id) && !seenLocsInFile.has(loc.id)) {
            seenLocsInFile.add(loc.id);
            locations.set(loc.id, {
              filePath: candidate,
              line: loc.line,
              startCol: loc.startCol,
              endCol: loc.endCol,
            });
          }
        }
        filesLoaded.push(candidate);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`Failed to load extraIdFiles entry ${candidate}: ${msg}`);
      }
    } else if (isSafeExternalDirectory(candidate)) {
      mergeModData(indexModDirectory(candidate, { preferredLocale: input.preferredLocale }));
    } else {
      warnings.push(
        `Skipped extraIdFiles entry ${trimmed}: missing, symlink/junction, or inaccessible.`
      );
    }
  }

  return { entities, locations, filesLoaded, filesScanned, warnings };
}

export interface ExportModSptIdsInput {
  existingText: string | null;
  extracted: ReadonlyMap<string, CompactEntity>;
  vanillaCatalogHasId?: (id: string) => boolean;
  overwriteExisting?: boolean;
}

export interface ExportModSptIdsResult {
  text: string;
  addedCount: number;
  updatedCount: number;
  skippedExistingCount: number;
  skippedVanillaCount: number;
}

function toSptIdsSchemaValue(
  entity: CompactEntity
): string | { name: string; shortName?: string; kind?: EntityKind; description?: string } {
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
    entity.kind !== 'custom' && entity.kind in ENTITY_KIND_LABELS ? entity.kind : undefined;

  if (!cleanShort && !cleanDesc && !validKind) {
    return cleanName;
  }

  const obj: { name: string; shortName?: string; kind?: EntityKind; description?: string } = {
    name: cleanName,
  };
  if (cleanShort) {
    obj.shortName = cleanShort;
  }
  if (validKind) {
    obj.kind = validKind;
  }
  if (cleanDesc) {
    obj.description = cleanDesc;
  }
  return obj;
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
  let text =
    input.existingText !== null && input.existingText.trim().length > 0
      ? input.existingText
      : '{\n  "schemaVersion": 1\n}\n';

  // Map normalized lowercase ID -> existing raw key casing so we never emit duplicate-case keys
  const existingKeyByNorm = new Map<string, string>();
  for (const loc of extractSptIdsKeyLocations(text)) {
    existingKeyByNorm.set(loc.id, loc.raw);
  }

  let addedCount = 0;
  let updatedCount = 0;
  let skippedExistingCount = 0;
  let skippedVanillaCount = 0;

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
    const value = toSptIdsSchemaValue(entity);
    const edits = modify(text, [targetKey], value, {
      formattingOptions: DEFAULT_FORMATTING,
    });
    text = applyEdits(text, edits);

    if (existingRawKey !== undefined) {
      updatedCount++;
    } else {
      existingKeyByNorm.set(id, targetKey);
      addedCount++;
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
