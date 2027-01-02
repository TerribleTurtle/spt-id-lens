import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import {
  assembleCustomizationEntities,
  assembleHideoutArea,
  assembleHideoutCustomisation,
  assembleHideoutRecipe,
  assembleItemAndNodeEntities,
  assembleItemPreset,
  assembleLocations,
  assembleQuestEntityAndChildren,
  assembleScavCaseRecipe,
  assembleTraderAndSuits,
  indexCustomizationProtos,
  indexItemSlotsAndProtos,
  type NormalizedCustomizationRecord,
  type NormalizedItemRecord,
  type NormalizedLocationRecord,
} from './catalogAssembly.js';
import {
  CatalogBuilder,
  extractConfigIds,
  resolveLocaleText,
} from './catalogHelpers.js';
import type { HoverMeta } from './hoverStats.js';
import {
  getArray,
  getNonEmptyString,
  getNumber,
  getRecord,
  isRecord,
  normalizeMongoId,
  type JsonRecord,
} from './json.js';
import { isGzipFile } from './paths.js';
import type { DataSourceDescriptor, SerializedIndexPayload } from './types.js';

export const MAX_SNAPSHOT_INFLATED_BYTES = 256 * 1024 * 1024; // 256 MB

const SNAPSHOT_QUEST_CONDITION_STAGES: readonly string[] = [
  'availableForStart',
  'availableForFinish',
  'fail',
  'autoStart',
];

const SNAPSHOT_QUEST_REWARD_STAGES: readonly string[] = ['started', 'success', 'fail'];

export class SnapshotLoadError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = 'SnapshotLoadError';
    this.code = code;
  }
}

async function inflateGzipWithCap(
  filePath: string,
  maxBytes = MAX_SNAPSHOT_INFLATED_BYTES
): Promise<string> {
  if (!isGzipFile(filePath)) {
    throw new SnapshotLoadError(
      'SNAPSHOT_INVALID_GZIP',
      `Snapshot file is not gzip-compressed (missing 0x1F 0x8B header): ${filePath}`
    );
  }

  return new Promise<string>((resolve, reject) => {
    const input = createReadStream(filePath);
    const gunzip = createGunzip();
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      input.destroy();
      gunzip.destroy();
      reject(err);
    };

    gunzip.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        fail(
          new SnapshotLoadError(
            'SNAPSHOT_TOO_LARGE',
            `Decompressed snapshot exceeded the ${Math.round(maxBytes / (1024 * 1024))} MB safety limit.`
          )
        );
        return;
      }
      chunks.push(chunk);
    });

    gunzip.on('end', () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
    });

    input.on('error', (err) => fail(err));
    gunzip.on('error', (err) =>
      fail(
        new SnapshotLoadError(
          'SNAPSHOT_DECOMPRESS_ERROR',
          `Failed to decompress snapshot: ${err.message}`
        )
      )
    );

    input.pipe(gunzip);
  });
}

export async function parseSnapshotObject(
  snapshotPath: string,
  maxInflatedBytes = MAX_SNAPSHOT_INFLATED_BYTES
): Promise<JsonRecord> {
  const rawText = await inflateGzipWithCap(snapshotPath, maxInflatedBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SnapshotLoadError(
      'SNAPSHOT_INVALID_JSON',
      `Snapshot JSON is invalid: ${msg}`
    );
  }

  if (!isRecord(parsed)) {
    throw new SnapshotLoadError(
      'SNAPSHOT_INVALID_ROOT',
      'Snapshot root must be a JSON object.'
    );
  }

  const schemaVersion = getNumber(parsed, 'schemaVersion');
  if (schemaVersion === 1) {
    throw new SnapshotLoadError(
      'SNAPSHOT_V1_UNSUPPORTED',
      'Snapshot schemaVersion 1 is not supported (missing hideout, globals, and bots sections). Re-generate a v2 snapshot with `spt-data-diff snapshot <SPT_Data> <out.json.gz>`.'
    );
  }
  if (schemaVersion !== 2) {
    throw new SnapshotLoadError(
      'SNAPSHOT_SCHEMA_UNSUPPORTED',
      `Unsupported snapshot schemaVersion: ${String(schemaVersion)}. Expected schemaVersion 2.`
    );
  }

  return parsed;
}

export function formatSnapshotLocaleWarning(requestedLocale: string): string | null {
  const trimmed = requestedLocale.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'en') {
    return null;
  }
  return `Snapshot stores English display names only (requested "${trimmed}"). Switch to a live SPT_Data folder to use other locales.`;
}

export async function loadFromSnapshot(
  source: DataSourceDescriptor,
  requestedLocale: string,
  maxInflatedBytes = MAX_SNAPSHOT_INFLATED_BYTES
): Promise<SerializedIndexPayload> {
  const started = performance.now();
  const warnings: string[] = [];

  const localeWarning = formatSnapshotLocaleWarning(requestedLocale);
  if (localeWarning) {
    warnings.push(localeWarning);
  }

  const parsed = await parseSnapshotObject(source.rootPath, maxInflatedBytes);

  const localesRaw = getRecord(parsed, 'locales');
  const itemsRaw = getRecord(parsed, 'items');
  if (!localesRaw || !itemsRaw) {
    throw new SnapshotLoadError(
      'SNAPSHOT_MISSING_SECTIONS',
      'Snapshot v2 is missing required "locales" or "items" sections.'
    );
  }

  const localeMap = new Map<string, string>();
  for (const [k, v] of Object.entries(localesRaw)) {
    if (typeof v === 'string') {
      localeMap.set(k, v);
    }
  }

  const economyRaw = getRecord(parsed, 'economy');
  const handbookCatsRaw = economyRaw ? getRecord(economyRaw, 'handbookCategories') : undefined;
  const handbookItemsRaw = economyRaw ? getRecord(economyRaw, 'handbookItems') : undefined;
  const fleaPricesRaw = economyRaw ? getRecord(economyRaw, 'fleaPrices') : undefined;

  const handbookPriceByItem = new Map<string, number>();
  const handbookCategoryByItem = new Map<string, string>();
  if (handbookItemsRaw) {
    for (const [k, v] of Object.entries(handbookItemsRaw)) {
      const id = normalizeMongoId(k);
      if (id && isRecord(v)) {
        const price = getNumber(v, 'price');
        if (price !== undefined) {
          handbookPriceByItem.set(id, price);
        }
        const hbParentId = normalizeMongoId(v['parentId']);
        if (hbParentId) {
          handbookCategoryByItem.set(id, hbParentId);
        }
      }
    }
  }

  const fleaPriceByItem = new Map<string, number>();
  if (fleaPricesRaw) {
    for (const [k, v] of Object.entries(fleaPricesRaw)) {
      const id = normalizeMongoId(k);
      if (id && typeof v === 'number' && Number.isFinite(v)) {
        fleaPriceByItem.set(id, v);
      }
    }
  }

  const builder = new CatalogBuilder();

  // --- Priority 1a (TryAdd): ItemSlots & ItemPrototypes ---
  const parsedItems: NormalizedItemRecord[] = [];
  for (const [rawKey, rawVal] of Object.entries(itemsRaw)) {
    if (!isRecord(rawVal)) {
      continue;
    }
    const id = normalizeMongoId(rawVal['id'] ?? rawKey);
    if (!id) {
      continue;
    }
    parsedItems.push({
      id,
      rawName: getNonEmptyString(rawVal, 'name'),
      parentId: normalizeMongoId(rawVal['parentId']) ?? undefined,
      type: getNonEmptyString(rawVal, 'type'),
      protoId: normalizeMongoId(rawVal['protoId']) ?? undefined,
      width: getNumber(rawVal, 'width'),
      height: getNumber(rawVal, 'height'),
      questItem: rawVal['questItem'] === true,
      canSellOnRagfair:
        typeof rawVal['canSellOnRagfair'] === 'boolean' ? rawVal['canSellOnRagfair'] : undefined,
      props: getRecord(rawVal, 'props'),
    });
  }
  indexItemSlotsAndProtos(parsedItems, localeMap, builder);

  // Customization (optional / nullable in v2 snapshots)
  const customizationRaw = getRecord(parsed, 'customization');
  const parsedCustomizations: NormalizedCustomizationRecord[] = [];
  if (customizationRaw) {
    for (const [rawKey, rawVal] of Object.entries(customizationRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const id = normalizeMongoId(rawVal['id'] ?? rawKey);
      if (!id) {
        continue;
      }
      parsedCustomizations.push({
        id,
        rawName: getNonEmptyString(rawVal, 'name'),
        parentId: normalizeMongoId(rawVal['parentId']) ?? undefined,
        type: getNonEmptyString(rawVal, 'type'),
        protoId: normalizeMongoId(rawVal['protoId']) ?? undefined,
        props: getRecord(rawVal, 'props'),
      });
    }
  }
  indexCustomizationProtos(parsedCustomizations, localeMap, builder);

  // --- Priority 2 & 5: Traders & Suits ---
  const traderNames = new Map<string, string>();
  const suitMetaBySuiteId = new Map<string, HoverMeta>();
  const tradersRaw = getRecord(parsed, 'traders');
  if (tradersRaw) {
    for (const [rawKey, rawVal] of Object.entries(tradersRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const traderId = normalizeMongoId(rawVal['id'] ?? rawKey);
      if (!traderId) {
        continue;
      }
      assembleTraderAndSuits({
        traderId,
        base: getRecord(rawVal, 'base'),
        suitsRaw: getArray(rawVal, 'suits'),
        suitOfferIdKey: 'id',
        localeMap,
        traderNames,
        suitMetaBySuiteId,
        builder,
        includeDescriptions: false,
      });
    }
  }

  // --- Priority 3: Handbook Categories ---
  if (handbookCatsRaw) {
    for (const [rawKey, rawVal] of Object.entries(handbookCatsRaw)) {
      const catId = normalizeMongoId(isRecord(rawVal) ? (rawVal['id'] ?? rawKey) : rawKey);
      if (!catId) {
        continue;
      }
      const parentId = isRecord(rawVal)
        ? (normalizeMongoId(rawVal['parentId']) ?? undefined)
        : undefined;
      builder.set({
        id: catId,
        kind: 'handbookCategory',
        name: resolveLocaleText(localeMap, catId, `${catId} Name`) ?? catId,
        parentId,
        source: 'vanilla',
      });
    }
  }

  // --- Priority 4: Locations ---
  const locationNames = new Map<string, string>();
  const locationsRaw = getRecord(parsed, 'locations');
  if (locationsRaw) {
    const rawLocs: NormalizedLocationRecord[] = [];
    for (const [mapKey, rawVal] of Object.entries(locationsRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const base = getRecord(rawVal, 'base');
      const baseId = base ? normalizeMongoId(base['baseId']) : null;
      if (!base || !baseId) {
        continue;
      }
      const baseName =
        resolveLocaleText(localeMap, `${baseId} Name`) ??
        getNonEmptyString(base, 'rawName') ??
        getNonEmptyString(base, 'id') ??
        mapKey;
      const extracts = getRecord(rawVal, 'extracts');
      rawLocs.push({
        id: baseId,
        mapKey,
        baseName,
        base,
        bossSpawns: getArray(rawVal, 'bossSpawns'),
        exits: extracts ? getArray(extracts, 'exits') : undefined,
        secretExits: extracts ? getArray(extracts, 'secretExits') : undefined,
      });
    }
    assembleLocations({ rawLocations: rawLocs, localeMap, locationNames, builder });
  }

  // --- Priority 6: Quests (+ storyChapter, conditions, variables, achievement rewards) ---
  const questsRaw = getRecord(parsed, 'quests');
  if (questsRaw) {
    const questNames = new Map<string, string>();
    for (const [rawKey, rawVal] of Object.entries(questsRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const questId = normalizeMongoId(rawVal['id'] ?? rawKey);
      if (!questId) {
        continue;
      }
      const nameLocaleKey = getNonEmptyString(rawVal, 'nameLocaleKey');
      const questName =
        resolveLocaleText(localeMap, nameLocaleKey, `${questId} name`, `${questId} Name`) ??
        getNonEmptyString(rawVal, 'rawQuestName') ??
        questId;
      questNames.set(questId, questName);
    }

    for (const [rawKey, rawVal] of Object.entries(questsRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const questId = normalizeMongoId(rawVal['id'] ?? rawKey);
      if (!questId) {
        continue;
      }
      assembleQuestEntityAndChildren({
        questId,
        questName: questNames.get(questId) ?? questId,
        rawQuest: rawVal,
        conditionStages: SNAPSHOT_QUEST_CONDITION_STAGES,
        rewardStages: SNAPSHOT_QUEST_REWARD_STAGES,
        traderNames,
        locationNames,
        questNames,
        localeMap,
        builder,
      });

      const chapterId = normalizeMongoId(rawVal['storyChapterId']);
      if (chapterId) {
        builder.tryAdd({
          id: chapterId,
          kind: 'storyChapter',
          name:
            resolveLocaleText(localeMap, `${chapterId} name`, `${chapterId} Name`) ?? chapterId,
          source: 'vanilla',
        });
      }
    }
  }

  // --- Priority 6b: Hideout ---
  const hideoutRaw = getRecord(parsed, 'hideout');
  if (hideoutRaw) {
    const areas = getRecord(hideoutRaw, 'areas');
    if (areas) {
      for (const [rawKey, rawVal] of Object.entries(areas)) {
        if (!isRecord(rawVal)) {
          continue;
        }
        const areaId = normalizeMongoId(rawVal['id'] ?? rawKey);
        if (areaId) {
          assembleHideoutArea(areaId, rawVal, localeMap, builder);
        }
      }
    }

    const recipes = getRecord(hideoutRaw, 'recipes');
    if (recipes) {
      for (const [rawKey, rawVal] of Object.entries(recipes)) {
        if (!isRecord(rawVal)) {
          continue;
        }
        const recId = normalizeMongoId(rawVal['id'] ?? rawKey);
        if (recId) {
          assembleHideoutRecipe(recId, rawVal, localeMap, builder);
        }
      }
    }

    const scavRecipes = getRecord(hideoutRaw, 'scavRecipes');
    if (scavRecipes) {
      for (const [rawKey, rawVal] of Object.entries(scavRecipes)) {
        const scavId = normalizeMongoId(isRecord(rawVal) ? (rawVal['id'] ?? rawKey) : rawKey);
        if (scavId) {
          assembleScavCaseRecipe(scavId, isRecord(rawVal) ? rawVal : undefined, localeMap, builder);
        }
      }
    }

    for (const custKey of ['customisationGlobals', 'customisationSlots']) {
      const custMap = getRecord(hideoutRaw, custKey);
      if (!custMap) {
        continue;
      }
      for (const [rawKey, rawVal] of Object.entries(custMap)) {
        if (!isRecord(rawVal)) {
          continue;
        }
        const cid = normalizeMongoId(rawVal['id'] ?? rawKey);
        if (cid) {
          assembleHideoutCustomisation(cid, rawVal, localeMap, builder);
        }
      }
    }
  }

  // --- Priority 6c: Globals ItemPresets ---
  const globalsRaw = getRecord(parsed, 'globals');
  const presetsRaw = globalsRaw ? getRecord(globalsRaw, 'itemPresets') : undefined;
  if (presetsRaw) {
    for (const [rawKey, rawVal] of Object.entries(presetsRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const presetId = normalizeMongoId(rawVal['id'] ?? rawKey);
      if (!presetId) {
        continue;
      }
      assembleItemPreset({
        presetId,
        rawName: getNonEmptyString(rawVal, 'name'),
        rootTpl: normalizeMongoId(rawVal['rootTpl']) ?? undefined,
        encTpl: normalizeMongoId(rawVal['encyclopedia']) ?? undefined,
        rawPreset: rawVal,
        localeMap,
        builder,
      });
    }
  }

  // --- Priority 6d: Customization / CustomizationNode ---
  assembleCustomizationEntities({
    customizations: parsedCustomizations,
    localeMap,
    suitMetaBySuiteId,
    builder,
    includeDescriptions: false,
  });

  const configsRaw = getRecord(parsed, 'configs');
  let ragfairConfigRaw: unknown;
  if (configsRaw) {
    for (const [cfgName, cfgVal] of Object.entries(configsRaw)) {
      if (cfgName.toLowerCase() === 'ragfair.json') {
        ragfairConfigRaw = cfgVal;
        break;
      }
    }
  }

  // --- Priority 7 (highest): Items / Nodes ---
  assembleItemAndNodeEntities({
    items: parsedItems,
    localeMap,
    handbookPriceByItem,
    handbookCategoryByItem,
    fleaPriceByItem,
    globalsRaw,
    ragfairConfigRaw,
    builder,
    includeDescriptions: false,
  });

  // --- Priority 8 (lowest, TryAdd): Config-referenced IDs ---
  if (configsRaw) {
    for (const [cfgName, cfgVal] of Object.entries(configsRaw)) {
      extractConfigIds(cfgName, cfgVal, localeMap, builder);
    }
  }

  return builder.buildPayload({
    source: { ...source, snapshotSchemaVersion: 2 },
    locale: 'en',
    availableLocales: ['en'],
    elapsedMs: Math.round(performance.now() - started),
    fromCache: false,
    warnings,
  });
}
