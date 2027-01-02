import {
  disambiguateLocationNames,
  extractItemSlots,
  extractProtosRecursive,
  extractRawQuestConditionsRecursive,
  getEntityKindForTemplate,
  recordQuestVariableTargets,
  resolveLocaleText,
  type CatalogBuilder,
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
  type JsonRecord,
} from './json.js';

export function ordinalCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const AMMO_BOX_BASECLASS_ID = '543be5cb4bdc2deb348b4568';

export interface RagfairBlacklistRules {
  enableBsgList: boolean;
  customIds: ReadonlySet<string>;
  customCategoryIds: ReadonlySet<string>;
  damagedAmmoPacks: boolean;
}

export function extractRagfairBlacklistRules(ragfairRaw: unknown): RagfairBlacklistRules {
  const customIds = new Set<string>();
  const customCategoryIds = new Set<string>();
  let enableBsgList = true;
  let damagedAmmoPacks = false;

  const root = isRecord(ragfairRaw) ? ragfairRaw : undefined;
  const dynamic = root ? getRecord(root, 'dynamic') : undefined;
  const bl = dynamic ? getRecord(dynamic, 'blacklist') : undefined;
  if (bl) {
    if (typeof bl['enableBsgList'] === 'boolean') {
      enableBsgList = bl['enableBsgList'];
    }
    const customArr = getArray(bl, 'custom');
    if (customArr) {
      for (const entry of customArr) {
        const id = normalizeMongoId(entry);
        if (id) {
          customIds.add(id);
        }
      }
    }
    if (bl['enableCustomItemCategoryList'] === true) {
      const catArr = getArray(bl, 'customItemCategoryList');
      if (catArr) {
        for (const entry of catArr) {
          const id = normalizeMongoId(entry);
          if (id) {
            customCategoryIds.add(id);
          }
        }
      }
    }
    if (bl['damagedAmmoPacks'] === true) {
      damagedAmmoPacks = true;
    }
  }

  return { enableBsgList, customIds, customCategoryIds, damagedAmmoPacks };
}

function resolveItemDisplayName(
  localeMap: ReadonlyMap<string, string>,
  id: string,
  fallback?: string
): string {
  return resolveLocaleText(localeMap, `${id} Name`) ?? fallback ?? id;
}

export interface NormalizedItemRecord {
  id: string;
  rawName?: string;
  parentId?: string;
  type?: string;
  protoId?: string;
  width?: number;
  height?: number;
  questItem?: boolean;
  canSellOnRagfair?: boolean;
  props?: JsonRecord;
}

export interface NormalizedCustomizationRecord {
  id: string;
  rawName?: string;
  parentId?: string;
  type?: string;
  protoId?: string;
  props?: JsonRecord;
}

export interface NormalizedLocationRecord {
  id: string;
  mapKey: string;
  baseName: string;
  desc?: string;
  base: JsonRecord;
  bossSpawns?: readonly unknown[];
  exits?: readonly unknown[];
  secretExits?: readonly unknown[];
}

export function indexItemSlotsAndProtos(
  items: readonly NormalizedItemRecord[],
  localeMap: ReadonlyMap<string, string>,
  builder: CatalogBuilder
): void {
  for (const item of items) {
    const ownerName = resolveItemDisplayName(localeMap, item.id, item.rawName);
    extractItemSlots(item.props, ownerName, item.id, builder);
    if (item.protoId) {
      builder.tryAdd({
        id: item.protoId,
        kind: 'itemPrototype',
        name: `${ownerName} prototype`,
        parentId: item.id,
        parentName: ownerName,
        source: 'vanilla',
      });
    }
    if (item.props) {
      extractProtosRecursive(item.props, ownerName, item.id, builder);
    }
  }
}

export function indexCustomizationProtos(
  customizations: readonly NormalizedCustomizationRecord[],
  localeMap: ReadonlyMap<string, string>,
  builder: CatalogBuilder
): void {
  for (const cust of customizations) {
    const custName =
      resolveLocaleText(localeMap, `${cust.id} Name`, `${cust.id} name`) ??
      cust.rawName ??
      (cust.props ? getNonEmptyString(cust.props, 'Name') : undefined) ??
      cust.id;
    if (cust.protoId) {
      builder.tryAdd({
        id: cust.protoId,
        kind: 'itemPrototype',
        name: `${custName} prototype`,
        parentId: cust.id,
        parentName: custName,
        source: 'vanilla',
      });
    }
    if (cust.props) {
      extractProtosRecursive(cust.props, custName, cust.id, builder);
    }
  }
}

export function assembleTraderAndSuits(params: {
  traderId: string;
  base: JsonRecord | undefined;
  suitsRaw: unknown;
  suitOfferIdKey: '_id' | 'id';
  localeMap: ReadonlyMap<string, string>;
  traderNames: Map<string, string>;
  suitMetaBySuiteId: Map<string, HoverMeta>;
  builder: CatalogBuilder;
  includeDescriptions: boolean;
}): void {
  const {
    traderId,
    base,
    suitsRaw,
    suitOfferIdKey,
    localeMap,
    traderNames,
    suitMetaBySuiteId,
    builder,
    includeDescriptions,
  } = params;
  const resolveLocaleItemName = (id: string): string | undefined =>
    resolveLocaleText(localeMap, `${id} Name`);
  const rawNick = base ? getNonEmptyString(base, 'nickname') : undefined;
  const traderName =
    resolveLocaleText(localeMap, `${traderId} Nickname`) ?? rawNick ?? traderId;
  traderNames.set(traderId, traderName);

  const uniqueSuiteIds = new Set<string>();
  const validSuits: Array<{ suiteId: string; offerId: string | null; raw: JsonRecord }> = [];
  const fallbackOfferOnlySuits: Array<{ offerId: string; raw: JsonRecord }> = [];

  if (Array.isArray(suitsRaw)) {
    for (const suit of suitsRaw) {
      if (!isRecord(suit)) {
        continue;
      }
      const suiteId = normalizeMongoId(suit['suiteId']);
      const offerId = normalizeMongoId(suit[suitOfferIdKey]);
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
    base,
    uniqueSuitCount: uniqueSuiteIds.size,
  });
  builder.set({
    id: traderId,
    kind: 'trader',
    name: traderName,
    description: includeDescriptions
      ? resolveLocaleText(localeMap, `${traderId} Description`)
      : undefined,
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

export function assembleLocations(params: {
  rawLocations: readonly NormalizedLocationRecord[];
  localeMap: ReadonlyMap<string, string>;
  locationNames: Map<string, string>;
  builder: CatalogBuilder;
}): void {
  const { rawLocations, localeMap, locationNames, builder } = params;
  const resolveLocaleItemName = (id: string): string | undefined =>
    resolveLocaleText(localeMap, `${id} Name`);
  const disambiguated = disambiguateLocationNames([...rawLocations]);
  for (const loc of rawLocations) {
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
        base: loc.base,
        bossSpawns: loc.bossSpawns,
        exits: loc.exits,
        secretExits: loc.secretExits,
        resolveItemName: resolveLocaleItemName,
      }),
    });
  }
}

export function assembleQuestEntityAndChildren(params: {
  questId: string;
  questName: string;
  questDesc?: string;
  rawQuest: JsonRecord;
  conditionStages: readonly string[];
  rewardStages: readonly string[];
  traderNames: ReadonlyMap<string, string>;
  locationNames: ReadonlyMap<string, string>;
  questNames: ReadonlyMap<string, string>;
  localeMap: ReadonlyMap<string, string>;
  builder: CatalogBuilder;
}): void {
  const {
    questId,
    questName,
    questDesc,
    rawQuest,
    conditionStages,
    rewardStages,
    traderNames,
    locationNames,
    questNames,
    localeMap,
    builder,
  } = params;

  const traderId = normalizeMongoId(rawQuest['traderId']) ?? undefined;
  const traderName = traderId ? traderNames.get(traderId) : undefined;
  const meta: Record<string, string | number | boolean> = {};
  if (traderName) {
    meta['Trader'] = traderName;
  } else if (traderId) {
    meta['Trader'] = traderId;
  }
  const qType = getNonEmptyString(rawQuest, 'type');
  if (qType) {
    meta['Type'] = qType;
  }
  Object.assign(
    meta,
    buildQuestHoverMeta({
      rawQuest,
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

  const conds = getRecord(rawQuest, 'conditions');
  if (conds) {
    for (const stage of conditionStages) {
      extractRawQuestConditionsRecursive(conds[stage], questId, questName, builder);
    }
  }

  const rewards = getRecord(rawQuest, 'rewards');
  if (rewards) {
    for (const stage of rewardStages) {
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

export function assembleHideoutArea(
  areaId: string,
  rawArea: JsonRecord,
  localeMap: ReadonlyMap<string, string>,
  builder: CatalogBuilder
): void {
  const areaType = getNumber(rawArea, 'type');
  const areaName =
    (areaType !== undefined
      ? resolveLocaleText(localeMap, `hideout_area_${areaType}_name`)
      : undefined) ??
    (areaType !== undefined ? `Area ${areaType}` : areaId);
  const areaMeta: Record<string, string | number | boolean> = {};
  if (areaType !== undefined) {
    areaMeta['AreaType'] = areaType;
  }
  Object.assign(areaMeta, buildHideoutAreaHoverMeta(rawArea));
  builder.set({
    id: areaId,
    kind: 'hideoutArea',
    name: areaName,
    source: 'vanilla',
    meta: Object.keys(areaMeta).length > 0 ? areaMeta : undefined,
  });
}

export function assembleHideoutRecipe(
  recId: string,
  rawRecipe: JsonRecord,
  localeMap: ReadonlyMap<string, string>,
  builder: CatalogBuilder
): void {
  const endProduct = normalizeMongoId(rawRecipe['endProduct']);
  const productName = endProduct ? resolveItemDisplayName(localeMap, endProduct) : recId;
  const areaType = getNumber(rawRecipe, 'areaType');
  const meta: Record<string, string | number | boolean> = {};
  if (areaType !== undefined) {
    meta['Station'] =
      resolveLocaleText(localeMap, `hideout_area_${areaType}_name`) ?? `Area ${areaType}`;
  }
  const rawCount = parseFiniteNumber(rawRecipe['count']);
  meta['Count'] = rawCount !== undefined ? Math.trunc(rawCount) : 1;
  Object.assign(meta, buildHideoutRecipeHoverMeta(rawRecipe));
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

export function assembleScavCaseRecipe(
  scavId: string,
  rawRecipe: JsonRecord | undefined,
  localeMap: ReadonlyMap<string, string>,
  builder: CatalogBuilder
): void {
  const scavMeta = rawRecipe
    ? buildScavCaseHoverMeta({
        rawRecipe,
        resolveItemName: (id) => resolveLocaleText(localeMap, `${id} Name`),
      })
    : {};
  builder.set({
    id: scavId,
    kind: 'hideoutRecipe',
    name: 'Scav Case Recipe',
    source: 'vanilla',
    meta: Object.keys(scavMeta).length > 0 ? scavMeta : undefined,
  });
}

export function assembleHideoutCustomisation(
  cid: string,
  rawEntry: JsonRecord,
  localeMap: ReadonlyMap<string, string>,
  builder: CatalogBuilder
): void {
  const itemId = normalizeMongoId(rawEntry['itemId']);
  const sysName = getNonEmptyString(rawEntry, 'systemName');
  builder.set({
    id: cid,
    kind: 'hideoutCustomisation',
    name: (itemId ? resolveItemDisplayName(localeMap, itemId) : undefined) ?? sysName ?? cid,
    source: 'vanilla',
  });
}

export function assembleItemPreset(params: {
  presetId: string;
  rawName?: string;
  rootTpl?: string;
  encTpl?: string;
  rawPreset: JsonRecord;
  localeMap: ReadonlyMap<string, string>;
  builder: CatalogBuilder;
}): void {
  const { presetId, rawName, rootTpl, encTpl, rawPreset, localeMap, builder } = params;
  const resolvedName =
    resolveLocaleText(localeMap, presetId, `${presetId} Name`) ??
    rawName ??
    (rootTpl ? `${resolveItemDisplayName(localeMap, rootTpl)} preset` : undefined) ??
    (encTpl ? `${resolveItemDisplayName(localeMap, encTpl)} preset` : undefined) ??
    presetId;
  const presetMeta = buildItemPresetHoverMeta({ rawPreset });
  builder.set({
    id: presetId,
    kind: 'itemPreset',
    name: resolvedName,
    shortName: resolveLocaleText(localeMap, `${presetId} ShortName`),
    parentId: rootTpl ?? encTpl,
    parentName: rootTpl ? resolveItemDisplayName(localeMap, rootTpl) : undefined,
    source: 'vanilla',
    meta: Object.keys(presetMeta).length > 0 ? presetMeta : undefined,
  });
}

export function assembleCustomizationEntities(params: {
  customizations: readonly NormalizedCustomizationRecord[];
  localeMap: ReadonlyMap<string, string>;
  suitMetaBySuiteId: ReadonlyMap<string, HoverMeta>;
  builder: CatalogBuilder;
  includeDescriptions: boolean;
}): void {
  const { customizations, localeMap, suitMetaBySuiteId, builder, includeDescriptions } = params;
  for (const cust of customizations) {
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
      description: includeDescriptions
        ? resolveLocaleText(localeMap, `${cust.id} Description`)
        : undefined,
      parentId: cust.parentId,
      source: 'vanilla',
      meta: Object.keys(custMeta).length > 0 ? custMeta : undefined,
    });
  }
}

export function assembleItemAndNodeEntities(params: {
  items: readonly NormalizedItemRecord[];
  localeMap: ReadonlyMap<string, string>;
  handbookPriceByItem: ReadonlyMap<string, number>;
  handbookCategoryByItem: ReadonlyMap<string, string>;
  fleaPriceByItem: ReadonlyMap<string, number>;
  globalsRaw: unknown;
  ragfairConfigRaw?: unknown;
  builder: CatalogBuilder;
  includeDescriptions: boolean;
}): void {
  const {
    items,
    localeMap,
    handbookPriceByItem,
    handbookCategoryByItem,
    fleaPriceByItem,
    globalsRaw,
    ragfairConfigRaw,
    builder,
    includeDescriptions,
  } = params;

  const stimulatorBuffsByKey = extractStimulatorBuffsFromGlobals(globalsRaw);
  const ragfairRules = extractRagfairBlacklistRules(ragfairConfigRaw);
  const parentNameLookup = new Map<string, string>();
  const parentById = new Map<string, string>();
  const propsById = new Map<string, JsonRecord>();

  for (const item of items) {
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

  for (const item of items) {
    const kind = getEntityKindForTemplate(item.type, 'node', 'item');
    const name = parentNameLookup.get(item.id) ?? item.id;
    const shortName = resolveLocaleText(localeMap, `${item.id} ShortName`);
    const description = includeDescriptions
      ? resolveLocaleText(localeMap, `${item.id} Description`)
      : undefined;
    const parentName = item.parentId ? parentNameLookup.get(item.parentId) : undefined;
    const handbookCategoryId =
      kind === 'item' ? handbookCategoryByItem.get(item.id) : undefined;

    const meta: Record<string, string | number | boolean> = {};
    const hbPrice = handbookPriceByItem.get(item.id);
    if (hbPrice !== undefined) {
      meta['Handbook'] = `${hbPrice.toLocaleString('en-US')} ₽`;
    }
    // Mirror SPT RagfairServerHelper.IsItemValidRagfairItem (direct _parent match for
    // customItemCategoryList and damagedAmmoPacks; QuestItem intentionally left to meta['QuestItem']).
    const bsgBlacklisted =
      ragfairRules.enableBsgList &&
      (item.canSellOnRagfair === false || item.props?.['CanSellOnRagfair'] === false);
    const customBlacklisted = ragfairRules.customIds.has(item.id);
    const categoryBlacklisted =
      item.parentId !== undefined && ragfairRules.customCategoryIds.has(item.parentId);
    const damagedAmmoPackBlacklisted =
      ragfairRules.damagedAmmoPacks &&
      item.parentId === AMMO_BOX_BASECLASS_ID &&
      typeof item.rawName === 'string' &&
      item.rawName.includes('_damaged');
    const fleaBlacklisted =
      kind === 'item' &&
      (bsgBlacklisted || customBlacklisted || categoryBlacklisted || damagedAmmoPackBlacklisted);
    const fleaPrice = fleaPriceByItem.get(item.id);
    if (fleaPrice !== undefined) {
      meta['Flea'] = fleaBlacklisted
        ? `${fleaPrice.toLocaleString('en-US')} ₽ (blacklisted)`
        : `${fleaPrice.toLocaleString('en-US')} ₽`;
    } else if (fleaBlacklisted) {
      meta['Flea'] = 'Blacklisted';
    }
    const w = item.width ?? (item.props ? getNumber(item.props, 'Width') : undefined);
    const h = item.height ?? (item.props ? getNumber(item.props, 'Height') : undefined);
    const stackMax =
      kind === 'item' && item.props ? parseFiniteNumber(item.props['StackMaxSize']) : undefined;
    if (w !== undefined && h !== undefined) {
      meta['Size'] =
        stackMax !== undefined && stackMax > 1
          ? `${w}×${h} · Stack ${Math.trunc(stackMax).toLocaleString('en-US')}`
          : `${w}×${h}`;
    }
    if (item.questItem === true || item.props?.['QuestItem'] === true) {
      meta['QuestItem'] = true;
    }
    if (kind === 'item' && item.props) {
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
}
