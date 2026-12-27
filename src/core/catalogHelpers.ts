import {
  getArray,
  getNonEmptyString,
  getPropertyCI,
  isRecord,
  normalizeMongoId,
  type JsonRecord,
} from './json.js';
import type { CompactEntity, DataSourceDescriptor, EntityKind, SerializedIndexPayload } from './types.js';

const SLOT_CONTAINER_KEYS: readonly string[] = [
  'Slots',
  'Grids',
  'Chambers',
  'StackSlots',
  'Cartridges',
];

const MAX_RECURSION_DEPTH = 16;

export class CatalogBuilder {
  private readonly entities = new Map<string, CompactEntity>();
  private readonly catalogIds = new Set<string>();

  /** Direct assign (overwrites lower-priority entry). */
  public set(entity: CompactEntity): void {
    this.entities.set(entity.id, entity);
    this.catalogIds.add(entity.id);
  }

  /** TryAdd (keeps existing entry if already populated). */
  public tryAdd(entity: CompactEntity): void {
    this.catalogIds.add(entity.id);
    if (!this.entities.has(entity.id)) {
      this.entities.set(entity.id, entity);
    }
  }

  public addCatalogId(id: string): void {
    this.catalogIds.add(id);
  }

  public get(id: string): CompactEntity | undefined {
    return this.entities.get(id);
  }

  public buildPayload(params: {
    source: DataSourceDescriptor;
    locale: string;
    availableLocales: string[];
    elapsedMs: number;
    fromCache: boolean;
    warnings: string[];
  }): SerializedIndexPayload {
    const countsByKind: Record<string, number> = {};
    const list: CompactEntity[] = [];
    for (const entity of this.entities.values()) {
      list.push(entity);
      countsByKind[entity.kind] = (countsByKind[entity.kind] ?? 0) + 1;
    }

    return {
      summary: {
        source: params.source,
        locale: params.locale,
        availableLocales: params.availableLocales,
        entityCount: list.length,
        catalogIdCount: this.catalogIds.size,
        countsByKind,
        loadedAtMs: Date.now(),
        fromCache: params.fromCache,
        elapsedMs: params.elapsedMs,
        warnings: params.warnings,
      },
      entities: list,
      catalogIds: Array.from(this.catalogIds),
    };
  }
}

export function extractItemSlots(
  props: JsonRecord | undefined,
  ownerName: string,
  ownerId: string,
  builder: CatalogBuilder
): void {
  if (!props) {
    return;
  }
  for (const arrayKey of SLOT_CONTAINER_KEYS) {
    const rawArr = getPropertyCI(props, arrayKey);
    if (!Array.isArray(rawArr)) {
      continue;
    }
    for (const entry of rawArr) {
      if (!isRecord(entry)) {
        continue;
      }
      const slotId = normalizeMongoId(entry['_id'] ?? entry['id']);
      if (!slotId) {
        continue;
      }
      const slotName =
        getNonEmptyString(entry, '_name') ??
        getNonEmptyString(entry, 'name') ??
        arrayKey;
      builder.tryAdd({
        id: slotId,
        kind: 'itemSlot',
        name: `${ownerName} (${slotName})`,
        parentId: ownerId,
        parentName: ownerName,
        source: 'vanilla',
      });
    }
  }
}

export function extractProtosRecursive(
  value: unknown,
  ownerName: string,
  ownerId: string,
  builder: CatalogBuilder,
  depth = 0
): void {
  if (depth > MAX_RECURSION_DEPTH || value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      extractProtosRecursive(item, ownerName, ownerId, builder, depth + 1);
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [k, v] of Object.entries(value)) {
    if (k === '_proto' && typeof v === 'string') {
      const protoId = normalizeMongoId(v);
      if (protoId) {
        builder.tryAdd({
          id: protoId,
          kind: 'itemPrototype',
          name: `${ownerName} prototype`,
          parentId: ownerId,
          parentName: ownerName,
          source: 'vanilla',
        });
      }
    } else if (v !== null && typeof v === 'object') {
      extractProtosRecursive(v, ownerName, ownerId, builder, depth + 1);
    }
  }
}

export function extractConfigIds(
  cfgName: string,
  rawCfg: unknown,
  localeMap: ReadonlyMap<string, string>,
  builder: CatalogBuilder
): void {
  const lowerName = cfgName.toLowerCase();
  const isItemCfg = lowerName === 'item.json';
  const isGiftsCfg = lowerName === 'gifts.json';

  const walk = (
    node: unknown,
    inEphemeralPresetItems: boolean,
    depth: number
  ): void => {
    if (depth > MAX_RECURSION_DEPTH || node === null || typeof node !== 'object') {
      return;
    }
    if (Array.isArray(node)) {
      for (const el of node) {
        if (typeof el === 'string') {
          const id = normalizeMongoId(el);
          if (id) {
            addConfigEntity(id, cfgName, localeMap, builder);
          }
        } else {
          walk(el, inEphemeralPresetItems, depth + 1);
        }
      }
      return;
    }
    if (!isRecord(node)) {
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      const keyId = normalizeMongoId(key);
      if (keyId) {
        addConfigEntity(keyId, cfgName, localeMap, builder);
      }

      // Skip ephemeral instance _id / parentId inside item.json customItemGlobalPresets[*].items
      // and gifts.json gifts.<id>.items
      if (inEphemeralPresetItems && (key === '_id' || key === 'parentId' || key === '_parent')) {
        continue;
      }

      if (typeof val === 'string') {
        const valId = normalizeMongoId(val);
        if (valId) {
          addConfigEntity(valId, cfgName, localeMap, builder);
        }
      } else if (val !== null && typeof val === 'object') {
        const enterEphemeral =
          inEphemeralPresetItems ||
          (isItemCfg && key === 'customItemGlobalPresets') ||
          (isGiftsCfg && key === 'items');
        walk(val, enterEphemeral, depth + 1);
      }
    }
  };

  walk(rawCfg, false, 0);
}

function addConfigEntity(
  id: string,
  cfgName: string,
  localeMap: ReadonlyMap<string, string>,
  builder: CatalogBuilder
): void {
  const resolvedName =
    localeMap.get(`${id} Name`) ??
    localeMap.get(`${id} name`) ??
    localeMap.get(id) ??
    `Config (${cfgName})`;
  builder.tryAdd({
    id,
    kind: 'config',
    name: resolvedName,
    source: 'vanilla',
    meta: { Config: cfgName },
  });
}

export function resolveLocaleText(
  localeMap: ReadonlyMap<string, string>,
  ...keys: Array<string | undefined>
): string | undefined {
  for (const key of keys) {
    if (!key) {
      continue;
    }
    const val = localeMap.get(key);
    if (val !== undefined && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

export function extractRawQuestConditionsRecursive(
  conditionsRaw: unknown,
  questId: string,
  questName: string,
  builder: CatalogBuilder,
  depth = 0
): void {
  if (depth > MAX_RECURSION_DEPTH || !Array.isArray(conditionsRaw)) {
    return;
  }
  for (const rawCond of conditionsRaw) {
    if (!isRecord(rawCond)) {
      continue;
    }
    const props = isRecord(rawCond['props']) ? rawCond['props'] : undefined;
    const condId = normalizeMongoId(
      rawCond['id'] ?? rawCond['_props'] ?? props?.['id']
    );
    if (condId) {
      builder.tryAdd({
        id: condId,
        kind: 'questCondition',
        name: `${questName} condition`,
        parentId: questId,
        parentName: questName,
        source: 'vanilla',
      });
    }

    const condType =
      getNonEmptyString(rawCond, 'conditionType') ??
      getNonEmptyString(rawCond, '_parent');

    if (condType === 'GlobalVariableValue') {
      const targetRaw =
        rawCond['target'] ??
        props?.['target'] ??
        rawCond['targets'];
      recordQuestVariableTargets(targetRaw, questId, questName, builder);
    }

    // Recurse into counter.conditions & visibilityConditions (both raw SPT_Data and snapshot shapes)
    const counter = isRecord(rawCond['counter'])
      ? rawCond['counter']
      : isRecord(props?.['counter'])
        ? props['counter']
        : undefined;
    if (counter) {
      extractRawQuestConditionsRecursive(
        counter['conditions'],
        questId,
        questName,
        builder,
        depth + 1
      );
    }
    if (Array.isArray(rawCond['counterConditions'])) {
      extractRawQuestConditionsRecursive(
        rawCond['counterConditions'],
        questId,
        questName,
        builder,
        depth + 1
      );
    }
    const vis = rawCond['visibilityConditions'] ?? props?.['visibilityConditions'];
    if (Array.isArray(vis)) {
      extractRawQuestConditionsRecursive(vis, questId, questName, builder, depth + 1);
    }
  }
}

export function recordQuestVariableTargets(
  targetRaw: unknown,
  questId: string,
  questName: string,
  builder: CatalogBuilder
): void {
  if (typeof targetRaw === 'string') {
    const id = normalizeMongoId(targetRaw);
    if (id) {
      builder.tryAdd({
        id,
        kind: 'questVariable',
        name: `${questName} variable`,
        parentId: questId,
        parentName: questName,
        source: 'vanilla',
      });
    }
    return;
  }
  if (Array.isArray(targetRaw)) {
    for (const item of targetRaw) {
      const id = normalizeMongoId(item);
      if (id) {
        builder.tryAdd({
          id,
          kind: 'questVariable',
          name: `${questName} variable`,
          parentId: questId,
          parentName: questName,
          source: 'vanilla',
        });
      }
    }
  }
}

export function disambiguateLocationNames(
  entries: Array<{ id: string; mapKey: string; baseName: string }>
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const e of entries) {
    counts.set(e.baseName, (counts.get(e.baseName) ?? 0) + 1);
  }
  const result = new Map<string, string>();
  for (const e of entries) {
    const dup = (counts.get(e.baseName) ?? 0) > 1;
    result.set(e.id, dup ? `${e.baseName} (${e.mapKey})` : e.baseName);
  }
  return result;
}

export function getEntityKindForTemplate(
  typeRaw: string | undefined,
  nodeKind: EntityKind,
  leafKind: EntityKind
): EntityKind {
  return typeRaw?.toLowerCase() === 'node' ? nodeKind : leafKind;
}

export function readStringArray(rec: JsonRecord, key: string): string[] {
  const arr = getArray(rec, key);
  if (!arr) {
    return [];
  }
  const out: string[] = [];
  for (const el of arr) {
    if (typeof el === 'string') {
      out.push(el);
    }
  }
  return out;
}
