import { walkQuestConditions } from './catalogHelpers.js';
import {
  getArray,
  getNonEmptyString,
  getPropertyCI,
  getRecord,
  isRecord,
  normalizeMongoId,
  type JsonRecord,
} from './json.js';
import type { DataSourceKind } from './types.js';

const MAX_RAW_ENTITY_JSON_BYTES = 8 * 1024 * 1024; // 8 MB IPC/viewer cap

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

export function safeSingleSegment(value: string | undefined): string | null {
  if (!value || value === '.' || value === '..' || !SAFE_SEGMENT_RE.test(value)) {
    return null;
  }
  return value;
}

export function findRecordEntryById(record: JsonRecord, targetId: string): unknown | undefined {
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

export function findSlotInProps(
  props: JsonRecord | undefined,
  slotId: string
): JsonRecord | undefined {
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

export function findProtoOwnerObject(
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

export function findQuestConditionRecursive(
  conditionsRaw: unknown,
  condId: string
): JsonRecord | undefined {
  let found: JsonRecord | undefined;
  walkQuestConditions(conditionsRaw, (rawCond, props) => {
    if (normalizeMongoId(rawCond['id'] ?? props?.['id']) === condId) {
      found = rawCond;
      return true;
    }
    return false;
  });
  return found;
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

export function findQuestVariableMatch(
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
      walkQuestConditions(conds[stage], (rawCond, props) => {
        const condType =
          getNonEmptyString(rawCond, 'conditionType') ??
          getNonEmptyString(rawCond, '_parent');
        if (condType === 'GlobalVariableValue') {
          const targetRaw = rawCond['target'] ?? props?.['target'] ?? rawCond['targets'];
          if (targetContainsId(targetRaw, varId)) {
            matches.push(rawCond);
          }
        }
      });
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

export function findConfigIdContext(
  node: unknown,
  targetId: string,
  depth = 0
): unknown | undefined {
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

export function foundResult(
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

export function notFoundResult(
  sourceKind: DataSourceKind,
  reason: string
): RawEntityExtractionResult {
  return {
    found: false,
    sourceKind,
    reason,
  };
}
