import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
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
  type JsonRecord,
} from './json.js';
import { isGzipFile } from './paths.js';
import type { DataSourceDescriptor, SerializedIndexPayload } from './types.js';

export const MAX_SNAPSHOT_INFLATED_BYTES = 256 * 1024 * 1024; // 256 MB

export class SnapshotLoadError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = 'SnapshotLoadError';
    this.code = code;
  }
}

export async function inflateGzipWithCap(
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

  const rawText = await inflateGzipWithCap(source.rootPath, maxInflatedBytes);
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

  const itemDisplayName = (id: string, fallback?: string): string =>
    resolveLocaleText(localeMap, `${id} Name`) ?? fallback ?? id;

  const builder = new CatalogBuilder();

  // --- Priority 1a (TryAdd): ItemSlots & ItemPrototypes ---
  const parsedItems: Array<{
    id: string;
    rawName?: string;
    parentId?: string;
    type?: string;
    width?: number;
    height?: number;
    questItem?: boolean;
    canSellOnRagfair?: boolean;
    props?: JsonRecord;
  }> = [];

  for (const [rawKey, rawVal] of Object.entries(itemsRaw)) {
    if (!isRecord(rawVal)) {
      continue;
    }
    const id = normalizeMongoId(rawVal['id'] ?? rawKey);
    if (!id) {
      continue;
    }
    const rawName = getNonEmptyString(rawVal, 'name');
    const parentId = normalizeMongoId(rawVal['parentId']) ?? undefined;
    const type = getNonEmptyString(rawVal, 'type');
    const protoId = normalizeMongoId(rawVal['protoId']) ?? undefined;
    const props = getRecord(rawVal, 'props');
    parsedItems.push({
      id,
      rawName,
      parentId,
      type,
      width: getNumber(rawVal, 'width'),
      height: getNumber(rawVal, 'height'),
      questItem: rawVal['questItem'] === true,
      canSellOnRagfair:
        typeof rawVal['canSellOnRagfair'] === 'boolean' ? rawVal['canSellOnRagfair'] : undefined,
      props,
    });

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

  // Customization (optional / nullable in v2 snapshots)
  const customizationRaw = getRecord(parsed, 'customization');
  const parsedCustomizations: Array<{
    id: string;
    rawName?: string;
    parentId?: string;
    type?: string;
    props?: JsonRecord;
  }> = [];
  if (customizationRaw) {
    for (const [rawKey, rawVal] of Object.entries(customizationRaw)) {
      if (!isRecord(rawVal)) {
        continue;
      }
      const id = normalizeMongoId(rawVal['id'] ?? rawKey);
      if (!id) {
        continue;
      }
      const rawName = getNonEmptyString(rawVal, 'name');
      const parentId = normalizeMongoId(rawVal['parentId']) ?? undefined;
      const type = getNonEmptyString(rawVal, 'type');
      const protoId = normalizeMongoId(rawVal['protoId']) ?? undefined;
      const props = getRecord(rawVal, 'props');
      parsedCustomizations.push({ id, rawName, parentId, type, props });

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

  // --- Priority 2 & 5: Traders & Suits ---
  const traderNames = new Map<string, string>();
  const suitMetaBySuiteId = new Map<string, HoverMeta>();
  const resolveLocaleItemName = (id: string): string | undefined =>
    resolveLocaleText(localeMap, `${id} Name`);
  const ordinalCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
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
      const base = getRecord(rawVal, 'base');
      const rawNick = base ? getNonEmptyString(base, 'nickname') : undefined;
      const traderName =
        resolveLocaleText(localeMap, `${traderId} Nickname`) ?? rawNick ?? traderId;
      traderNames.set(traderId, traderName);

      const suits = getArray(rawVal, 'suits');
      const uniqueSuiteIds = new Set<string>();
      const validSuits: Array<{ suiteId: string; offerId: string | null; raw: JsonRecord }> = [];
      const fallbackOfferOnlySuits: Array<{ offerId: string; raw: JsonRecord }> = [];
      if (suits) {
        for (const suit of suits) {
          if (!isRecord(suit)) {
            continue;
          }
          const suiteId = normalizeMongoId(suit['suiteId']);
          const offerId = normalizeMongoId(suit['id']);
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
  if (handbookCatsRaw) {
    for (const [rawKey, rawVal] of Object.entries(handbookCatsRaw)) {
      const catId = normalizeMongoId(isRecord(rawVal) ? (rawVal['id'] ?? rawKey) : rawKey);
      if (!catId) {
        continue;
      }
      const parentId = isRecord(rawVal) ? (normalizeMongoId(rawVal['parentId']) ?? undefined) : undefined;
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
    const rawLocs: Array<{
      id: string;
      mapKey: string;
      baseName: string;
      base: JsonRecord;
      bossSpawns?: readonly unknown[];
      exits?: readonly unknown[];
      secretExits?: readonly unknown[];
    }> = [];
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
    const disambiguated = disambiguateLocationNames(rawLocs);
    for (const loc of rawLocs) {
      const displayName = disambiguated.get(loc.id) ?? loc.baseName;
      locationNames.set(loc.id, displayName);
      builder.set({
        id: loc.id,
        kind: 'location',
        name: displayName,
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
      const questName = questNames.get(questId) ?? questId;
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
        parentId: traderId,
        parentName: traderName,
        source: 'vanilla',
        meta: Object.keys(meta).length > 0 ? meta : undefined,
      });

      const chapterId = normalizeMongoId(rawVal['storyChapterId']);
      if (chapterId) {
        builder.tryAdd({
          id: chapterId,
          kind: 'storyChapter',
          name: resolveLocaleText(localeMap, `${chapterId} name`, `${chapterId} Name`) ?? chapterId,
          source: 'vanilla',
        });
      }

      const conds = getRecord(rawVal, 'conditions');
      if (conds) {
        for (const stage of ['availableForStart', 'availableForFinish', 'fail', 'autoStart']) {
          extractRawQuestConditionsRecursive(conds[stage], questId, questName, builder);
        }
      }

      const rewards = getRecord(rawVal, 'rewards');
      if (rewards) {
        for (const stage of ['started', 'success', 'fail']) {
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
        if (!areaId) {
          continue;
        }
        const areaType = getNumber(rawVal, 'type');
        const areaName =
          (areaType !== undefined
            ? resolveLocaleText(localeMap, `hideout_area_${areaType}_name`)
            : undefined) ??
          (areaType !== undefined ? `Area ${areaType}` : areaId);
        const areaMeta: Record<string, string | number | boolean> = {};
        if (areaType !== undefined) {
          areaMeta['AreaType'] = areaType;
        }
        Object.assign(areaMeta, buildHideoutAreaHoverMeta(rawVal));
        builder.set({
          id: areaId,
          kind: 'hideoutArea',
          name: areaName,
          source: 'vanilla',
          meta: Object.keys(areaMeta).length > 0 ? areaMeta : undefined,
        });
      }
    }

    const recipes = getRecord(hideoutRaw, 'recipes');
    if (recipes) {
      for (const [rawKey, rawVal] of Object.entries(recipes)) {
        if (!isRecord(rawVal)) {
          continue;
        }
        const recId = normalizeMongoId(rawVal['id'] ?? rawKey);
        if (!recId) {
          continue;
        }
        const endProduct = normalizeMongoId(rawVal['endProduct']);
        const productName = endProduct ? itemDisplayName(endProduct) : recId;
        const areaType = getNumber(rawVal, 'areaType');
        const meta: Record<string, string | number | boolean> = {};
        if (areaType !== undefined) {
          meta['Station'] =
            resolveLocaleText(localeMap, `hideout_area_${areaType}_name`) ?? `Area ${areaType}`;
        }
        const rawCount = parseFiniteNumber(rawVal['count']);
        meta['Count'] = rawCount !== undefined ? Math.trunc(rawCount) : 1;
        Object.assign(meta, buildHideoutRecipeHoverMeta(rawVal));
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

    const scavRecipes = getRecord(hideoutRaw, 'scavRecipes');
    if (scavRecipes) {
      for (const [rawKey, rawVal] of Object.entries(scavRecipes)) {
        const scavId = normalizeMongoId(isRecord(rawVal) ? (rawVal['id'] ?? rawKey) : rawKey);
        if (!scavId) {
          continue;
        }
        const scavMeta = isRecord(rawVal)
          ? buildScavCaseHoverMeta({
              rawRecipe: rawVal,
              resolveItemName: resolveLocaleItemName,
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
        if (!cid) {
          continue;
        }
        const itemId = normalizeMongoId(rawVal['itemId']);
        const sysName = getNonEmptyString(rawVal, 'systemName');
        builder.set({
          id: cid,
          kind: 'hideoutCustomisation',
          name: (itemId ? itemDisplayName(itemId) : undefined) ?? sysName ?? cid,
          source: 'vanilla',
        });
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
      const rootTpl = normalizeMongoId(rawVal['rootTpl']) ?? undefined;
      const encTpl = normalizeMongoId(rawVal['encyclopedia']) ?? undefined;
      const rawName = getNonEmptyString(rawVal, 'name');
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
    parentNameLookup.set(
      item.id,
      resolveLocaleText(localeMap, `${item.id} Name`) ?? item.rawName ?? item.id
    );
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
    const parentName = item.parentId ? parentNameLookup.get(item.parentId) : undefined;
    const handbookCategoryId =
      kind === 'item' ? handbookCategoryByItem.get(item.id) : undefined;
    const meta: Record<string, string | number | boolean> = {};
    const hbPrice = handbookPriceByItem.get(item.id);
    if (hbPrice !== undefined) {
      meta['Handbook'] = `${hbPrice.toLocaleString('en-US')} ₽`;
    }
    const fleaBlacklisted =
      kind === 'item' &&
      (item.canSellOnRagfair === false || item.props?.['CanSellOnRagfair'] === false);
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
    if (item.questItem) {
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
      parentId: item.parentId,
      parentName,
      handbookCategoryId,
      source: 'vanilla',
      meta: Object.keys(meta).length > 0 ? meta : undefined,
    });
  }

  // --- Priority 8 (lowest, TryAdd): Config-referenced IDs ---
  const configsRaw = getRecord(parsed, 'configs');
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
