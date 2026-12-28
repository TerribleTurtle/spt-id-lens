import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CatalogBuilder,
  disambiguateLocationNames,
  extractConfigIds,
  extractItemSlots,
  extractProtosRecursive,
  extractRawQuestConditionsRecursive,
  getEntityKindForTemplate,
  recordQuestVariableTargets,
  resolveLocaleText,
} from './catalogHelpers.js';
import {
  buildCustomizationHoverMeta,
  buildHideoutAreaHoverMeta,
  buildHideoutRecipeHoverMeta,
  buildItemHoverMeta,
  buildItemPresetHoverMeta,
  buildLocationHoverMeta,
  buildQuestHoverMeta,
  buildScavCaseHoverMeta,
  buildSuitHoverMeta,
  buildTraderHoverMeta,
  extractStimulatorBuffsFromGlobals,
  parseFiniteNumber,
  type HoverMeta,
} from './hoverStats.js';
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
import { listAvailableLocales, type ResolvedSptDataPaths } from './paths.js';
import type { DataSourceDescriptor, SerializedIndexPayload } from './types.js';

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

const SAFE_LOCALE_CODE_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function isSafeLocaleCode(locale: string): boolean {
  return SAFE_LOCALE_CODE_RE.test(locale);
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

function ordinalCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectNestedConditionIds(rawList: unknown, out: Set<string>): void {
  if (!Array.isArray(rawList)) {
    return;
  }
  for (const item of rawList) {
    if (!isRecord(item)) {
      continue;
    }
    const id = normalizeMongoId(item['id'] ?? item['_id']);
    if (id) {
      out.add(id);
    }
    const counter = getRecord(item, 'counter');
    if (counter) {
      collectNestedConditionIds(counter['conditions'], out);
    }
    collectNestedConditionIds(item['visibilityConditions'], out);
  }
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
  for (const item of stageRaw) {
    if (!isRecord(item)) {
      continue;
    }
    const counter = getRecord(item, 'counter');
    if (counter) {
      collectNestedConditionIds(counter['conditions'], nested);
    }
    collectNestedConditionIds(item['visibilityConditions'], nested);
  }
  for (const id of [...nested].sort(ordinalCompare)) {
    const label = enLookup.get(id);
    if (label) {
      return label;
    }
  }
  return undefined;
}

function resolveEmbeddedQuestEnName(quest: JsonRecord, questId: string, nameLocaleKey?: string): string | undefined {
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
          const parentId = normalizeMongoId(cat['ParentId']) ?? undefined;
          handbookCategories.push({ id, parentId });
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

  // Helper to resolve item display name for child/parent references
  const itemDisplayName = (id: string, fallback?: string): string =>
    resolveLocaleText(localeMap, `${id} Name`) ?? fallback ?? id;

  const builder = new CatalogBuilder();

  // --- Priority 1a (TryAdd): ItemSlots & ItemPrototypes from items.json ---
  const parsedItems: Array<{
    id: string;
    rawName?: string;
    parentId?: string;
    type?: string;
    protoId?: string;
    props?: JsonRecord;
  }> = [];

  for (const [rawKey, rawVal] of Object.entries(itemsRaw)) {
    if (!isRecord(rawVal)) {
      continue;
    }
    const id = normalizeMongoId(rawVal['_id'] ?? rawKey);
    if (!id) {
      continue;
    }
    const rawName = getNonEmptyString(rawVal, '_name');
    const parentId = normalizeMongoId(rawVal['_parent']) ?? undefined;
    const type = getNonEmptyString(rawVal, '_type');
    const protoId = normalizeMongoId(rawVal['_proto']) ?? undefined;
    const props = getRecord(rawVal, '_props');
    parsedItems.push({ id, rawName, parentId, type, protoId, props });

    const ownerName = itemDisplayName(id, rawName);
    extractItemSlots(props, ownerName, id, builder);
    if (protoId) {
      builder.tryAdd({
        id: protoId,
        kind: 'itemPrototype',
        name: `${ownerName} prototype`,
        parentId: id,
        parentName: ownerName,
        source: 'vanilla',
      });
    }
    if (props) {
      extractProtosRecursive(props, ownerName, id, builder);
    }
  }

  // Customization protos (Priority 1c TryAdd)
  const parsedCustomizations: Array<{
    id: string;
    rawName?: string;
    parentId?: string;
    type?: string;
    protoId?: string;
    props?: JsonRecord;
  }> = [];
  if (isRecord(customizationRaw)) {
    for (const [rawKey, rawVal] of Object.entries(customizationRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const id = normalizeMongoId(rawVal['_id'] ?? rawKey);
      if (!id) {
        continue;
      }
      const rawName = getNonEmptyString(rawVal, '_name');
      const parentId = normalizeMongoId(rawVal['_parent']) ?? undefined;
      const type = getNonEmptyString(rawVal, '_type');
      const protoId = normalizeMongoId(rawVal['_proto']) ?? undefined;
      const props = getRecord(rawVal, '_props');
      parsedCustomizations.push({ id, rawName, parentId, type, protoId, props });

      const custName =
        resolveLocaleText(localeMap, `${id} Name`, `${id} name`) ??
        rawName ??
        (props ? getNonEmptyString(props, 'Name') : undefined) ??
        id;
      if (protoId) {
        builder.tryAdd({
          id: protoId,
          kind: 'itemPrototype',
          name: `${custName} prototype`,
          parentId: id,
          parentName: custName,
          source: 'vanilla',
        });
      }
      if (props) {
        extractProtosRecursive(props, custName, id, builder);
      }
    }
  }

  // --- Priority 1b (TryAdd): Story chapters, QuestConditions, QuestVariables ---
  const addStoryChapter = (chapterIdRaw: unknown): void => {
    const chId = normalizeMongoId(chapterIdRaw);
    if (!chId) {
      return;
    }
    const chName =
      resolveLocaleText(localeMap, `${chId} name`, `${chId} Name`) ?? chId;
    builder.tryAdd({
      id: chId,
      kind: 'storyChapter',
      name: chName,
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
  const resolveLocaleItemName = (id: string): string | undefined =>
    resolveLocaleText(localeMap, `${id} Name`);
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
      const rawNick = getNonEmptyString(baseRaw, 'nickname');
      const traderName =
        resolveLocaleText(localeMap, `${traderId} Nickname`) ?? rawNick ?? traderId;
      traderNames.set(traderId, traderName);

      // Suits (skip bearsuits.json and usecsuits.json per TraderReader.cs)
      const suitsRaw = readOptionalJsonc(join(tradersDir, dir.name, 'suits.json'), warnings);
      const uniqueSuiteIds = new Set<string>();
      const validSuits: Array<{ suiteId: string; offerId: string | null; raw: JsonRecord }> = [];
      const fallbackOfferOnlySuits: Array<{ offerId: string; raw: JsonRecord }> = [];

      if (Array.isArray(suitsRaw)) {
        for (const suit of suitsRaw) {
          if (!isRecord(suit)) {
            continue;
          }
          const suiteId = normalizeMongoId(suit['suiteId']);
          const offerId = normalizeMongoId(suit['_id']);
          if (suiteId) {
            uniqueSuiteIds.add(suiteId);
            validSuits.push({ suiteId, offerId, raw: suit });
          } else if (offerId) {
            fallbackOfferOnlySuits.push({ offerId, raw: suit });
          }
        }
      }
      validSuits.sort(
        (a, b) =>
          ordinalCompare(a.suiteId, b.suiteId) ||
          ordinalCompare(a.offerId ?? '', b.offerId ?? '')
      );

      const traderMeta = buildTraderHoverMeta({
        base: baseRaw,
        uniqueSuitCount: uniqueSuiteIds.size,
      });
      builder.set({
        id: traderId,
        kind: 'trader',
        name: traderName,
        description: resolveLocaleText(localeMap, `${traderId} Description`),
        source: 'vanilla',
        meta: Object.keys(traderMeta).length > 0 ? traderMeta : undefined,
      });

      for (const { suiteId, offerId, raw: suit } of validSuits) {
        const suitName = resolveLocaleText(localeMap, `${suiteId} Name`) ?? suiteId;
        const suitMeta = buildSuitHoverMeta({
          rawSuit: suit,
          resolveItemName: resolveLocaleItemName,
        });
        const optSuitMeta = Object.keys(suitMeta).length > 0 ? suitMeta : undefined;
        if (optSuitMeta && !suitMetaBySuiteId.has(suiteId)) {
          suitMetaBySuiteId.set(suiteId, optSuitMeta);
        }
        builder.set({
          id: suiteId,
          kind: 'suit',
          name: suitName,
          parentId: traderId,
          parentName: traderName,
          source: 'vanilla',
          meta: suitMetaBySuiteId.get(suiteId),
        });
        if (offerId && offerId !== suiteId) {
          builder.tryAdd({
            id: offerId,
            kind: 'suit',
            name: `${suitName} (offer)`,
            parentId: traderId,
            parentName: traderName,
            source: 'vanilla',
            meta: optSuitMeta,
          });
        }
      }
      for (const { offerId, raw: suit } of fallbackOfferOnlySuits) {
        const suitMeta = buildSuitHoverMeta({
          rawSuit: suit,
          resolveItemName: resolveLocaleItemName,
        });
        builder.tryAdd({
          id: offerId,
          kind: 'suit',
          name: resolveLocaleText(localeMap, `${offerId} Name`) ?? offerId,
          parentId: traderId,
          parentName: traderName,
          source: 'vanilla',
          meta: Object.keys(suitMeta).length > 0 ? suitMeta : undefined,
        });
      }
    }
  }

  // --- Priority 3: Handbook Categories ---
  for (const cat of handbookCategories) {
    const catName =
      resolveLocaleText(localeMap, cat.id, `${cat.id} Name`) ?? cat.id;
    builder.set({
      id: cat.id,
      kind: 'handbookCategory',
      name: catName,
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
    const rawLocs: Array<{
      id: string;
      mapKey: string;
      baseName: string;
      desc?: string;
      baseRaw: JsonRecord;
    }> = [];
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
      const desc = resolveLocaleText(localeMap, `${baseId} Description`);
      rawLocs.push({ id: baseId, mapKey: dir.name, baseName, desc, baseRaw });
    }
    const disambiguated = disambiguateLocationNames(rawLocs);
    for (const loc of rawLocs) {
      const displayName = disambiguated.get(loc.id) ?? loc.baseName;
      locationNames.set(loc.id, displayName);
      builder.set({
        id: loc.id,
        kind: 'location',
        name: displayName,
        description: loc.desc,
        source: 'vanilla',
        meta: buildLocationHoverMeta({
          mapKey: loc.mapKey,
          base: loc.baseRaw,
          resolveItemName: resolveLocaleItemName,
        }),
      });
    }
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
      const questName = questNames.get(questId) ?? questId;
      const questDesc = resolveLocaleText(
        localeMap,
        getNonEmptyString(rawVal, 'description'),
        `${questId} description`,
        `${questId} Description`
      );
      const traderId = normalizeMongoId(rawVal['traderId']) ?? undefined;
      const traderName = traderId ? traderNames.get(traderId) : undefined;
      const meta: Record<string, string | number | boolean> = {};
      if (traderName) {
        meta['Trader'] = traderName;
      } else if (traderId) {
        meta['Trader'] = traderId;
      }
      const qType = getNonEmptyString(rawVal, 'type');
      if (qType) {
        meta['Type'] = qType;
      }
      Object.assign(
        meta,
        buildQuestHoverMeta({
          rawQuest: rawVal,
          resolveLocationName: (id) => locationNames.get(id),
          resolveQuestName: (id) => questNames.get(id),
        })
      );

      builder.set({
        id: questId,
        kind: 'quest',
        name: questName,
        description: questDesc,
        parentId: traderId,
        parentName: traderName,
        source: 'vanilla',
        meta: Object.keys(meta).length > 0 ? meta : undefined,
      });

      const conds = getRecord(rawVal, 'conditions');
      if (conds) {
        for (const stage of ['AvailableForStart', 'AvailableForFinish', 'Fail', 'AutoStart']) {
          extractRawQuestConditionsRecursive(conds[stage], questId, questName, builder);
        }
      }

      const rewards = getRecord(rawVal, 'rewards');
      if (rewards) {
        for (const stage of ['Started', 'Success', 'Fail']) {
          const list = getArray(rewards, stage);
          if (!list) {
            continue;
          }
          for (const rew of list) {
            if (!isRecord(rew)) {
              continue;
            }
            const rewType = getNonEmptyString(rew, 'type');
            if (rewType === 'GlobalVariable') {
              recordQuestVariableTargets(rew['target'], questId, questName, builder);
            } else if (rewType === 'Achievement') {
              const achId = normalizeMongoId(rew['target']);
              if (achId) {
                builder.tryAdd({
                  id: achId,
                  kind: 'achievement',
                  name: resolveLocaleText(localeMap, `${achId} name`, `${achId} Name`) ?? achId,
                  source: 'vanilla',
                });
              }
            }
          }
        }
      }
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
      const achDesc = resolveLocaleText(
        localeMap,
        `${achId} description`,
        `${achId} Description`
      );
      const meta: Record<string, string | number | boolean> = {};
      const rarity = getNonEmptyString(ach, 'rarity');
      if (rarity) {
        meta['Rarity'] = rarity;
      }
      builder.set({
        id: achId,
        kind: 'achievement',
        name: achName,
        description: achDesc,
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
      if (!areaId) {
        continue;
      }
      const areaType = getNumber(area, 'type');
      const areaName =
        (areaType !== undefined
          ? resolveLocaleText(localeMap, `hideout_area_${areaType}_name`)
          : undefined) ??
        (areaType !== undefined ? `Area ${areaType}` : areaId);
      const areaMeta: Record<string, string | number | boolean> = {};
      if (areaType !== undefined) {
        areaMeta['AreaType'] = areaType;
      }
      Object.assign(areaMeta, buildHideoutAreaHoverMeta(area));
      builder.set({
        id: areaId,
        kind: 'hideoutArea',
        name: areaName,
        source: 'vanilla',
        meta: Object.keys(areaMeta).length > 0 ? areaMeta : undefined,
      });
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
        if (!recId) {
          continue;
        }
        const endProduct = normalizeMongoId(rec['endProduct']);
        const productName = endProduct ? itemDisplayName(endProduct) : recId;
        const areaType = getNumber(rec, 'areaType');
        const meta: Record<string, string | number | boolean> = {};
        if (areaType !== undefined) {
          const aName = resolveLocaleText(localeMap, `hideout_area_${areaType}_name`);
          meta['Station'] = aName ?? `Area ${areaType}`;
        }
        const rawCount = parseFiniteNumber(rec['count']);
        meta['Count'] = rawCount !== undefined ? Math.trunc(rawCount) : 1;
        Object.assign(meta, buildHideoutRecipeHoverMeta(rec));
        builder.set({
          id: recId,
          kind: 'hideoutRecipe',
          name: `Craft: ${productName}`,
          parentId: endProduct ?? undefined,
          parentName: endProduct ? productName : undefined,
          source: 'vanilla',
          meta: Object.keys(meta).length > 0 ? meta : undefined,
        });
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
        if (!scavId) {
          continue;
        }
        const scavMeta = buildScavCaseHoverMeta({
          rawRecipe: scav,
          resolveItemName: resolveLocaleItemName,
        });
        builder.set({
          id: scavId,
          kind: 'hideoutRecipe',
          name: 'Scav Case Recipe',
          source: 'vanilla',
          meta: Object.keys(scavMeta).length > 0 ? scavMeta : undefined,
        });
      }
    }
  }

  if (!hasScavRecipesInProd && Array.isArray(hideoutScavRaw)) {
    for (const scav of hideoutScavRaw) {
      if (!isRecord(scav)) {
        continue;
      }
      const scavId = normalizeMongoId(scav['_id']);
      if (!scavId) {
        continue;
      }
      const scavMeta = buildScavCaseHoverMeta({
        rawRecipe: scav,
        resolveItemName: resolveLocaleItemName,
      });
      builder.set({
        id: scavId,
        kind: 'hideoutRecipe',
        name: 'Scav Case Recipe',
        source: 'vanilla',
        meta: Object.keys(scavMeta).length > 0 ? scavMeta : undefined,
      });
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
        if (!cid) {
          continue;
        }
        const itemId = normalizeMongoId(entry['itemId']);
        const sysName = getNonEmptyString(entry, 'systemName');
        const label =
          (itemId ? itemDisplayName(itemId) : undefined) ??
          sysName ??
          cid;
        builder.set({
          id: cid,
          kind: 'hideoutCustomisation',
          name: label,
          source: 'vanilla',
        });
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
        const rawName = getNonEmptyString(rawVal, '_name');
        const encTpl = normalizeMongoId(rawVal['_encyclopedia']) ?? undefined;
        const presetItems = getArray(rawVal, '_items');
        let rootTpl: string | undefined;
        if (presetItems && presetItems.length > 0 && isRecord(presetItems[0])) {
          rootTpl = normalizeMongoId(presetItems[0]['_tpl']) ?? undefined;
        }
        const resolvedName =
          resolveLocaleText(localeMap, presetId, `${presetId} Name`) ??
          rawName ??
          (rootTpl ? `${itemDisplayName(rootTpl)} preset` : undefined) ??
          (encTpl ? `${itemDisplayName(encTpl)} preset` : undefined) ??
          presetId;
        const presetMeta = buildItemPresetHoverMeta({ rawPreset: rawVal });
        builder.set({
          id: presetId,
          kind: 'itemPreset',
          name: resolvedName,
          shortName: resolveLocaleText(localeMap, `${presetId} ShortName`),
          parentId: rootTpl ?? encTpl,
          parentName: rootTpl ? itemDisplayName(rootTpl) : undefined,
          source: 'vanilla',
          meta: Object.keys(presetMeta).length > 0 ? presetMeta : undefined,
        });
      }
    }
  }

  // --- Priority 6d: Customization / CustomizationNode ---
  for (const cust of parsedCustomizations) {
    const kind = getEntityKindForTemplate(cust.type, 'customizationNode', 'customization');
    const name =
      resolveLocaleText(localeMap, `${cust.id} Name`, `${cust.id} name`) ??
      cust.rawName ??
      (cust.props ? getNonEmptyString(cust.props, 'Name') : undefined) ??
      cust.id;
    const custMeta =
      kind === 'customization'
        ? buildCustomizationHoverMeta({
            props: cust.props,
            mergedSuitMeta: suitMetaBySuiteId.get(cust.id),
          })
        : {};
    builder.set({
      id: cust.id,
      kind,
      name,
      shortName: resolveLocaleText(localeMap, `${cust.id} ShortName`),
      description: resolveLocaleText(localeMap, `${cust.id} Description`),
      parentId: cust.parentId,
      source: 'vanilla',
      meta: Object.keys(custMeta).length > 0 ? custMeta : undefined,
    });
  }

  // --- Priority 7 (highest): Items / Nodes ---
  const stimulatorBuffsByKey = extractStimulatorBuffsFromGlobals(globalsRaw);
  const parentNameLookup = new Map<string, string>();
  const parentById = new Map<string, string>();
  const propsById = new Map<string, JsonRecord>();
  for (const item of parsedItems) {
    const resolvedName =
      resolveLocaleText(localeMap, `${item.id} Name`) ?? item.rawName ?? item.id;
    parentNameLookup.set(item.id, resolvedName);
    if (item.parentId) {
      parentById.set(item.id, item.parentId);
    }
    if (item.props) {
      propsById.set(item.id, item.props);
    }
  }

  for (const item of parsedItems) {
    const kind = getEntityKindForTemplate(item.type, 'node', 'item');
    const name = parentNameLookup.get(item.id) ?? item.id;
    const shortName = resolveLocaleText(localeMap, `${item.id} ShortName`);
    const description = resolveLocaleText(localeMap, `${item.id} Description`);
    const parentName = item.parentId ? parentNameLookup.get(item.parentId) : undefined;
    const handbookCategoryId =
      kind === 'item' ? handbookCategoryByItem.get(item.id) : undefined;

    const meta: Record<string, string | number | boolean> = {};
    const hbPrice = handbookPriceByItem.get(item.id);
    if (hbPrice !== undefined) {
      meta['Handbook'] = `${hbPrice.toLocaleString('en-US')} ₽`;
    }
    const fleaBlacklisted = kind === 'item' && item.props?.['CanSellOnRagfair'] === false;
    const fleaPrice = fleaPriceByItem.get(item.id);
    if (fleaPrice !== undefined) {
      meta['Flea'] = fleaBlacklisted
        ? `${fleaPrice.toLocaleString('en-US')} ₽ (blacklisted)`
        : `${fleaPrice.toLocaleString('en-US')} ₽`;
    } else if (fleaBlacklisted) {
      meta['Flea'] = 'Blacklisted';
    }
    if (item.props) {
      const w = getNumber(item.props, 'Width');
      const h = getNumber(item.props, 'Height');
      const stackMax =
        kind === 'item' ? parseFiniteNumber(item.props['StackMaxSize']) : undefined;
      if (w !== undefined && h !== undefined) {
        meta['Size'] =
          stackMax !== undefined && stackMax > 1
            ? `${w}×${h} · Stack ${Math.trunc(stackMax).toLocaleString('en-US')}`
            : `${w}×${h}`;
      }
      if (item.props['QuestItem'] === true) {
        meta['QuestItem'] = true;
      }
      if (kind === 'item') {
        Object.assign(
          meta,
          buildItemHoverMeta({
            id: item.id,
            props: item.props,
            parentById,
            propsById,
            nameById: parentNameLookup,
            stimulatorBuffsByKey,
          })
        );
      }
    }

    builder.set({
      id: item.id,
      kind,
      name,
      shortName: shortName !== name ? shortName : undefined,
      description,
      parentId: item.parentId,
      parentName,
      handbookCategoryId,
      source: 'vanilla',
      meta: Object.keys(meta).length > 0 ? meta : undefined,
    });
  }

  // --- Priority 8 (lowest, TryAdd): Config-referenced 24-hex IDs ---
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
        extractConfigIds(entry.name, cfgRaw, localeMap, builder);
      }
    }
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
