import {
  getArray,
  getNonEmptyString,
  getRecord,
  isRecord,
  normalizeMongoId,
  type JsonRecord,
} from './json.js';
import {
  findConfigIdContext,
  findProtoOwnerObject,
  findQuestConditionRecursive,
  findQuestVariableMatch,
  findRecordEntryById,
  findSlotInProps,
  foundResult,
  notFoundResult,
  safeSingleSegment,
  type RawEntityExtractionResult,
} from './rawEntityHelpers.js';
import {
  MAX_SNAPSHOT_INFLATED_BYTES,
  parseSnapshotObject,
} from './snapshotLoader.js';
import type { EntityKind, ExtractRawEntityHint } from './types.js';

export async function extractRawEntityFromSnapshot(
  snapshotPath: string,
  rawId: string,
  kind: EntityKind,
  hint?: ExtractRawEntityHint,
  maxInflatedBytes = MAX_SNAPSHOT_INFLATED_BYTES,
  preParsedSnapshot?: JsonRecord
): Promise<RawEntityExtractionResult> {
  const id = normalizeMongoId(rawId);
  if (!id) {
    return notFoundResult('snapshot', `Invalid 24-hex MongoId: "${rawId}".`);
  }
  if (kind === 'custom') {
    return notFoundResult('snapshot', 'Custom .sptids entries do not exist in v2 snapshots.');
  }

  const parsed = preParsedSnapshot ?? (await parseSnapshotObject(snapshotPath, maxInflatedBytes));
  const parentId = normalizeMongoId(hint?.parentId) ?? undefined;

  switch (kind) {
    case 'item':
    case 'node': {
      const items = getRecord(parsed, 'items');
      const hit = items ? findRecordEntryById(items, id) : undefined;
      return hit !== undefined
        ? foundResult('snapshot', 'snapshot:items', hit)
        : notFoundResult('snapshot', `Entry "${id}" was not found in snapshot items.`);
    }

    case 'itemSlot': {
      const items = getRecord(parsed, 'items');
      if (items) {
        if (parentId) {
          const owner = findRecordEntryById(items, parentId);
          if (isRecord(owner)) {
            const slot = findSlotInProps(getRecord(owner, 'props'), id);
            if (slot) {
              return foundResult('snapshot', 'snapshot:items', slot);
            }
          }
        }
        for (const item of Object.values(items)) {
          if (!isRecord(item)) {
            continue;
          }
          const slot = findSlotInProps(getRecord(item, 'props'), id);
          if (slot) {
            return foundResult('snapshot', 'snapshot:items', slot);
          }
        }
      }
      return notFoundResult('snapshot', `Slot "${id}" was not found in snapshot items.`);
    }

    case 'itemPrototype': {
      for (const sectionName of ['items', 'customization'] as const) {
        const sec = getRecord(parsed, sectionName);
        if (!sec) {
          continue;
        }
        if (parentId) {
          const owner = findRecordEntryById(sec, parentId);
          const hit = owner !== undefined ? findProtoOwnerObject(owner, id) : undefined;
          if (hit) {
            return foundResult('snapshot', `snapshot:${sectionName}`, hit);
          }
        }
        for (const val of Object.values(sec)) {
          const hit = findProtoOwnerObject(val, id);
          if (hit) {
            return foundResult('snapshot', `snapshot:${sectionName}`, hit);
          }
        }
      }
      return notFoundResult('snapshot', `Prototype "${id}" was not found in snapshot.`);
    }

    case 'quest': {
      const quests = getRecord(parsed, 'quests');
      const hit = quests ? findRecordEntryById(quests, id) : undefined;
      return hit !== undefined
        ? foundResult('snapshot', 'snapshot:quests', hit)
        : notFoundResult('snapshot', `Quest "${id}" was not found in snapshot quests.`);
    }

    case 'questCondition': {
      const stages = ['availableForStart', 'availableForFinish', 'fail', 'autoStart'] as const;
      const quests = getRecord(parsed, 'quests');
      if (quests) {
        const searchQuest = (q: unknown): JsonRecord | undefined => {
          if (!isRecord(q)) {
            return undefined;
          }
          const conds = getRecord(q, 'conditions');
          if (!conds) {
            return undefined;
          }
          for (const stage of stages) {
            const hit = findQuestConditionRecursive(conds[stage], id);
            if (hit) {
              return hit;
            }
          }
          return undefined;
        };
        if (parentId) {
          const hit = searchQuest(findRecordEntryById(quests, parentId));
          if (hit) {
            return foundResult('snapshot', 'snapshot:quests', hit);
          }
        }
        for (const q of Object.values(quests)) {
          const hit = searchQuest(q);
          if (hit) {
            return foundResult('snapshot', 'snapshot:quests', hit);
          }
        }
      }
      return notFoundResult('snapshot', `Condition "${id}" was not found in snapshot quests.`);
    }

    case 'questVariable': {
      const stages = ['availableForStart', 'availableForFinish', 'fail', 'autoStart'] as const;
      const rewardStages = ['started', 'success', 'fail'] as const;
      const quests = getRecord(parsed, 'quests');
      if (quests) {
        if (parentId) {
          const q = findRecordEntryById(quests, parentId);
          if (isRecord(q)) {
            const hit = findQuestVariableMatch(q, parentId, id, stages, rewardStages);
            if (hit !== undefined) {
              return foundResult('snapshot', 'snapshot:quests', hit);
            }
          }
        }
        for (const [qKey, qVal] of Object.entries(quests)) {
          if (!isRecord(qVal)) {
            continue;
          }
          const qId = normalizeMongoId(qVal['id'] ?? qKey) ?? qKey;
          const hit = findQuestVariableMatch(qVal, qId, id, stages, rewardStages);
          if (hit !== undefined) {
            return foundResult('snapshot', 'snapshot:quests', hit);
          }
        }
      }
      return notFoundResult('snapshot', `Quest variable "${id}" was not found in snapshot quests.`);
    }

    case 'storyChapter': {
      const quests = getRecord(parsed, 'quests');
      if (quests) {
        const matchingQuests: Array<{ id: string; name?: string }> = [];
        for (const [qKey, qVal] of Object.entries(quests)) {
          if (!isRecord(qVal)) {
            continue;
          }
          if (normalizeMongoId(qVal['storyChapterId']) === id) {
            matchingQuests.push({
              id: normalizeMongoId(qVal['id'] ?? qKey) ?? qKey,
              name: getNonEmptyString(qVal, 'rawQuestName'),
            });
          }
        }
        if (matchingQuests.length > 0) {
          return foundResult('snapshot', 'snapshot:quests', {
            storyChapterId: id,
            quests: matchingQuests,
          });
        }
      }
      return notFoundResult('snapshot', `Story chapter "${id}" was not found in snapshot.`);
    }

    case 'trader': {
      const traders = getRecord(parsed, 'traders');
      const trader = traders ? findRecordEntryById(traders, id) : undefined;
      if (isRecord(trader)) {
        const offers = getArray(trader, 'offers');
        return foundResult('snapshot', 'snapshot:traders', {
          id: trader['id'] ?? id,
          base: trader['base'],
          suits: trader['suits'],
          services: trader['services'],
          offerCount: offers ? offers.length : 0,
        });
      }
      return notFoundResult('snapshot', `Trader "${id}" was not found in snapshot traders.`);
    }

    case 'suit': {
      const traders = getRecord(parsed, 'traders');
      if (traders) {
        const tryTrader = (t: unknown): JsonRecord | undefined => {
          if (!isRecord(t)) {
            return undefined;
          }
          const suits = getArray(t, 'suits');
          if (!suits) {
            return undefined;
          }
          for (const suit of suits) {
            if (!isRecord(suit)) {
              continue;
            }
            if (
              normalizeMongoId(suit['suiteId']) === id ||
              normalizeMongoId(suit['id']) === id
            ) {
              return suit;
            }
          }
          return undefined;
        };
        if (parentId) {
          const hit = tryTrader(findRecordEntryById(traders, parentId));
          if (hit) {
            return foundResult('snapshot', 'snapshot:traders', hit);
          }
        }
        for (const t of Object.values(traders)) {
          const hit = tryTrader(t);
          if (hit) {
            return foundResult('snapshot', 'snapshot:traders', hit);
          }
        }
      }
      return notFoundResult('snapshot', `Suit "${id}" was not found in snapshot traders.`);
    }

    case 'location': {
      const locations = getRecord(parsed, 'locations');
      if (locations) {
        const safeMapKey = safeSingleSegment(hint?.mapKey);
        if (safeMapKey && Object.hasOwn(locations, safeMapKey)) {
          const loc = getRecord(locations, safeMapKey);
          const base = loc ? getRecord(loc, 'base') : undefined;
          if (base && normalizeMongoId(base['baseId']) === id) {
            return foundResult('snapshot', `snapshot:locations.${safeMapKey}`, loc);
          }
        }
        for (const [mapKey, loc] of Object.entries(locations)) {
          if (!isRecord(loc)) {
            continue;
          }
          const base = getRecord(loc, 'base');
          if (base && normalizeMongoId(base['baseId']) === id) {
            return foundResult('snapshot', `snapshot:locations.${mapKey}`, loc);
          }
        }
      }
      return notFoundResult('snapshot', `Location "${id}" was not found in snapshot locations.`);
    }

    case 'handbookCategory': {
      const economy = getRecord(parsed, 'economy');
      const cats = economy ? getRecord(economy, 'handbookCategories') : undefined;
      const hit = cats ? findRecordEntryById(cats, id) : undefined;
      return hit !== undefined
        ? foundResult('snapshot', 'snapshot:economy.handbookCategories', hit)
        : notFoundResult('snapshot', `Handbook category "${id}" was not found in snapshot.`);
    }

    case 'hideoutArea': {
      const hideout = getRecord(parsed, 'hideout');
      const areas = hideout ? getRecord(hideout, 'areas') : undefined;
      const hit = areas ? findRecordEntryById(areas, id) : undefined;
      return hit !== undefined
        ? foundResult('snapshot', 'snapshot:hideout.areas', hit)
        : notFoundResult('snapshot', `Hideout area "${id}" was not found in snapshot.`);
    }

    case 'hideoutRecipe': {
      const hideout = getRecord(parsed, 'hideout');
      if (hideout) {
        for (const secKey of ['recipes', 'scavRecipes'] as const) {
          const sec = getRecord(hideout, secKey);
          const hit = sec ? findRecordEntryById(sec, id) : undefined;
          if (hit !== undefined) {
            return foundResult('snapshot', `snapshot:hideout.${secKey}`, hit);
          }
        }
      }
      return notFoundResult('snapshot', `Hideout recipe "${id}" was not found in snapshot.`);
    }

    case 'hideoutCustomisation': {
      const hideout = getRecord(parsed, 'hideout');
      if (hideout) {
        for (const secKey of ['customisationGlobals', 'customisationSlots'] as const) {
          const sec = getRecord(hideout, secKey);
          const hit = sec ? findRecordEntryById(sec, id) : undefined;
          if (hit !== undefined) {
            return foundResult('snapshot', `snapshot:hideout.${secKey}`, hit);
          }
        }
      }
      return notFoundResult('snapshot', `Hideout customisation "${id}" was not found in snapshot.`);
    }

    case 'itemPreset': {
      const globals = getRecord(parsed, 'globals');
      const presets = globals ? getRecord(globals, 'itemPresets') : undefined;
      const hit = presets ? findRecordEntryById(presets, id) : undefined;
      return hit !== undefined
        ? foundResult('snapshot', 'snapshot:globals.itemPresets', hit)
        : notFoundResult('snapshot', `Item preset "${id}" was not found in snapshot.`);
    }

    case 'customization':
    case 'customizationNode': {
      const cust = getRecord(parsed, 'customization');
      const hit = cust ? findRecordEntryById(cust, id) : undefined;
      return hit !== undefined
        ? foundResult('snapshot', 'snapshot:customization', hit)
        : notFoundResult('snapshot', `Customization "${id}" was not found in snapshot.`);
    }

    case 'achievement': {
      return notFoundResult(
        'snapshot',
        'Achievements are stored only in live SPT_Data (database/templates/achievements.json), not in v2 snapshots.'
      );
    }

    case 'config': {
      const configs = getRecord(parsed, 'configs');
      if (configs) {
        const safeCfg = safeSingleSegment(hint?.configFile);
        if (safeCfg && Object.hasOwn(configs, safeCfg)) {
          const hit = findConfigIdContext(configs[safeCfg], id);
          if (hit !== undefined) {
            return foundResult('snapshot', `snapshot:configs.${safeCfg}`, hit);
          }
        }
        for (const [cfgName, cfgVal] of Object.entries(configs)) {
          const hit = findConfigIdContext(cfgVal, id);
          if (hit !== undefined) {
            return foundResult('snapshot', `snapshot:configs.${cfgName}`, hit);
          }
        }
      }
      return notFoundResult('snapshot', `Config ID "${id}" was not found in snapshot configs.`);
    }
    default:
      return notFoundResult('snapshot', `Unsupported entity kind "${String(kind)}".`);
  }
}
