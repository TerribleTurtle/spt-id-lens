import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  getArray,
  getRecord,
  isRecord,
  normalizeMongoId,
  readJsoncFile,
  type JsonRecord,
} from './json.js';
import type { ResolvedSptDataPaths } from './paths.js';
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
import type { EntityKind, ExtractRawEntityHint } from './types.js';

function readJsoncIfExists(filePath: string): unknown {
  if (!existsSync(filePath)) {
    return undefined;
  }
  try {
    return readJsoncFile(filePath);
  } catch {
    return undefined;
  }
}

function listSubdirsSorted(dirPath: string): string[] {
  if (!existsSync(dirPath)) {
    return [];
  }
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

export function extractRawEntityFromSptData(
  resolved: ResolvedSptDataPaths,
  rawId: string,
  kind: EntityKind,
  hint?: ExtractRawEntityHint
): RawEntityExtractionResult {
  const id = normalizeMongoId(rawId);
  if (!id) {
    return notFoundResult('spt-data', `Invalid 24-hex MongoId: "${rawId}".`);
  }
  if (kind === 'custom') {
    return notFoundResult('spt-data', 'Custom .sptids entries do not have raw SPT_Data JSON.');
  }

  const db = resolved.databaseDir;
  const parentId = normalizeMongoId(hint?.parentId) ?? undefined;

  switch (kind) {
    case 'item':
    case 'node': {
      const itemsRaw = readJsoncIfExists(join(db, 'templates', 'items.json'));
      if (isRecord(itemsRaw)) {
        const hit = findRecordEntryById(itemsRaw, id);
        if (hit !== undefined) {
          return foundResult('spt-data', 'database/templates/items.json', hit);
        }
      }
      return notFoundResult('spt-data', `Entry "${id}" was not found in database/templates/items.json.`);
    }

    case 'itemSlot': {
      const itemsRaw = readJsoncIfExists(join(db, 'templates', 'items.json'));
      if (isRecord(itemsRaw)) {
        if (parentId) {
          const owner = findRecordEntryById(itemsRaw, parentId);
          if (isRecord(owner)) {
            const slot = findSlotInProps(getRecord(owner, '_props'), id);
            if (slot) {
              return foundResult('spt-data', 'database/templates/items.json', slot);
            }
          }
        }
        for (const item of Object.values(itemsRaw)) {
          if (!isRecord(item)) {
            continue;
          }
          const slot = findSlotInProps(getRecord(item, '_props'), id);
          if (slot) {
            return foundResult('spt-data', 'database/templates/items.json', slot);
          }
        }
      }
      return notFoundResult('spt-data', `Slot "${id}" was not found in database/templates/items.json.`);
    }

    case 'itemPrototype': {
      const templates: Array<{ rel: string; path: string }> = [
        { rel: 'database/templates/items.json', path: join(db, 'templates', 'items.json') },
        {
          rel: 'database/templates/customization.json',
          path: join(db, 'templates', 'customization.json'),
        },
      ];
      for (const tpl of templates) {
        const raw = readJsoncIfExists(tpl.path);
        if (!isRecord(raw)) {
          continue;
        }
        if (parentId) {
          const owner = findRecordEntryById(raw, parentId);
          const hit = owner !== undefined ? findProtoOwnerObject(owner, id) : undefined;
          if (hit) {
            return foundResult('spt-data', tpl.rel, hit);
          }
        }
        for (const val of Object.values(raw)) {
          const hit = findProtoOwnerObject(val, id);
          if (hit) {
            return foundResult('spt-data', tpl.rel, hit);
          }
        }
      }
      return notFoundResult('spt-data', `Prototype "${id}" was not found in templates JSON.`);
    }

    case 'quest': {
      const questsRaw = readJsoncIfExists(join(db, 'templates', 'quests.json'));
      if (isRecord(questsRaw)) {
        const hit = findRecordEntryById(questsRaw, id);
        if (hit !== undefined) {
          return foundResult('spt-data', 'database/templates/quests.json', hit);
        }
      }
      return notFoundResult('spt-data', `Quest "${id}" was not found in database/templates/quests.json.`);
    }

    case 'questCondition': {
      const stages = ['AvailableForStart', 'AvailableForFinish', 'Fail', 'AutoStart'] as const;
      const questsRaw = readJsoncIfExists(join(db, 'templates', 'quests.json'));
      if (isRecord(questsRaw)) {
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
          const hit = searchQuest(findRecordEntryById(questsRaw, parentId));
          if (hit) {
            return foundResult('spt-data', 'database/templates/quests.json', hit);
          }
        }
        for (const q of Object.values(questsRaw)) {
          const hit = searchQuest(q);
          if (hit) {
            return foundResult('spt-data', 'database/templates/quests.json', hit);
          }
        }
      }

      const achRaw = readJsoncIfExists(join(db, 'templates', 'achievements.json'));
      if (achRaw !== undefined) {
        const achStages = ['availableForFinish', 'AvailableForFinish', 'fail', 'Fail'] as const;
        const achList = Array.isArray(achRaw)
          ? achRaw
          : isRecord(achRaw)
            ? Object.values(achRaw)
            : [];
        for (const ach of achList) {
          if (!isRecord(ach)) {
            continue;
          }
          const conds = getRecord(ach, 'conditions');
          if (!conds) {
            continue;
          }
          for (const stage of achStages) {
            const hit = findQuestConditionRecursive(conds[stage], id);
            if (hit) {
              return foundResult('spt-data', 'database/templates/achievements.json', hit);
            }
          }
        }
      }

      const notesRaw = readJsoncIfExists(join(db, 'templates', 'mainQuestNotes.json'));
      if (notesRaw !== undefined) {
        const noteList: unknown[] = Array.isArray(notesRaw)
          ? notesRaw
          : isRecord(notesRaw) && Array.isArray(notesRaw['notes'])
            ? notesRaw['notes']
            : isRecord(notesRaw)
              ? Object.values(notesRaw)
              : [];
        for (const note of noteList) {
          if (!isRecord(note)) {
            continue;
          }
          const condIds = getArray(note, 'conditionIds');
          if (condIds?.some((cid) => normalizeMongoId(cid) === id)) {
            return foundResult('spt-data', 'database/templates/mainQuestNotes.json', note);
          }
        }
      }

      return notFoundResult('spt-data', `Condition "${id}" was not found in quests, achievements, or mainQuestNotes.`);
    }

    case 'questVariable': {
      const stages = ['AvailableForStart', 'AvailableForFinish', 'Fail', 'AutoStart'] as const;
      const rewardStages = ['Started', 'Success', 'Fail'] as const;
      const questsRaw = readJsoncIfExists(join(db, 'templates', 'quests.json'));
      if (isRecord(questsRaw)) {
        if (parentId) {
          const parentQuest = findRecordEntryById(questsRaw, parentId);
          if (isRecord(parentQuest)) {
            const hit = findQuestVariableMatch(parentQuest, parentId, id, stages, rewardStages);
            if (hit !== undefined) {
              return foundResult('spt-data', 'database/templates/quests.json', hit);
            }
          }
        }
        for (const [qKey, qVal] of Object.entries(questsRaw)) {
          if (!isRecord(qVal)) {
            continue;
          }
          const qId = normalizeMongoId(qVal['_id'] ?? qKey) ?? qKey;
          const hit = findQuestVariableMatch(qVal, qId, id, stages, rewardStages);
          if (hit !== undefined) {
            return foundResult('spt-data', 'database/templates/quests.json', hit);
          }
        }
      }
      return notFoundResult('spt-data', `Quest variable "${id}" was not found in database/templates/quests.json.`);
    }

    case 'storyChapter': {
      const mainQuestsRaw = readJsoncIfExists(join(db, 'templates', 'mainQuests.json'));
      if (Array.isArray(mainQuestsRaw)) {
        for (const entry of mainQuestsRaw) {
          if (
            isRecord(entry) &&
            normalizeMongoId(entry['id'] ?? entry['_id'] ?? entry['chapterId']) === id
          ) {
            return foundResult('spt-data', 'database/templates/mainQuests.json', entry);
          }
        }
      } else if (isRecord(mainQuestsRaw)) {
        const chapters = mainQuestsRaw['chapters'];
        if (Array.isArray(chapters)) {
          for (const ch of chapters) {
            if (
              isRecord(ch) &&
              normalizeMongoId(ch['id'] ?? ch['_id'] ?? ch['chapterId']) === id
            ) {
              return foundResult('spt-data', 'database/templates/mainQuests.json', ch);
            }
          }
        } else if (isRecord(chapters)) {
          const hit = findRecordEntryById(chapters, id);
          if (hit !== undefined) {
            return foundResult('spt-data', 'database/templates/mainQuests.json', hit);
          }
        }
      }

      const notesRaw = readJsoncIfExists(join(db, 'templates', 'mainQuestNotes.json'));
      if (notesRaw !== undefined) {
        const noteList: unknown[] = Array.isArray(notesRaw)
          ? notesRaw
          : isRecord(notesRaw) && Array.isArray(notesRaw['notes'])
            ? notesRaw['notes']
            : isRecord(notesRaw)
              ? Object.values(notesRaw)
              : [];
        for (const note of noteList) {
          if (!isRecord(note)) {
            continue;
          }
          if (
            normalizeMongoId(note['id'] ?? note['_id']) === id ||
            normalizeMongoId(note['chapterId']) === id
          ) {
            return foundResult('spt-data', 'database/templates/mainQuestNotes.json', note);
          }
        }
      }
      return notFoundResult('spt-data', `Story chapter "${id}" was not found in mainQuests or mainQuestNotes.`);
    }

    case 'trader': {
      const tradersDir = join(db, 'traders');
      const directPath = join(tradersDir, id, 'base.json');
      const directBase = readJsoncIfExists(directPath);
      if (isRecord(directBase)) {
        return foundResult('spt-data', `database/traders/${id}/base.json`, directBase);
      }
      for (const dirName of listSubdirsSorted(tradersDir)) {
        const baseRaw = readJsoncIfExists(join(tradersDir, dirName, 'base.json'));
        if (!isRecord(baseRaw)) {
          continue;
        }
        if (normalizeMongoId(baseRaw['_id'] ?? dirName) === id) {
          return foundResult('spt-data', `database/traders/${dirName}/base.json`, baseRaw);
        }
      }
      return notFoundResult('spt-data', `Trader "${id}" was not found under database/traders/.`);
    }

    case 'suit': {
      const tradersDir = join(db, 'traders');
      const tryTraderDir = (dirName: string): RawEntityExtractionResult | null => {
        const suitsRaw = readJsoncIfExists(join(tradersDir, dirName, 'suits.json'));
        if (!Array.isArray(suitsRaw)) {
          return null;
        }
        for (const suit of suitsRaw) {
          if (!isRecord(suit)) {
            continue;
          }
          if (
            normalizeMongoId(suit['suiteId']) === id ||
            normalizeMongoId(suit['_id']) === id
          ) {
            return foundResult('spt-data', `database/traders/${dirName}/suits.json`, suit);
          }
        }
        return null;
      };

      if (parentId) {
        const direct = tryTraderDir(parentId);
        if (direct) {
          return direct;
        }
      }
      for (const dirName of listSubdirsSorted(tradersDir)) {
        const hit = tryTraderDir(dirName);
        if (hit) {
          return hit;
        }
      }
      return notFoundResult('spt-data', `Suit "${id}" was not found in database/traders/*/suits.json.`);
    }

    case 'location': {
      const locationsDir = join(db, 'locations');
      const tryMapDir = (dirName: string): RawEntityExtractionResult | null => {
        const baseRaw = readJsoncIfExists(join(locationsDir, dirName, 'base.json'));
        if (!isRecord(baseRaw)) {
          return null;
        }
        const baseId = normalizeMongoId(baseRaw['_Id'] ?? baseRaw['_id'] ?? baseRaw['id']);
        if (baseId === id) {
          return foundResult('spt-data', `database/locations/${dirName}/base.json`, baseRaw);
        }
        return null;
      };

      const safeMapKey = safeSingleSegment(hint?.mapKey);
      if (safeMapKey) {
        const direct = tryMapDir(safeMapKey);
        if (direct) {
          return direct;
        }
      }
      for (const dirName of listSubdirsSorted(locationsDir)) {
        const hit = tryMapDir(dirName);
        if (hit) {
          return hit;
        }
      }
      return notFoundResult('spt-data', `Location "${id}" was not found under database/locations/.`);
    }

    case 'handbookCategory': {
      const handbookRaw = readJsoncIfExists(join(db, 'templates', 'handbook.json'));
      if (isRecord(handbookRaw)) {
        const cats = getArray(handbookRaw, 'Categories');
        if (cats) {
          for (const cat of cats) {
            if (isRecord(cat) && normalizeMongoId(cat['Id']) === id) {
              return foundResult('spt-data', 'database/templates/handbook.json', cat);
            }
          }
        }
      }
      return notFoundResult('spt-data', `Handbook category "${id}" was not found in database/templates/handbook.json.`);
    }

    case 'hideoutArea': {
      const areasRaw = readJsoncIfExists(join(db, 'hideout', 'areas.json'));
      if (Array.isArray(areasRaw)) {
        for (const area of areasRaw) {
          if (isRecord(area) && normalizeMongoId(area['_id']) === id) {
            return foundResult('spt-data', 'database/hideout/areas.json', area);
          }
        }
      }
      return notFoundResult('spt-data', `Hideout area "${id}" was not found in database/hideout/areas.json.`);
    }

    case 'hideoutRecipe': {
      const prodRaw = readJsoncIfExists(join(db, 'hideout', 'production.json'));
      if (isRecord(prodRaw)) {
        for (const listKey of ['recipes', 'scavRecipes']) {
          const list = getArray(prodRaw, listKey);
          if (!list) {
            continue;
          }
          for (const rec of list) {
            if (isRecord(rec) && normalizeMongoId(rec['_id']) === id) {
              return foundResult('spt-data', 'database/hideout/production.json', rec);
            }
          }
        }
      }
      const scavRaw = readJsoncIfExists(join(db, 'hideout', 'scavcase.json'));
      if (Array.isArray(scavRaw)) {
        for (const scav of scavRaw) {
          if (isRecord(scav) && normalizeMongoId(scav['_id']) === id) {
            return foundResult('spt-data', 'database/hideout/scavcase.json', scav);
          }
        }
      }
      return notFoundResult('spt-data', `Hideout recipe "${id}" was not found in database/hideout/.`);
    }

    case 'hideoutCustomisation': {
      const custRaw = readJsoncIfExists(join(db, 'hideout', 'customisation.json'));
      if (isRecord(custRaw)) {
        for (const listKey of ['globals', 'slots']) {
          const list = getArray(custRaw, listKey);
          if (!list) {
            continue;
          }
          for (const entry of list) {
            if (isRecord(entry) && normalizeMongoId(entry['id'] ?? entry['_id']) === id) {
              return foundResult('spt-data', 'database/hideout/customisation.json', entry);
            }
          }
        }
      }
      return notFoundResult(
        'spt-data',
        `Hideout customisation "${id}" was not found in database/hideout/customisation.json.`
      );
    }

    case 'itemPreset': {
      const globalsRaw = readJsoncIfExists(join(db, 'globals.json'));
      if (isRecord(globalsRaw)) {
        const presets = getRecord(globalsRaw, 'ItemPresets');
        if (presets) {
          const hit = findRecordEntryById(presets, id);
          if (hit !== undefined) {
            return foundResult('spt-data', 'database/globals.json', hit);
          }
        }
      }
      return notFoundResult('spt-data', `Item preset "${id}" was not found in database/globals.json.`);
    }

    case 'customization':
    case 'customizationNode': {
      const custRaw = readJsoncIfExists(join(db, 'templates', 'customization.json'));
      if (isRecord(custRaw)) {
        const hit = findRecordEntryById(custRaw, id);
        if (hit !== undefined) {
          return foundResult('spt-data', 'database/templates/customization.json', hit);
        }
      }
      return notFoundResult(
        'spt-data',
        `Customization "${id}" was not found in database/templates/customization.json.`
      );
    }

    case 'achievement': {
      const achRaw = readJsoncIfExists(join(db, 'templates', 'achievements.json'));
      if (Array.isArray(achRaw)) {
        for (const ach of achRaw) {
          if (isRecord(ach) && normalizeMongoId(ach['id'] ?? ach['_id']) === id) {
            return foundResult('spt-data', 'database/templates/achievements.json', ach);
          }
        }
      } else if (isRecord(achRaw)) {
        const hit = findRecordEntryById(achRaw, id);
        if (hit !== undefined) {
          return foundResult('spt-data', 'database/templates/achievements.json', hit);
        }
      }
      return notFoundResult(
        'spt-data',
        `Achievement "${id}" was not found in database/templates/achievements.json.`
      );
    }

    case 'config': {
      const configsDir = join(resolved.dataRoot, 'configs');
      const tryConfigFile = (fileName: string): RawEntityExtractionResult | null => {
        const cfgRaw = readJsoncIfExists(join(configsDir, fileName));
        if (cfgRaw === undefined) {
          return null;
        }
        const hit = findConfigIdContext(cfgRaw, id);
        if (hit !== undefined) {
          return foundResult('spt-data', `configs/${fileName}`, hit);
        }
        return null;
      };

      const safeCfg = safeSingleSegment(hint?.configFile);
      if (safeCfg && safeCfg.toLowerCase().endsWith('.json')) {
        const direct = tryConfigFile(safeCfg);
        if (direct) {
          return direct;
        }
      }
      if (existsSync(configsDir)) {
        let files: string[] = [];
        try {
          files = readdirSync(configsDir, { withFileTypes: true })
            .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
            .map((e) => e.name)
            .sort((a, b) => a.localeCompare(b));
        } catch {
          files = [];
        }
        for (const fileName of files) {
          const hit = tryConfigFile(fileName);
          if (hit) {
            return hit;
          }
        }
      }
      return notFoundResult('spt-data', `Config ID "${id}" was not found under configs/.`);
    }
    default:
      return notFoundResult('spt-data', `Unsupported entity kind "${String(kind)}".`);
  }
}
