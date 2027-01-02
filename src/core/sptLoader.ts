import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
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
  ordinalCompare,
  type NormalizedCustomizationRecord,
  type NormalizedItemRecord,
  type NormalizedLocationRecord,
} from './catalogAssembly.js';
import {
  CatalogBuilder,
  extractConfigIds,
  extractRawQuestConditionsRecursive,
  resolveLocaleText,
  walkQuestConditions,
} from './catalogHelpers.js';
import type { HoverMeta } from './hoverStats.js';
import {
  getArray,
  getNonEmptyString,
  getNumber,
  getRecord,
  isRecord,
  normalizeMongoId,
  readJsoncFile,
  type JsonRecord,
} from './json.js';
import {
  isSafeLocaleCode,
  listAvailableLocales,
  type ResolvedSptDataPaths,
} from './paths.js';
import type { DataSourceDescriptor, SerializedIndexPayload } from './types.js';

const LIVE_QUEST_CONDITION_STAGES: readonly string[] = [
  'AvailableForStart',
  'AvailableForFinish',
  'Fail',
  'AutoStart',
];

const LIVE_QUEST_REWARD_STAGES: readonly string[] = ['Started', 'Success', 'Fail'];

function readOptionalJsonc(filePath: string, warnings: string[]): unknown {
  if (!existsSync(filePath)) {
    return undefined;
  }
  try {
    return readJsoncFile(filePath);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Skipped unreadable file ${filePath}: ${msg}`);
    return undefined;
  }
}

function loadSingleLocale(
  databaseDir: string,
  requestedLocale: string,
  availableLocales: readonly string[],
  warnings: string[]
): { activeLocale: string; localeMap: Map<string, string> } {
  const localeMap = new Map<string, string>();
  const normalizedReq = requestedLocale.trim() || 'en';
  const localesDir = join(databaseDir, 'locales', 'global');
  const enFile = join(localesDir, 'en.json');

  let activeLocale = normalizedReq;
  let targetFile: string | null = null;

  if (!isSafeLocaleCode(normalizedReq)) {
    warnings.push(
      `Invalid locale "${normalizedReq}" rejected; fell back to "en".`
    );
    activeLocale = 'en';
    targetFile = existsSync(enFile) ? enFile : null;
  } else {
    const matched = availableLocales.find(
      (loc) => loc.toLowerCase() === normalizedReq.toLowerCase() && isSafeLocaleCode(loc)
    );
    if (matched) {
      activeLocale = matched;
      targetFile = join(localesDir, `${matched}.json`);
    } else {
      const directFile = join(localesDir, `${normalizedReq}.json`);
      if (availableLocales.length === 0 && existsSync(directFile)) {
        targetFile = directFile;
      } else if (normalizedReq.toLowerCase() !== 'en' && existsSync(enFile)) {
        warnings.push(
          `Locale "${normalizedReq}" not found; fell back to "en".`
        );
        activeLocale = 'en';
        targetFile = enFile;
      } else if (existsSync(directFile)) {
        targetFile = directFile;
      }
    }
  }

  if (!targetFile) {
    return { activeLocale, localeMap };
  }

  const raw = readOptionalJsonc(targetFile, warnings);
  if (isRecord(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') {
        localeMap.set(k, v);
      }
    }
  }

  return { activeLocale, localeMap };
}

function findStoryObjectiveLabelInStage(
  stageRaw: unknown,
  enLookup: ReadonlyMap<string, string>
): string | undefined {
  if (!Array.isArray(stageRaw)) {
    return undefined;
  }
  const directIds: string[] = [];
  for (const item of stageRaw) {
    if (!isRecord(item)) {
      continue;
    }
    const id = normalizeMongoId(item['id'] ?? item['_id']);
    if (id) {
      directIds.push(id);
    }
  }
  directIds.sort(ordinalCompare);
  for (const id of directIds) {
    const label = enLookup.get(id);
    if (label) {
      return label;
    }
  }

  const nested = new Set<string>();
  walkQuestConditions(stageRaw, (rawCond) => {
    const id = normalizeMongoId(rawCond['id'] ?? rawCond['_id']);
    if (id) {
      nested.add(id);
    }
  });
  for (const id of [...nested].sort(ordinalCompare)) {
    const label = enLookup.get(id);
    if (label) {
      return label;
    }
  }
  return undefined;
}

function resolveEmbeddedQuestEnName(
  quest: JsonRecord,
  questId: string,
  nameLocaleKey?: string
): string | undefined {
  const loc = getRecord(quest, 'localization');
  const en = loc ? getRecord(loc, 'en') : undefined;
  if (!en) {
    return undefined;
  }
  const direct =
    getNonEmptyString(en, `${questId} name`) ??
    (nameLocaleKey ? getNonEmptyString(en, nameLocaleKey) : undefined) ??
    getNonEmptyString(en, `${questId} Name`);
  if (direct) {
    return direct;
  }
  if (quest['isStoryQuest'] === true) {
    const enBareHex = new Map<string, string>();
    for (const [k, rawVal] of Object.entries(en)) {
      const norm = normalizeMongoId(k);
      if (norm && typeof rawVal === 'string' && rawVal.trim().length > 0) {
        enBareHex.set(norm, rawVal.trim());
      }
    }
    const conds = getRecord(quest, 'conditions');
    if (conds) {
      for (const stage of ['AvailableForFinish', 'AvailableForStart', 'AutoStart']) {
        const label = findStoryObjectiveLabelInStage(conds[stage], enBareHex);
        if (label) {
          return label;
        }
      }
    }
    const keys = Object.keys(en)
      .filter((k) => normalizeMongoId(k) !== null)
      .sort(ordinalCompare);
    for (const k of keys) {
      const v = getNonEmptyString(en, k);
      if (v) {
        return v;
      }
    }
  }
  return undefined;
}

export function loadFromSptData(
  source: DataSourceDescriptor,
  resolved: ResolvedSptDataPaths,
  requestedLocale: string
): SerializedIndexPayload {
  const started = performance.now();
  const warnings: string[] = [];
  const db = resolved.databaseDir;

  // 1. Lazy-load ONLY the single requested locale
  const availableLocales = listAvailableLocales(db);
  const { activeLocale, localeMap } = loadSingleLocale(
    db,
    requestedLocale,
    availableLocales,
    warnings
  );

  // 2. Load required templates/items.json
  const itemsPath = join(db, 'templates', 'items.json');
  if (!existsSync(itemsPath)) {
    throw new Error(`Required SPT items database missing: ${itemsPath}`);
  }
  const itemsRaw = readJsoncFile(itemsPath);
  if (!isRecord(itemsRaw)) {
    throw new Error(`Expected JSON object in ${itemsPath}`);
  }

  // 3. Load optional lightweight files (explicitly skipping looseLoot/staticLoot/staticAmmo/staticContainers/dialogue/bots/assort)
  const handbookRaw = readOptionalJsonc(join(db, 'templates', 'handbook.json'), warnings);
  const pricesRaw = readOptionalJsonc(join(db, 'templates', 'prices.json'), warnings);
  const customizationRaw = readOptionalJsonc(join(db, 'templates', 'customization.json'), warnings);
  const questsRaw = readOptionalJsonc(join(db, 'templates', 'quests.json'), warnings);
  const mainQuestsRaw = readOptionalJsonc(join(db, 'templates', 'mainQuests.json'), warnings);
  const mainQuestNotesRaw = readOptionalJsonc(join(db, 'templates', 'mainQuestNotes.json'), warnings);
  const achievementsRaw = readOptionalJsonc(join(db, 'templates', 'achievements.json'), warnings);
  const hideoutAreasRaw = readOptionalJsonc(join(db, 'hideout', 'areas.json'), warnings);
  const hideoutProdRaw = readOptionalJsonc(join(db, 'hideout', 'production.json'), warnings);
  const hideoutScavRaw = readOptionalJsonc(join(db, 'hideout', 'scavcase.json'), warnings);
  const hideoutCustRaw = readOptionalJsonc(join(db, 'hideout', 'customisation.json'), warnings);
  const globalsRaw = readOptionalJsonc(join(db, 'globals.json'), warnings);

  // Pre-extract handbook prices, handbook categories & flea prices for item enrichment
  const handbookPriceByItem = new Map<string, number>();
  const handbookCategoryByItem = new Map<string, string>();
  const handbookCategories: Array<{ id: string; parentId?: string }> = [];
  if (isRecord(handbookRaw)) {
    const cats = getArray(handbookRaw, 'Categories');
    if (cats) {
      for (const cat of cats) {
        if (!isRecord(cat)) {
          continue;
        }
        const id = normalizeMongoId(cat['Id']);
        if (id) {
          handbookCategories.push({
            id,
            parentId: normalizeMongoId(cat['ParentId']) ?? undefined,
          });
        }
      }
    }
    const hbItems = getArray(handbookRaw, 'Items');
    if (hbItems) {
      for (const hbItem of hbItems) {
        if (!isRecord(hbItem)) {
          continue;
        }
        const id = normalizeMongoId(hbItem['Id']);
        if (!id) {
          continue;
        }
        const price = getNumber(hbItem, 'Price');
        if (price !== undefined) {
          handbookPriceByItem.set(id, price);
        }
        const hbParentId = normalizeMongoId(hbItem['ParentId']);
        if (hbParentId) {
          handbookCategoryByItem.set(id, hbParentId);
        }
      }
    }
  }

  const fleaPriceByItem = new Map<string, number>();
  if (isRecord(pricesRaw)) {
    for (const [k, v] of Object.entries(pricesRaw)) {
      const id = normalizeMongoId(k);
      if (id && typeof v === 'number' && Number.isFinite(v)) {
        fleaPriceByItem.set(id, v);
      }
    }
  }

  const builder = new CatalogBuilder();

  // --- Priority 1a (TryAdd): ItemSlots & ItemPrototypes from items.json ---
  const parsedItems: NormalizedItemRecord[] = [];
  for (const [rawKey, rawVal] of Object.entries(itemsRaw)) {
    if (!isRecord(rawVal)) {
      continue;
    }
    const id = normalizeMongoId(rawVal['_id'] ?? rawKey);
    if (!id) {
      continue;
    }
    parsedItems.push({
      id,
      rawName: getNonEmptyString(rawVal, '_name'),
      parentId: normalizeMongoId(rawVal['_parent']) ?? undefined,
      type: getNonEmptyString(rawVal, '_type'),
      protoId: normalizeMongoId(rawVal['_proto']) ?? undefined,
      props: getRecord(rawVal, '_props'),
    });
  }
  indexItemSlotsAndProtos(parsedItems, localeMap, builder);

  // Customization protos (Priority 1c TryAdd)
  const parsedCustomizations: NormalizedCustomizationRecord[] = [];
  if (isRecord(customizationRaw)) {
    for (const [rawKey, rawVal] of Object.entries(customizationRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const id = normalizeMongoId(rawVal['_id'] ?? rawKey);
      if (!id) {
        continue;
      }
      parsedCustomizations.push({
        id,
        rawName: getNonEmptyString(rawVal, '_name'),
        parentId: normalizeMongoId(rawVal['_parent']) ?? undefined,
        type: getNonEmptyString(rawVal, '_type'),
        protoId: normalizeMongoId(rawVal['_proto']) ?? undefined,
        props: getRecord(rawVal, '_props'),
      });
    }
  }
  indexCustomizationProtos(parsedCustomizations, localeMap, builder);

  // --- Priority 1b (TryAdd): Story chapters, QuestConditions, QuestVariables ---
  const addStoryChapter = (chapterIdRaw: unknown): void => {
    const chId = normalizeMongoId(chapterIdRaw);
    if (!chId) {
      return;
    }
    builder.tryAdd({
      id: chId,
      kind: 'storyChapter',
      name: resolveLocaleText(localeMap, `${chId} name`, `${chId} Name`) ?? chId,
      source: 'vanilla',
    });
  };

  if (Array.isArray(mainQuestsRaw)) {
    for (const entry of mainQuestsRaw) {
      if (isRecord(entry)) {
        addStoryChapter(entry['id'] ?? entry['_id'] ?? entry['chapterId']);
      }
    }
  } else if (isRecord(mainQuestsRaw)) {
    const chapters = mainQuestsRaw['chapters'];
    if (Array.isArray(chapters)) {
      for (const ch of chapters) {
        if (isRecord(ch)) {
          addStoryChapter(ch['id'] ?? ch['_id'] ?? ch['chapterId']);
        }
      }
    } else if (isRecord(chapters)) {
      for (const [k, v] of Object.entries(chapters)) {
        addStoryChapter(k);
        if (isRecord(v)) {
          addStoryChapter(v['id'] ?? v['_id']);
        }
      }
    }
  }

  if (mainQuestNotesRaw !== undefined) {
    const noteItems: unknown[] = Array.isArray(mainQuestNotesRaw)
      ? mainQuestNotesRaw
      : isRecord(mainQuestNotesRaw) && Array.isArray(mainQuestNotesRaw['notes'])
        ? mainQuestNotesRaw['notes']
        : isRecord(mainQuestNotesRaw)
          ? Object.values(mainQuestNotesRaw)
          : [];
    for (const note of noteItems) {
      if (!isRecord(note)) {
        continue;
      }
      addStoryChapter(note['chapterId']);
      const noteId = normalizeMongoId(note['id'] ?? note['_id']);
      if (noteId) {
        builder.tryAdd({
          id: noteId,
          kind: 'storyChapter',
          name: resolveLocaleText(localeMap, `${noteId} name`, `${noteId} Name`) ?? 'Story Note',
          source: 'vanilla',
        });
      }
      const condIds = getArray(note, 'conditionIds');
      if (condIds) {
        for (const cid of condIds) {
          const norm = normalizeMongoId(cid);
          if (norm) {
            builder.tryAdd({
              id: norm,
              kind: 'questCondition',
              name: 'Story Note Condition',
              source: 'vanilla',
            });
          }
        }
      }
    }
  }

  // --- Traders & Suits (Priority 2 & 5) ---
  const traderNames = new Map<string, string>();
  const suitMetaBySuiteId = new Map<string, HoverMeta>();
  const tradersDir = join(db, 'traders');
  if (existsSync(tradersDir)) {
    let dirs: import('node:fs').Dirent[] = [];
    try {
      dirs = readdirSync(tradersDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      dirs = [];
    }
    for (const dir of dirs) {
      const baseRaw = readOptionalJsonc(join(tradersDir, dir.name, 'base.json'), warnings);
      if (!isRecord(baseRaw)) {
        continue;
      }
      const traderId = normalizeMongoId(baseRaw['_id'] ?? dir.name);
      if (!traderId) {
        continue;
      }
      // Suits (skip bearsuits.json and usecsuits.json per TraderReader.cs)
      const suitsRaw = readOptionalJsonc(join(tradersDir, dir.name, 'suits.json'), warnings);
      assembleTraderAndSuits({
        traderId,
        base: baseRaw,
        suitsRaw,
        suitOfferIdKey: '_id',
        localeMap,
        traderNames,
        suitMetaBySuiteId,
        builder,
        includeDescriptions: true,
      });
    }
  }

  // --- Priority 3: Handbook Categories ---
  for (const cat of handbookCategories) {
    builder.set({
      id: cat.id,
      kind: 'handbookCategory',
      name: resolveLocaleText(localeMap, cat.id, `${cat.id} Name`) ?? cat.id,
      parentId: cat.parentId,
      source: 'vanilla',
    });
  }

  // --- Priority 4: Locations (base.json only — never loot files) ---
  const locationNames = new Map<string, string>();
  const locationsDir = join(db, 'locations');
  if (existsSync(locationsDir)) {
    let dirs: import('node:fs').Dirent[] = [];
    try {
      dirs = readdirSync(locationsDir, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      dirs = [];
    }
    const rawLocs: NormalizedLocationRecord[] = [];
    for (const dir of dirs) {
      const baseRaw = readOptionalJsonc(join(locationsDir, dir.name, 'base.json'), warnings);
      if (!isRecord(baseRaw)) {
        continue;
      }
      const baseId = normalizeMongoId(baseRaw['_Id'] ?? baseRaw['_id'] ?? baseRaw['id']);
      if (!baseId) {
        continue;
      }
      const baseName =
        resolveLocaleText(localeMap, `${baseId} Name`) ??
        getNonEmptyString(baseRaw, 'Name') ??
        getNonEmptyString(baseRaw, 'Id') ??
        dir.name;
      rawLocs.push({
        id: baseId,
        mapKey: dir.name,
        baseName,
        desc: resolveLocaleText(localeMap, `${baseId} Description`),
        base: baseRaw,
      });
    }
    assembleLocations({ rawLocations: rawLocs, localeMap, locationNames, builder });
  }

  // --- Priority 6: Quests (+ conditions, variables, storyChapter) ---
  if (isRecord(questsRaw)) {
    const questNames = new Map<string, string>();
    for (const [rawKey, rawVal] of Object.entries(questsRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const questId = normalizeMongoId(rawVal['_id'] ?? rawKey);
      if (!questId) {
        continue;
      }
      const nameLocaleKey = getNonEmptyString(rawVal, 'name');
      const questName =
        resolveLocaleText(localeMap, nameLocaleKey, `${questId} name`, `${questId} Name`) ??
        resolveEmbeddedQuestEnName(rawVal, questId, nameLocaleKey) ??
        getNonEmptyString(rawVal, 'QuestName') ??
        questId;
      questNames.set(questId, questName);
    }

    for (const [rawKey, rawVal] of Object.entries(questsRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const questId = normalizeMongoId(rawVal['_id'] ?? rawKey);
      if (!questId) {
        continue;
      }
      assembleQuestEntityAndChildren({
        questId,
        questName: questNames.get(questId) ?? questId,
        questDesc: resolveLocaleText(
          localeMap,
          getNonEmptyString(rawVal, 'description'),
          `${questId} description`,
          `${questId} Description`
        ),
        rawQuest: rawVal,
        conditionStages: LIVE_QUEST_CONDITION_STAGES,
        rewardStages: LIVE_QUEST_REWARD_STAGES,
        traderNames,
        locationNames,
        questNames,
        localeMap,
        builder,
      });
    }
  }

  // --- Achievements (live SPT_Data templates/achievements.json) ---
  if (achievementsRaw !== undefined) {
    const achEntries: JsonRecord[] = [];
    if (Array.isArray(achievementsRaw)) {
      for (const el of achievementsRaw) {
        if (isRecord(el)) {
          achEntries.push(el);
        }
      }
    } else if (isRecord(achievementsRaw)) {
      for (const [k, v] of Object.entries(achievementsRaw)) {
        if (isRecord(v)) {
          achEntries.push({ id: v['id'] ?? v['_id'] ?? k, ...v });
        }
      }
    }
    for (const ach of achEntries) {
      const achId = normalizeMongoId(ach['id'] ?? ach['_id']);
      if (!achId) {
        continue;
      }
      const achName =
        resolveLocaleText(localeMap, `${achId} name`, `${achId} Name`) ??
        getNonEmptyString(ach, 'name') ??
        achId;
      const meta: Record<string, string | number | boolean> = {};
      const rarity = getNonEmptyString(ach, 'rarity');
      if (rarity) {
        meta['Rarity'] = rarity;
      }
      builder.set({
        id: achId,
        kind: 'achievement',
        name: achName,
        description: resolveLocaleText(
          localeMap,
          `${achId} description`,
          `${achId} Description`
        ),
        source: 'vanilla',
        meta: Object.keys(meta).length > 0 ? meta : undefined,
      });

      const conds = getRecord(ach, 'conditions');
      if (conds) {
        for (const stage of ['availableForFinish', 'AvailableForFinish', 'fail', 'Fail']) {
          extractRawQuestConditionsRecursive(conds[stage], achId, achName, builder);
        }
      }
    }
  }

  // --- Priority 6b: Hideout Areas, Recipes, ScavCase, Customisation ---
  if (Array.isArray(hideoutAreasRaw)) {
    for (const area of hideoutAreasRaw) {
      if (!isRecord(area)) {
        continue;
      }
      const areaId = normalizeMongoId(area['_id']);
      if (areaId) {
        assembleHideoutArea(areaId, area, localeMap, builder);
      }
    }
  }

  let hasScavRecipesInProd = false;
  if (isRecord(hideoutProdRaw)) {
    const recipes = getArray(hideoutProdRaw, 'recipes');
    if (recipes) {
      for (const rec of recipes) {
        if (!isRecord(rec)) {
          continue;
        }
        const recId = normalizeMongoId(rec['_id']);
        if (recId) {
          assembleHideoutRecipe(recId, rec, localeMap, builder);
        }
      }
    }

    const scavRecipes = getArray(hideoutProdRaw, 'scavRecipes');
    if (scavRecipes && scavRecipes.length > 0) {
      hasScavRecipesInProd = true;
      for (const scav of scavRecipes) {
        if (!isRecord(scav)) {
          continue;
        }
        const scavId = normalizeMongoId(scav['_id']);
        if (scavId) {
          assembleScavCaseRecipe(scavId, scav, localeMap, builder);
        }
      }
    }
  }

  if (!hasScavRecipesInProd && Array.isArray(hideoutScavRaw)) {
    for (const scav of hideoutScavRaw) {
      if (!isRecord(scav)) {
        continue;
      }
      const scavId = normalizeMongoId(scav['_id']);
      if (scavId) {
        assembleScavCaseRecipe(scavId, scav, localeMap, builder);
      }
    }
  }

  if (isRecord(hideoutCustRaw)) {
    for (const key of ['globals', 'slots']) {
      const list = getArray(hideoutCustRaw, key);
      if (!list) {
        continue;
      }
      for (const entry of list) {
        if (!isRecord(entry)) {
          continue;
        }
        const cid = normalizeMongoId(entry['id'] ?? entry['_id']);
        if (cid) {
          assembleHideoutCustomisation(cid, entry, localeMap, builder);
        }
      }
    }
  }

  // --- Priority 6c: Globals ItemPresets ---
  if (isRecord(globalsRaw)) {
    const presets = getRecord(globalsRaw, 'ItemPresets');
    if (presets) {
      for (const [rawKey, rawVal] of Object.entries(presets)) {
        if (!isRecord(rawVal)) {
          continue;
        }
        const presetId = normalizeMongoId(rawVal['_id'] ?? rawKey);
        if (!presetId) {
          continue;
        }
        const presetItems = getArray(rawVal, '_items');
        let rootTpl: string | undefined;
        if (presetItems && presetItems.length > 0 && isRecord(presetItems[0])) {
          rootTpl = normalizeMongoId(presetItems[0]['_tpl']) ?? undefined;
        }
        assembleItemPreset({
          presetId,
          rawName: getNonEmptyString(rawVal, '_name'),
          rootTpl,
          encTpl: normalizeMongoId(rawVal['_encyclopedia']) ?? undefined,
          rawPreset: rawVal,
          localeMap,
          builder,
        });
      }
    }
  }

  // --- Priority 6d: Customization / CustomizationNode ---
  assembleCustomizationEntities({
    customizations: parsedCustomizations,
    localeMap,
    suitMetaBySuiteId,
    builder,
    includeDescriptions: true,
  });

  // Pre-load optional configs/*.json once so ragfair.json can inform Item Flea blacklists
  // while keeping Priority 8 (config-referenced IDs) strictly below Priority 7 (Items / Nodes).
  const loadedConfigs: Array<{ fileName: string; raw: unknown }> = [];
  let ragfairConfigRaw: unknown;
  const configsDir = join(resolved.dataRoot, 'configs');
  if (existsSync(configsDir)) {
    let entries: import('node:fs').Dirent[] = [];
    try {
      entries = readdirSync(configsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      const cfgRaw = readOptionalJsonc(join(configsDir, entry.name), warnings);
      if (cfgRaw !== undefined) {
        loadedConfigs.push({ fileName: entry.name, raw: cfgRaw });
        if (entry.name.toLowerCase() === 'ragfair.json') {
          ragfairConfigRaw = cfgRaw;
        }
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
    includeDescriptions: true,
  });

  // --- Priority 8 (lowest, TryAdd): Config-referenced 24-hex IDs ---
  for (const { fileName, raw } of loadedConfigs) {
    extractConfigIds(fileName, raw, localeMap, builder);
  }

  return builder.buildPayload({
    source,
    locale: activeLocale,
    availableLocales,
    elapsedMs: Math.round(performance.now() - started),
    fromCache: false,
    warnings,
  });
}
