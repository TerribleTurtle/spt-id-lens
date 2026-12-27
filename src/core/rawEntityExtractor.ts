import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  getArray,
  getNonEmptyString,
  getNumber,
  getPropertyCI,
  getRecord,
  isRecord,
  normalizeMongoId,
  readJsoncFile,
  type JsonRecord,
} from './json.js';
import {
  detectDataSource,
  resolveSptDataPaths,
  type ResolvedSptDataPaths,
} from './paths.js';
import {
  inflateGzipWithCap,
  MAX_SNAPSHOT_INFLATED_BYTES,
  SnapshotLoadError,
} from './snapshotLoader.js';
import {
  ENTITY_KIND_LABELS,
  type DataSourceKind,
  type EntityKind,
  type ExtractRawEntityHint,
} from './types.js';

export const RAW_ENTITY_SCHEME = 'spt-id-lens';
export const RAW_ENTITY_AUTHORITY = 'entity';
export const CMD_OPEN_RAW_JSON = 'sptIdLens.openRawJson';
export const INTERNAL_CMD_COPY_ID = 'sptIdLens._copyId';
export const SNAPSHOT_PRUNED_BANNER =
  '// Pruned snapshot entry — switch to live SPT_Data for full raw JSON';
export const MAX_RAW_ENTITY_JSON_BYTES = 8 * 1024 * 1024; // 8 MB IPC/viewer cap

const VALID_ENTITY_KINDS: ReadonlySet<string> = new Set<string>(
  Object.keys(ENTITY_KIND_LABELS)
);
const VIRTUAL_URI_PATH_RE = /^\/([a-zA-Z]+)\/([0-9a-fA-F]{24})\.jsonc$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const SLOT_CONTAINER_KEYS: readonly string[] = [
  'Slots',
  'Grids',
  'Chambers',
  'StackSlots',
  'Cartridges',
];
const MAX_RECURSION_DEPTH = 16;

export interface RawEntityExtractionResult {
  found: boolean;
  sourceKind: DataSourceKind;
  sourceRelPath?: string;
  rawJson?: string;
  reason?: string;
}

export function isValidEntityKind(value: unknown): value is EntityKind {
  return typeof value === 'string' && VALID_ENTITY_KINDS.has(value);
}

export function buildRawEntityUriString(kind: EntityKind, id: string): string | null {
  if (!isValidEntityKind(kind) || kind === 'custom') {
    return null;
  }
  const normalized = normalizeMongoId(id);
  if (!normalized) {
    return null;
  }
  return `${RAW_ENTITY_SCHEME}://${RAW_ENTITY_AUTHORITY}/${kind}/${normalized}.jsonc`;
}

export function parseRawEntityUriParts(
  authority: string,
  uriPath: string
): { kind: EntityKind; id: string } | null {
  if (authority !== RAW_ENTITY_AUTHORITY) {
    return null;
  }
  const match = VIRTUAL_URI_PATH_RE.exec(uriPath);
  if (!match) {
    return null;
  }
  const rawKind = match[1];
  const rawId = match[2];
  if (!rawKind || !rawId || !isValidEntityKind(rawKind) || rawKind === 'custom') {
    return null;
  }
  const normalized = normalizeMongoId(rawId);
  if (!normalized) {
    return null;
  }
  return { kind: rawKind, id: normalized };
}

function safeSingleSegment(value: string | undefined): string | null {
  if (!value || value === '.' || value === '..' || !SAFE_SEGMENT_RE.test(value)) {
    return null;
  }
  return value;
}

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

function findRecordEntryById(record: JsonRecord, targetId: string): unknown | undefined {
  if (Object.prototype.hasOwnProperty.call(record, targetId)) {
    return record[targetId];
  }
  for (const [k, v] of Object.entries(record)) {
    if (normalizeMongoId(k) === targetId) {
      return v;
    }
    if (isRecord(v) && normalizeMongoId(v['_id'] ?? v['id']) === targetId) {
      return v;
    }
  }
  return undefined;
}

function findSlotInProps(props: JsonRecord | undefined, slotId: string): JsonRecord | undefined {
  if (!props) {
    return undefined;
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
      if (normalizeMongoId(entry['_id'] ?? entry['id']) === slotId) {
        return entry;
      }
    }
  }
  return undefined;
}

function findProtoOwnerObject(
  node: unknown,
  protoId: string,
  depth = 0
): JsonRecord | undefined {
  if (depth > MAX_RECURSION_DEPTH || node === null || typeof node !== 'object') {
    return undefined;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findProtoOwnerObject(item, protoId, depth + 1);
      if (hit) {
        return hit;
      }
    }
    return undefined;
  }
  if (!isRecord(node)) {
    return undefined;
  }
  if (normalizeMongoId(node['_proto'] ?? node['protoId']) === protoId) {
    return node;
  }
  for (const val of Object.values(node)) {
    if (val !== null && typeof val === 'object') {
      const hit = findProtoOwnerObject(val, protoId, depth + 1);
      if (hit) {
        return hit;
      }
    }
  }
  return undefined;
}

function findQuestConditionRecursive(
  conditionsRaw: unknown,
  condId: string,
  depth = 0
): JsonRecord | undefined {
  if (depth > MAX_RECURSION_DEPTH || !Array.isArray(conditionsRaw)) {
    return undefined;
  }
  for (const rawCond of conditionsRaw) {
    if (!isRecord(rawCond)) {
      continue;
    }
    const props = isRecord(rawCond['props'])
      ? rawCond['props']
      : isRecord(rawCond['_props'])
        ? rawCond['_props']
        : undefined;
    if (normalizeMongoId(rawCond['id'] ?? props?.['id']) === condId) {
      return rawCond;
    }

    const counter = isRecord(rawCond['counter'])
      ? rawCond['counter']
      : isRecord(props?.['counter'])
        ? props['counter']
        : undefined;
    if (counter) {
      const nested = findQuestConditionRecursive(counter['conditions'], condId, depth + 1);
      if (nested) {
        return nested;
      }
    }
    if (Array.isArray(rawCond['counterConditions'])) {
      const nested = findQuestConditionRecursive(rawCond['counterConditions'], condId, depth + 1);
      if (nested) {
        return nested;
      }
    }
    const vis = rawCond['visibilityConditions'] ?? props?.['visibilityConditions'];
    if (Array.isArray(vis)) {
      const nested = findQuestConditionRecursive(vis, condId, depth + 1);
      if (nested) {
        return nested;
      }
    }
  }
  return undefined;
}

function targetContainsId(targetRaw: unknown, targetId: string): boolean {
  if (typeof targetRaw === 'string') {
    return normalizeMongoId(targetRaw) === targetId;
  }
  if (Array.isArray(targetRaw)) {
    return targetRaw.some((item) => normalizeMongoId(item) === targetId);
  }
  return false;
}

function collectQuestVariableConditions(
  conditionsRaw: unknown,
  varId: string,
  matches: JsonRecord[],
  depth = 0
): void {
  if (depth > MAX_RECURSION_DEPTH || !Array.isArray(conditionsRaw)) {
    return;
  }
  for (const rawCond of conditionsRaw) {
    if (!isRecord(rawCond)) {
      continue;
    }
    const props = isRecord(rawCond['props'])
      ? rawCond['props']
      : isRecord(rawCond['_props'])
        ? rawCond['_props']
        : undefined;
    const condType =
      getNonEmptyString(rawCond, 'conditionType') ??
      getNonEmptyString(rawCond, '_parent');
    if (condType === 'GlobalVariableValue') {
      const targetRaw = rawCond['target'] ?? props?.['target'] ?? rawCond['targets'];
      if (targetContainsId(targetRaw, varId)) {
        matches.push(rawCond);
      }
    }

    const counter = isRecord(rawCond['counter'])
      ? rawCond['counter']
      : isRecord(props?.['counter'])
        ? props['counter']
        : undefined;
    if (counter) {
      collectQuestVariableConditions(counter['conditions'], varId, matches, depth + 1);
    }
    if (Array.isArray(rawCond['counterConditions'])) {
      collectQuestVariableConditions(rawCond['counterConditions'], varId, matches, depth + 1);
    }
    const vis = rawCond['visibilityConditions'] ?? props?.['visibilityConditions'];
    if (Array.isArray(vis)) {
      collectQuestVariableConditions(vis, varId, matches, depth + 1);
    }
  }
}

function findQuestVariableMatch(
  quest: JsonRecord,
  questId: string,
  varId: string,
  stageNames: readonly string[],
  rewardStages: readonly string[]
): unknown | undefined {
  const matches: JsonRecord[] = [];
  const conds = getRecord(quest, 'conditions');
  if (conds) {
    for (const stage of stageNames) {
      collectQuestVariableConditions(conds[stage], varId, matches);
    }
  }
  const rewards = getRecord(quest, 'rewards');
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
        if (
          getNonEmptyString(rew, 'type') === 'GlobalVariable' &&
          targetContainsId(rew['target'], varId)
        ) {
          matches.push(rew);
        }
      }
    }
  }
  if (matches.length === 0) {
    return undefined;
  }
  if (matches.length === 1) {
    return matches[0];
  }
  return {
    questId,
    variableId: varId,
    references: matches,
  };
}

function findConfigIdContext(node: unknown, targetId: string, depth = 0): unknown | undefined {
  if (depth > MAX_RECURSION_DEPTH || node === null || typeof node !== 'object') {
    return undefined;
  }
  if (Array.isArray(node)) {
    for (const el of node) {
      if (typeof el === 'string' && normalizeMongoId(el) === targetId) {
        return node;
      }
    }
    for (const el of node) {
      if (el !== null && typeof el === 'object') {
        const hit = findConfigIdContext(el, targetId, depth + 1);
        if (hit !== undefined) {
          return hit;
        }
      }
    }
    return undefined;
  }
  if (!isRecord(node)) {
    return undefined;
  }

  for (const [k, v] of Object.entries(node)) {
    if (normalizeMongoId(k) === targetId) {
      return { [k]: v };
    }
    if (typeof v === 'string' && normalizeMongoId(v) === targetId) {
      return { [k]: v };
    }
    if (
      Array.isArray(v) &&
      v.some((item) => typeof item === 'string' && normalizeMongoId(item) === targetId)
    ) {
      return { [k]: v };
    }
  }

  for (const v of Object.values(node)) {
    if (v !== null && typeof v === 'object') {
      const hit = findConfigIdContext(v, targetId, depth + 1);
      if (hit !== undefined) {
        return hit;
      }
    }
  }
  return undefined;
}

function foundResult(
  sourceKind: DataSourceKind,
  sourceRelPath: string,
  value: unknown,
  maxBytes = MAX_RAW_ENTITY_JSON_BYTES
): RawEntityExtractionResult {
  const serialized = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return {
      found: true,
      sourceKind,
      sourceRelPath,
      rawJson: serialized,
    };
  }
  // Truncate safely on UTF-8 byte boundary and annotate so IPC/editor stay bounded
  const truncated = Buffer.from(serialized, 'utf8').subarray(0, maxBytes).toString('utf8');
  return {
    found: true,
    sourceKind,
    sourceRelPath,
    rawJson: `// Output truncated at ${(maxBytes / (1024 * 1024)).toFixed(1)} MB limit\n${truncated}\n// ... truncated`,
  };
}

function notFoundResult(sourceKind: DataSourceKind, reason: string): RawEntityExtractionResult {
  return {
    found: false,
    sourceKind,
    reason,
  };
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
      if (existsSync(directPath)) {
        const baseRaw = readJsoncFile(directPath);
        if (isRecord(baseRaw)) {
          return foundResult('spt-data', `database/traders/${id}/base.json`, baseRaw);
        }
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
    throw new SnapshotLoadError('SNAPSHOT_INVALID_JSON', `Snapshot JSON is invalid: ${msg}`);
  }
  if (!isRecord(parsed) || getNumber(parsed, 'schemaVersion') !== 2) {
    throw new SnapshotLoadError(
      'SNAPSHOT_SCHEMA_UNSUPPORTED',
      'Snapshot must be a valid schemaVersion 2 object.'
    );
  }
  return parsed;
}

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
        if (safeMapKey) {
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
        if (safeCfg && Object.prototype.hasOwnProperty.call(configs, safeCfg)) {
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

export async function extractRawEntity(
  sourcePath: string,
  rawId: string,
  kind: EntityKind,
  hint?: ExtractRawEntityHint,
  preParsedSnapshot?: JsonRecord
): Promise<RawEntityExtractionResult> {
  const source = detectDataSource(sourcePath);
  if (source.kind === 'snapshot') {
    return extractRawEntityFromSnapshot(
      source.rootPath,
      rawId,
      kind,
      hint,
      MAX_SNAPSHOT_INFLATED_BYTES,
      preParsedSnapshot
    );
  }
  const resolved = resolveSptDataPaths(source.rootPath);
  if (!resolved) {
    return notFoundResult(
      'spt-data',
      `Could not resolve SPT database/ directory under: ${source.rootPath}`
    );
  }
  return extractRawEntityFromSptData(resolved, rawId, kind, hint);
}

function sanitizeCommentLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

export function formatRawEntityDocument(params: {
  id: string;
  kind: EntityKind;
  entityName?: string;
  result: RawEntityExtractionResult;
}): string {
  const kindLabel = ENTITY_KIND_LABELS[params.kind] ?? params.kind;
  const normalizedId = normalizeMongoId(params.id) ?? sanitizeCommentLine(params.id);
  const namePrefix = params.entityName
    ? `${sanitizeCommentLine(params.entityName)} (${kindLabel})`
    : kindLabel;

  if (!params.result.found || !params.result.rawJson) {
    const reason = sanitizeCommentLine(
      params.result.reason ?? 'Entry not available in the active SPT data source.'
    );
    return [
      `// Raw SPT JSON not found for ${namePrefix} · ${normalizedId}`,
      `// ${reason}`,
      '{}',
      '',
    ].join('\n');
  }

  const sourceLabel = sanitizeCommentLine(params.result.sourceRelPath ?? 'unknown');
  if (params.result.sourceKind === 'snapshot') {
    return [
      SNAPSHOT_PRUNED_BANNER,
      `// ${namePrefix} · ${normalizedId} · ${sourceLabel}`,
      params.result.rawJson,
      '',
    ].join('\n');
  }

  return [
    `// SPT_Data: ${sourceLabel}`,
    `// ${namePrefix} · ${normalizedId}`,
    params.result.rawJson,
    '',
  ].join('\n');
}
