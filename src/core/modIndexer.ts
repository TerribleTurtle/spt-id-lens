import { readdirSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseTree, type Node as JsoncNode, type ParseError } from 'jsonc-parser';
import {
  hasUncOrDeviceTarget,
  isPathContainedInRoot,
  isSafeExternalDirectory,
  isSafeExternalFile,
  isUncOrDevicePath,
  readUtf8FileCapped,
  walkWorkspaceFiles,
} from './fsSecurity.js';
import {
  buildLineStarts,
  getArray,
  getJsoncStringSpan,
  getNonEmptyString,
  getRecord,
  isRecord,
  normalizeMongoId,
  offsetToLineCol,
  parseJsoncText,
  stripBom,
  type JsonRecord,
} from './json.js';
import { advanceStringLiteral, stripCommentsPreservingPositions } from './scanner.js';
import { extractSelfIdLocationsFromFile } from './selfIds.js';
import {
  CLONED_FROM_META_KEY,
  isSptIdsFilename,
  loadSptIdsFileInto,
  MAX_SPTIDS_FILE_BYTES,
} from './sptidsLoader.js';
import type { CompactEntity, EntityLocation } from './types.js';

const MAX_MOD_FILE_BYTES = 5 * 1024 * 1024;
const MAX_SPTIDS_FILE_MB = Math.round(MAX_SPTIDS_FILE_BYTES / (1024 * 1024));
const MAX_MOD_FILES_PER_SCAN = 1500;
const MAX_INSTALLED_MOD_DIRS = 100;
const MAX_INSTALLED_MOD_FILES_PER_MOD = 500;
const MAX_TOTAL_INSTALLED_MOD_FILES = 3000;
const MAX_MOD_WALK_DEPTH = 12;

const EXTRA_MOD_SKIP_DIRS: ReadonlySet<string> = new Set([
  'schemas',
  'tools',
  'tests',
  '__tests__',
  'images',
  'bundles',
]);

/** WTT operational db/* folders holding offer/loadout/spawn instance IDs rather than reusable template definitions. */
const IGNORED_WTT_DB_DOMAINS: ReadonlySet<string> = new Set([
  'customassortschemes',
  'custombotloadouts',
  'customlootspawnservice',
  'customlootspawns',
  'customquestzones',
  'customstaticspawns',
  'custombuffs',
  'customriglayouts',
  'customslotimages',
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

function walkContainedFiles(
  rootDir: string,
  maxFiles = MAX_MOD_FILES_PER_SCAN,
  onMaxFilesReached?: (limit: number) => void
): string[] {
  return walkWorkspaceFiles(rootDir, {
    maxDepth: MAX_MOD_WALK_DEPTH,
    maxFiles,
    onMaxFilesReached,
    extraSkipDirs: EXTRA_MOD_SKIP_DIRS,
    skipDir: (dirName) => dirName.toLowerCase().includes('tests'),
    matchFile: (_fileName, fullPath) => isRelevantModFile(fullPath),
    enforceContainment: true,
    deterministicOrder: true,
  }).map((entry) => entry.filePath);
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
        const span = getJsoncStringSpan(clean, lineStarts, node);
        if (span) {
          map.set(id, {
            filePath,
            line: span.line,
            startCol: span.startCol,
            endCol: span.endCol,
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
  new RegExp(
    `\\b${field}\\s*=\\s*(?:\\$*"""([^"\\r\\n]+)"""|(?:@\\$|\\$@|@|\\$)?"([^"\\r\\n]+)")`
  );

function extractCsStringField(body: string, field: string): string | undefined {
  const match = CS_STR_FIELD_RE(field).exec(body);
  const raw = match?.[1] ?? match?.[2];
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function findMatchingBraceEnd(text: string, openBraceIdx: number, maxSpan = 8000): number {
  let depth = 0;
  const limit = Math.min(text.length, openBraceIdx + maxSpan);
  let i = openBraceIdx;
  while (i < limit) {
    const afterString = advanceStringLiteral(text, i, 'csharp', limit);
    if (afterString !== -1) {
      i = afterString;
      continue;
    }
    const ch = text.charAt(i);
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
    i++;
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

    const name =
      extractCsStringField(body, 'Name') ??
      extractCsStringField(body, 'NewItemName') ??
      id;
    const shortName = extractCsStringField(body, 'ShortName');
    const description = extractCsStringField(body, 'Description');
    const parentMatch = /\bParentId\s*=\s*(?:new(?:\s+[\w.]*MongoId)?\s*\(\s*)?"([0-9a-fA-F]{24})"/.exec(
      body
    );

    const parentId = normalizeMongoId(parentMatch?.[1]) ?? undefined;
    const cloneMatch = !parentId
      ? /\bItemTplToClone\s*=\s*(?:new(?:\s+[\w.]*MongoId)?\s*\(\s*)?"([0-9a-fA-F]{24})"/.exec(
          body
        )
      : null;
    const clonedFromId = normalizeMongoId(cloneMatch?.[1]) ?? undefined;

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
          meta: clonedFromId ? { [CLONED_FROM_META_KEY]: clonedFromId } : undefined,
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
  const allFiles = walkContainedFiles(
    root,
    options.maxFiles ?? MAX_MOD_FILES_PER_SCAN,
    (limit) => {
      warnings.push(
        `Truncated mod scan in ${root}: reached ${limit}-file limit; some custom IDs may be omitted.`
      );
    }
  );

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
    if (domain === 'customlocales' || domain === 'locales') {
      return true;
    }
    if ((domain === 'customquests' || domain === 'quests') && segs.includes('locales')) {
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
    const fileLower = basename(filePath).toLowerCase();
    if (
      (domain !== undefined && IGNORED_WTT_DB_DOMAINS.has(domain)) ||
      (dbIdx >= 0 &&
        segs.length === dbIdx + 2 &&
        (fileLower === 'assort.json' || fileLower === 'assort.jsonc'))
    ) {
      continue;
    }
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

    if (
      dbIdx >= 0 &&
      segs.length === dbIdx + 2 &&
      (fileLower === 'base.json' || fileLower === 'base.jsonc') &&
      isRecord(parsed)
    ) {
      const traderId = normalizeMongoId(parsed['_id'] ?? parsed['id']);
      const nickname =
        getNonEmptyString(parsed, 'nickname') ?? getNonEmptyString(parsed, 'name');
      if (traderId && (nickname || Array.isArray(parsed['loyaltyLevels']))) {
        record({
          id: traderId,
          kind: 'trader',
          name: nickname ?? traderId,
          description: getNonEmptyString(parsed, 'description'),
          source: 'sptids',
        });
      }
    } else if (domain === 'customitems' || domain === 'customquestitems' || domain === 'items') {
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
          const parentId = normalizeMongoId(rawVal['parentId'] ?? rawVal['ParentId']) ?? undefined;
          const clonedFromId = !parentId
            ? normalizeMongoId(rawVal['itemTplToClone'] ?? rawVal['ItemTplToClone']) ?? undefined
            : undefined;
          record({
            id,
            kind: 'item',
            name,
            shortName: locInfo.shortName ?? lookupLocaleOverlay(localeOverlay, `${id} ShortName`),
            description:
              locInfo.description ?? lookupLocaleOverlay(localeOverlay, `${id} Description`),
            parentId,
            source: 'sptids',
            meta: clonedFromId ? { [CLONED_FROM_META_KEY]: clonedFromId } : undefined,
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
    } else if (domain === 'customquests' || domain === 'quests') {
      const inQuestsDir = domain === 'quests' || segs.includes('quests');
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

  // Pass 3: .sptids* files inside the mod take highest precedence on labels/locations,
  // while preserving richer kind/parentId/clone metadata discovered in Pass 2 when legacy .sptids omits them.
  const preferredLocale = options.preferredLocale ?? 'en';
  for (const fullPath of sptidsFiles) {
    const fileEntities = new Map<string, CompactEntity>();
    const fileLocations = new Map<string, EntityLocation>();
    loadSptIdsFileInto({
      filePath: fullPath,
      preferredLocale,
      entities: fileEntities,
      locations: fileLocations,
      filesLoaded,
      warnings,
      skipWarning: `Skipped ${fullPath}: file is a symlink, unreadable, or exceeds ${MAX_SPTIDS_FILE_MB} MB.`,
    });
    for (const [id, loaded] of fileEntities) {
      const prev = entities.get(id);
      if (prev) {
        const mergedParentId = loaded.parentId ?? prev.parentId;
        const prevCloned = prev.meta?.[CLONED_FROM_META_KEY];
        let mergedMeta = loaded.meta;
        if (!mergedParentId && typeof prevCloned === 'string' && !mergedMeta?.[CLONED_FROM_META_KEY]) {
          mergedMeta = { ...(mergedMeta ?? {}), [CLONED_FROM_META_KEY]: prevCloned };
        }
        entities.set(id, {
          ...loaded,
          kind: loaded.kind === 'custom' && prev.kind !== 'custom' ? prev.kind : loaded.kind,
          parentId: mergedParentId,
          meta: mergedMeta,
        });
      } else {
        entities.set(id, loaded);
      }
      const loc = fileLocations.get(id);
      if (loc) {
        locations.set(id, loc);
      }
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
      if (modEntries.length > MAX_INSTALLED_MOD_DIRS) {
        warnings.push(
          `Truncated installed mods scan in ${input.installedModsDir}: reached ${MAX_INSTALLED_MOD_DIRS}-mod limit (${modEntries.length} mod folders found); some custom IDs may be omitted.`
        );
      }
      const cappedModEntries = modEntries.slice(0, MAX_INSTALLED_MOD_DIRS);
      let skippedByTotalBudget = 0;
      for (const entry of cappedModEntries) {
        const modPath = join(input.installedModsDir, entry.name);
        if (!isPathContainedInRoot(modPath, input.installedModsDir)) {
          continue;
        }
        if (totalModFiles >= maxTotalFiles) {
          skippedByTotalBudget++;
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
      if (skippedByTotalBudget > 0) {
        warnings.push(
          `Truncated installed mods scan in ${input.installedModsDir}: reached ${maxTotalFiles}-file total limit (${skippedByTotalBudget} mod folder(s) skipped).`
        );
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

    if (hasUncOrDeviceTarget(candidate)) {
      warnings.push(`Blocked extraIdFiles UNC/device path: ${trimmed}`);
      continue;
    }

    if (isSafeExternalFile(candidate)) {
      filesScanned++;
      loadSptIdsFileInto({
        filePath: candidate,
        preferredLocale: input.preferredLocale,
        entities,
        locations,
        filesLoaded,
        warnings,
        skipWarning: `Skipped extraIdFiles entry ${candidate}: unreadable or exceeds ${MAX_SPTIDS_FILE_MB} MB.`,
        errorPrefix: `Failed to load extraIdFiles entry ${candidate}`,
      });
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
