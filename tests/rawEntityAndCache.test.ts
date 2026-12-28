import {
  cpSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDirTracker } from './helpers.js';
import {
  CACHE_FORMAT_VERSION,
  computeLiveSptFingerprint,
  computeSnapshotFingerprint,
  readCachedIndex,
  writeCachedIndex,
} from '../src/core/cache.js';
import { UNKNOWN_ID_DIAGNOSTIC_CODE } from '../src/core/diagnosticsEngine.js';
import {
  extractRawEntityCached,
  loadIndex,
  SnapshotObjectCache,
} from '../src/core/indexFacade.js';
import { isRecord } from '../src/core/json.js';
import { detectDataSource, resolveSptDataPaths } from '../src/core/paths.js';
import { extractRawEntityFromSnapshot } from '../src/core/rawEntitySnapshot.js';
import { extractRawEntityFromSptData } from '../src/core/rawEntitySptData.js';
import { loadFromSptData } from '../src/core/sptLoader.js';
import {
  handleWorkerRequest,
  resetWorkerCatalogCacheForTest,
} from '../src/worker/indexer.worker.js';

const FIXTURE_SPT50 = resolve(process.cwd(), 'tests', 'fixtures', 'spt50');
const makeTempDir = createTempDirTracker();

function writeGzipJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, gzipSync(Buffer.from(JSON.stringify(value), 'utf8')));
}

function parseRawJsonRecord(rawJson: string | undefined): Record<string, unknown> {
  expect(rawJson).toBeDefined();
  const parsed: unknown = JSON.parse(rawJson ?? '');
  expect(isRecord(parsed)).toBe(true);
  if (!isRecord(parsed)) {
    throw new Error('Expected rawJson to parse to a JSON object');
  }
  return parsed;
}

describe('extractRawEntityFromSnapshot — all entity kinds & edge cases', () => {
  const IDS = {
    node: '100000000000000000000001',
    itemA: '100000000000000000000002',
    slotA: '100000000000000000000003',
    itemB: '100000000000000000000004',
    slotB: '100000000000000000000005',
    itemProtoA: '100000000000000000000010',
    itemProtoB: '100000000000000000000011',
    handbookCat: '200000000000000000000001',
    custNode: '300000000000000000000001',
    custLeaf: '300000000000000000000002',
    custProto: '300000000000000000000010',
    questA: '400000000000000000000001',
    condStart: '400000000000000000000002',
    varSingle: '400000000000000000000003',
    condCounter: '400000000000000000000004',
    condNested: '400000000000000000000005',
    condMultiVar: '400000000000000000000010',
    varMulti: '400000000000000000000011',
    questB: '400000000000000000000020',
    condFailB: '400000000000000000000021',
    storyChapter: '410000000000000000000001',
    achievement: '420000000000000000000001',
    traderA: '500000000000000000000001',
    traderB: '500000000000000000000002',
    suitASuite: '510000000000000000000001',
    suitAId: '510000000000000000000002',
    suitBSuite: '510000000000000000000003',
    suitBId: '510000000000000000000004',
    locAlpha: '600000000000000000000001',
    locBeta: '600000000000000000000002',
    hideoutArea: '700000000000000000000001',
    recipeStd: '710000000000000000000001',
    recipeScav: '720000000000000000000001',
    hideoutCustGlobal: '730000000000000000000001',
    hideoutCustSlot: '730000000000000000000002',
    itemPreset: '800000000000000000000001',
    configItem: '900000000000000000000001',
    configLoot: '900000000000000000000002',
    wrongParent: 'ffffffffffffffffffffffff',
  } as const;

  function createCleanRoomSnapshotPath(): string {
    const dir = makeTempDir('spt-snap-all-kinds-');
    const snapPath = join(dir, 'cleanroom.v2.json.gz');
    writeGzipJson(snapPath, {
      schemaVersion: 2,
      locales: {
        [`${IDS.itemA} Name`]: 'Cleanroom Rifle',
        [`${IDS.node} Name`]: 'Cleanroom Root Node',
      },
      items: {
        [IDS.node]: {
          id: IDS.node,
          name: 'Node_Root',
          type: 'Node',
          props: {},
        },
        [IDS.itemA]: {
          id: IDS.itemA,
          name: 'Rifle_Alpha',
          parentId: IDS.node,
          type: 'Item',
          protoId: IDS.itemProtoA,
          props: {
            Slots: [{ _id: IDS.slotA, _name: 'mod_barrel' }],
          },
        },
        [IDS.itemB]: {
          id: IDS.itemB,
          name: 'Rig_Beta',
          parentId: IDS.node,
          type: 'Item',
          props: {
            Grids: [{ id: IDS.slotB, _name: 'main_grid' }],
            Nested: { _proto: IDS.itemProtoB },
          },
        },
      },
      customization: {
        [IDS.custNode]: {
          id: IDS.custNode,
          name: 'Cust_Node',
          type: 'Node',
        },
        [IDS.custLeaf]: {
          id: IDS.custLeaf,
          name: 'Cust_Jacket',
          parentId: IDS.custNode,
          type: 'Item',
          protoId: IDS.custProto,
        },
      },
      quests: {
        [IDS.questA]: {
          id: IDS.questA,
          rawQuestName: 'Quest Alpha',
          storyChapterId: IDS.storyChapter,
          conditions: {
            availableForStart: [
              {
                id: IDS.condStart,
                conditionType: 'GlobalVariableValue',
                target: IDS.varSingle,
              },
              {
                id: IDS.condMultiVar,
                conditionType: 'GlobalVariableValue',
                target: [IDS.varMulti],
              },
            ],
            availableForFinish: [
              {
                id: IDS.condCounter,
                conditionType: 'CounterCreator',
                counter: {
                  conditions: [{ id: IDS.condNested, conditionType: 'Kills' }],
                },
              },
            ],
          },
          rewards: {
            success: [{ type: 'GlobalVariable', target: IDS.varMulti }],
          },
        },
        [IDS.questB]: {
          id: IDS.questB,
          rawQuestName: 'Quest Beta',
          storyChapterId: IDS.storyChapter,
          conditions: {
            fail: [{ id: IDS.condFailB, conditionType: 'LeaveItemAtLocation' }],
          },
        },
      },
      traders: {
        [IDS.traderA]: {
          id: IDS.traderA,
          base: { nickname: 'Broker', currency: 'RUB' },
          offers: [{ id: 'offer-1' }, { id: 'offer-2' }],
          suits: [{ id: IDS.suitAId, suiteId: IDS.suitASuite }],
          services: [{ name: 'Repair' }],
        },
        [IDS.traderB]: {
          id: IDS.traderB,
          base: { nickname: 'Tailor', currency: 'EUR' },
          offers: [],
          suits: [{ id: IDS.suitBId, suiteId: IDS.suitBSuite }],
          services: [],
        },
      },
      locations: {
        zone_alpha: {
          base: { baseId: IDS.locAlpha, id: 'zone_alpha', rawName: 'Alpha Zone' },
        },
        zone_beta: {
          base: { baseId: IDS.locBeta, id: 'zone_beta', rawName: 'Beta Zone' },
        },
      },
      economy: {
        handbookCategories: {
          [IDS.handbookCat]: { id: IDS.handbookCat, parentId: null },
        },
      },
      hideout: {
        areas: {
          [IDS.hideoutArea]: { id: IDS.hideoutArea, type: 10 },
        },
        recipes: {
          [IDS.recipeStd]: { id: IDS.recipeStd, areaType: 10 },
        },
        scavRecipes: {
          [IDS.recipeScav]: { id: IDS.recipeScav, productionTime: 3600 },
        },
        customisationGlobals: {
          [IDS.hideoutCustGlobal]: { id: IDS.hideoutCustGlobal, type: 'Wall' },
        },
        customisationSlots: {
          [IDS.hideoutCustSlot]: { id: IDS.hideoutCustSlot, type: 'Poster' },
        },
      },
      globals: {
        itemPresets: {
          [IDS.itemPreset]: { id: IDS.itemPreset, name: 'Alpha Preset' },
        },
      },
      configs: {
        'item.json': { blacklist: [IDS.configItem] },
        'loot.json': { specialTarget: IDS.configLoot },
      },
    });
    return snapPath;
  }

  it('extracts item, node, itemSlot (hinted + fallback), and itemPrototype (items & customization, hinted + fallback)', async () => {
    const snapPath = createCleanRoomSnapshotPath();

    const itemRes = await extractRawEntityFromSnapshot(snapPath, IDS.itemA, 'item');
    expect(itemRes.found).toBe(true);
    expect(itemRes.sourceKind).toBe('snapshot');
    expect(itemRes.sourceRelPath).toBe('snapshot:items');
    expect(parseRawJsonRecord(itemRes.rawJson)['name']).toBe('Rifle_Alpha');

    const nodeRes = await extractRawEntityFromSnapshot(snapPath, IDS.node, 'node');
    expect(nodeRes.found).toBe(true);
    expect(nodeRes.sourceRelPath).toBe('snapshot:items');
    expect(parseRawJsonRecord(nodeRes.rawJson)['type']).toBe('Node');

    // itemSlot: hinted parentId
    const slotHinted = await extractRawEntityFromSnapshot(snapPath, IDS.slotA, 'itemSlot', {
      parentId: IDS.itemA,
    });
    expect(slotHinted.found).toBe(true);
    expect(slotHinted.sourceRelPath).toBe('snapshot:items');
    expect(parseRawJsonRecord(slotHinted.rawJson)['_name']).toBe('mod_barrel');

    // itemSlot: full-scan fallback (no hint + wrong parentId)
    const slotFallback = await extractRawEntityFromSnapshot(snapPath, IDS.slotB, 'itemSlot', {
      parentId: IDS.wrongParent,
    });
    expect(slotFallback.found).toBe(true);
    expect(parseRawJsonRecord(slotFallback.rawJson)['_name']).toBe('main_grid');

    const slotUnhinted = await extractRawEntityFromSnapshot(snapPath, IDS.slotB, 'itemSlot');
    expect(slotUnhinted.found).toBe(true);
    expect(parseRawJsonRecord(slotUnhinted.rawJson)['id']).toBe(IDS.slotB);

    // itemPrototype in items: hinted + fallback
    const protoItemHinted = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.itemProtoA,
      'itemPrototype',
      { parentId: IDS.itemA }
    );
    expect(protoItemHinted.found).toBe(true);
    expect(protoItemHinted.sourceRelPath).toBe('snapshot:items');
    expect(parseRawJsonRecord(protoItemHinted.rawJson)['protoId']).toBe(IDS.itemProtoA);

    const protoItemFallback = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.itemProtoB,
      'itemPrototype',
      { parentId: IDS.wrongParent }
    );
    expect(protoItemFallback.found).toBe(true);
    expect(protoItemFallback.sourceRelPath).toBe('snapshot:items');
    expect(parseRawJsonRecord(protoItemFallback.rawJson)['_proto']).toBe(IDS.itemProtoB);

    // itemPrototype in customization: hinted + fallback
    const protoCustHinted = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.custProto,
      'itemPrototype',
      { parentId: IDS.custLeaf }
    );
    expect(protoCustHinted.found).toBe(true);
    expect(protoCustHinted.sourceRelPath).toBe('snapshot:customization');
    expect(parseRawJsonRecord(protoCustHinted.rawJson)['protoId']).toBe(IDS.custProto);

    const protoCustFallback = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.custProto,
      'itemPrototype'
    );
    expect(protoCustFallback.found).toBe(true);
    expect(protoCustFallback.sourceRelPath).toBe('snapshot:customization');
  });

  it('extracts quest, questCondition (hinted + fallback + nested), questVariable (single + multi-ref wrapper + hinted + fallback), and storyChapter', async () => {
    const snapPath = createCleanRoomSnapshotPath();

    const questRes = await extractRawEntityFromSnapshot(snapPath, IDS.questA, 'quest');
    expect(questRes.found).toBe(true);
    expect(questRes.sourceRelPath).toBe('snapshot:quests');
    expect(parseRawJsonRecord(questRes.rawJson)['rawQuestName']).toBe('Quest Alpha');

    // questCondition: hinted
    const condHinted = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.condStart,
      'questCondition',
      { parentId: IDS.questA }
    );
    expect(condHinted.found).toBe(true);
    expect(parseRawJsonRecord(condHinted.rawJson)['id']).toBe(IDS.condStart);

    // questCondition: nested inside counter.conditions
    const condNested = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.condNested,
      'questCondition',
      { parentId: IDS.questA }
    );
    expect(condNested.found).toBe(true);
    expect(parseRawJsonRecord(condNested.rawJson)['conditionType']).toBe('Kills');

    // questCondition: fallback scan with wrong parentId
    const condFallback = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.condFailB,
      'questCondition',
      { parentId: IDS.wrongParent }
    );
    expect(condFallback.found).toBe(true);
    expect(parseRawJsonRecord(condFallback.rawJson)['conditionType']).toBe('LeaveItemAtLocation');

    // questVariable: single match (hinted)
    const varSingleRes = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.varSingle,
      'questVariable',
      { parentId: IDS.questA }
    );
    expect(varSingleRes.found).toBe(true);
    const varSingleObj = parseRawJsonRecord(varSingleRes.rawJson);
    expect(varSingleObj['id']).toBe(IDS.condStart);
    expect(varSingleObj['references']).toBeUndefined();

    // questVariable: multi-ref wrapper { questId, variableId, references } (hinted + fallback)
    const varMultiHinted = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.varMulti,
      'questVariable',
      { parentId: IDS.questA }
    );
    expect(varMultiHinted.found).toBe(true);
    const varMultiObj = parseRawJsonRecord(varMultiHinted.rawJson);
    expect(varMultiObj['questId']).toBe(IDS.questA);
    expect(varMultiObj['variableId']).toBe(IDS.varMulti);
    expect(Array.isArray(varMultiObj['references'])).toBe(true);
    if (Array.isArray(varMultiObj['references'])) {
      expect(varMultiObj['references']).toHaveLength(2);
    }

    const varMultiFallback = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.varMulti,
      'questVariable',
      { parentId: IDS.wrongParent }
    );
    expect(varMultiFallback.found).toBe(true);
    expect(parseRawJsonRecord(varMultiFallback.rawJson)['variableId']).toBe(IDS.varMulti);

    // storyChapter
    const chapterRes = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.storyChapter,
      'storyChapter'
    );
    expect(chapterRes.found).toBe(true);
    expect(chapterRes.sourceRelPath).toBe('snapshot:quests');
    const chapterObj = parseRawJsonRecord(chapterRes.rawJson);
    expect(chapterObj['storyChapterId']).toBe(IDS.storyChapter);
    expect(Array.isArray(chapterObj['quests'])).toBe(true);
    if (Array.isArray(chapterObj['quests'])) {
      expect(chapterObj['quests']).toHaveLength(2);
    }
  });

  it('extracts trader (synthesized summary), suit (suiteId & id, hinted + fallback), and location (hinted, traversal fallback, unhinted)', async () => {
    const snapPath = createCleanRoomSnapshotPath();

    // trader: synthesized { id, base, suits, services, offerCount }
    const traderRes = await extractRawEntityFromSnapshot(snapPath, IDS.traderA, 'trader');
    expect(traderRes.found).toBe(true);
    expect(traderRes.sourceRelPath).toBe('snapshot:traders');
    const traderObj = parseRawJsonRecord(traderRes.rawJson);
    expect(traderObj['id']).toBe(IDS.traderA);
    expect(traderObj['offerCount']).toBe(2);
    expect(traderObj['offers']).toBeUndefined();
    expect(isRecord(traderObj['base']) && traderObj['base']['nickname']).toBe('Broker');
    expect(Array.isArray(traderObj['suits'])).toBe(true);
    expect(Array.isArray(traderObj['services'])).toBe(true);

    // suit: suiteId & id with hinted parentId
    const suitBySuiteId = await extractRawEntityFromSnapshot(snapPath, IDS.suitASuite, 'suit', {
      parentId: IDS.traderA,
    });
    expect(suitBySuiteId.found).toBe(true);
    expect(parseRawJsonRecord(suitBySuiteId.rawJson)['suiteId']).toBe(IDS.suitASuite);

    const suitById = await extractRawEntityFromSnapshot(snapPath, IDS.suitAId, 'suit', {
      parentId: IDS.traderA,
    });
    expect(suitById.found).toBe(true);
    expect(parseRawJsonRecord(suitById.rawJson)['id']).toBe(IDS.suitAId);

    // suit: fallback scan (wrong parentId & unhinted)
    const suitFallbackSuite = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.suitBSuite,
      'suit',
      { parentId: IDS.wrongParent }
    );
    expect(suitFallbackSuite.found).toBe(true);
    expect(parseRawJsonRecord(suitFallbackSuite.rawJson)['suiteId']).toBe(IDS.suitBSuite);

    const suitFallbackId = await extractRawEntityFromSnapshot(snapPath, IDS.suitBId, 'suit');
    expect(suitFallbackId.found).toBe(true);
    expect(parseRawJsonRecord(suitFallbackId.rawJson)['id']).toBe(IDS.suitBId);

    // location: hinted mapKey, traversal ../evil fallback, unhinted scan
    const locHinted = await extractRawEntityFromSnapshot(snapPath, IDS.locAlpha, 'location', {
      mapKey: 'zone_alpha',
    });
    expect(locHinted.found).toBe(true);
    expect(locHinted.sourceRelPath).toBe('snapshot:locations.zone_alpha');

    const locTraversal = await extractRawEntityFromSnapshot(snapPath, IDS.locBeta, 'location', {
      mapKey: '../evil',
    });
    expect(locTraversal.found).toBe(true);
    expect(locTraversal.sourceRelPath).toBe('snapshot:locations.zone_beta');

    const locUnhinted = await extractRawEntityFromSnapshot(snapPath, IDS.locBeta, 'location');
    expect(locUnhinted.found).toBe(true);
    expect(locUnhinted.sourceRelPath).toBe('snapshot:locations.zone_beta');
  });

  it('extracts handbookCategory, hideoutArea, hideoutRecipe, hideoutCustomisation, itemPreset, customization/Node, config, and rejects achievement/custom/invalid', async () => {
    const snapPath = createCleanRoomSnapshotPath();

    const hbRes = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.handbookCat,
      'handbookCategory'
    );
    expect(hbRes.found).toBe(true);
    expect(hbRes.sourceRelPath).toBe('snapshot:economy.handbookCategories');

    const areaRes = await extractRawEntityFromSnapshot(snapPath, IDS.hideoutArea, 'hideoutArea');
    expect(areaRes.found).toBe(true);
    expect(areaRes.sourceRelPath).toBe('snapshot:hideout.areas');

    const recipeStd = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.recipeStd,
      'hideoutRecipe'
    );
    expect(recipeStd.found).toBe(true);
    expect(recipeStd.sourceRelPath).toBe('snapshot:hideout.recipes');

    const recipeScav = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.recipeScav,
      'hideoutRecipe'
    );
    expect(recipeScav.found).toBe(true);
    expect(recipeScav.sourceRelPath).toBe('snapshot:hideout.scavRecipes');

    const custGlobal = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.hideoutCustGlobal,
      'hideoutCustomisation'
    );
    expect(custGlobal.found).toBe(true);
    expect(custGlobal.sourceRelPath).toBe('snapshot:hideout.customisationGlobals');

    const custSlot = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.hideoutCustSlot,
      'hideoutCustomisation'
    );
    expect(custSlot.found).toBe(true);
    expect(custSlot.sourceRelPath).toBe('snapshot:hideout.customisationSlots');

    const presetRes = await extractRawEntityFromSnapshot(snapPath, IDS.itemPreset, 'itemPreset');
    expect(presetRes.found).toBe(true);
    expect(presetRes.sourceRelPath).toBe('snapshot:globals.itemPresets');

    const custRes = await extractRawEntityFromSnapshot(snapPath, IDS.custLeaf, 'customization');
    expect(custRes.found).toBe(true);
    expect(custRes.sourceRelPath).toBe('snapshot:customization');

    const custNodeRes = await extractRawEntityFromSnapshot(
      snapPath,
      IDS.custNode,
      'customizationNode'
    );
    expect(custNodeRes.found).toBe(true);
    expect(custNodeRes.sourceRelPath).toBe('snapshot:customization');

    // achievement: clear not-found message
    const achRes = await extractRawEntityFromSnapshot(snapPath, IDS.achievement, 'achievement');
    expect(achRes.found).toBe(false);
    expect(achRes.reason).toContain('live SPT_Data');
    expect(achRes.reason).toContain('achievements.json');

    // config: hinted configFile, traversal ../evil fallback, unhinted scan
    const cfgHinted = await extractRawEntityFromSnapshot(snapPath, IDS.configItem, 'config', {
      configFile: 'item.json',
    });
    expect(cfgHinted.found).toBe(true);
    expect(cfgHinted.sourceRelPath).toBe('snapshot:configs.item.json');

    const cfgTraversal = await extractRawEntityFromSnapshot(snapPath, IDS.configLoot, 'config', {
      configFile: '../evil',
    });
    expect(cfgTraversal.found).toBe(true);
    expect(cfgTraversal.sourceRelPath).toBe('snapshot:configs.loot.json');

    const cfgUnhinted = await extractRawEntityFromSnapshot(snapPath, IDS.configLoot, 'config');
    expect(cfgUnhinted.found).toBe(true);
    expect(cfgUnhinted.sourceRelPath).toBe('snapshot:configs.loot.json');

    // custom: rejected
    const customRes = await extractRawEntityFromSnapshot(snapPath, IDS.itemA, 'custom');
    expect(customRes.found).toBe(false);
    expect(customRes.reason).toContain('Custom .sptids');

    // invalid MongoId: rejected
    const invalidRes = await extractRawEntityFromSnapshot(snapPath, 'not-a-valid-id', 'item');
    expect(invalidRes.found).toBe(false);
    expect(invalidRes.reason).toContain('Invalid 24-hex MongoId');
  });
});

describe('extractRawEntityFromSptData — fallback branches', () => {
  it('extracts hideout/scavcase.json, templates/mainQuestNotes.json, and object-map templates/achievements.json', () => {
    const dir = makeTempDir('spt-raw-fallbacks-');
    cpSync(FIXTURE_SPT50, dir, { recursive: true });
    const resolved = resolveSptDataPaths(dir);
    expect(resolved).not.toBeNull();
    if (!resolved) {
      return;
    }

    const scavCaseId = '720000000000000000000099';
    const noteId = '410000000000000000000099';
    const noteChapterId = '410000000000000000000098';
    const noteCondId = '400000000000000000000099';
    const achMapId = '420000000000000000000099';
    const achMapCondId = '420000000000000000000098';

    writeFileSync(
      join(resolved.databaseDir, 'hideout', 'scavcase.json'),
      JSON.stringify([{ _id: scavCaseId, ProductionTime: 7200, Requirements: [] }]),
      'utf8'
    );

    writeFileSync(
      join(resolved.databaseDir, 'templates', 'mainQuestNotes.json'),
      JSON.stringify({
        notes: [
          {
            id: noteId,
            chapterId: noteChapterId,
            conditionIds: [noteCondId],
            title: 'Field Intel Note',
          },
        ],
      }),
      'utf8'
    );

    writeFileSync(
      join(resolved.databaseDir, 'templates', 'achievements.json'),
      JSON.stringify({
        [achMapId]: {
          id: achMapId,
          rarity: 'Legendary',
          conditions: {
            AvailableForFinish: [{ id: achMapCondId }],
          },
        },
      }),
      'utf8'
    );

    // 1. hideout/scavcase.json -> hideoutRecipe
    const scavRes = extractRawEntityFromSptData(resolved, scavCaseId, 'hideoutRecipe');
    expect(scavRes.found).toBe(true);
    expect(scavRes.sourceRelPath).toBe('database/hideout/scavcase.json');
    expect(parseRawJsonRecord(scavRes.rawJson)['ProductionTime']).toBe(7200);

    // 2. templates/mainQuestNotes.json -> questCondition & storyChapter
    const noteCondRes = extractRawEntityFromSptData(resolved, noteCondId, 'questCondition');
    expect(noteCondRes.found).toBe(true);
    expect(noteCondRes.sourceRelPath).toBe('database/templates/mainQuestNotes.json');
    expect(parseRawJsonRecord(noteCondRes.rawJson)['title']).toBe('Field Intel Note');

    const noteChapterRes = extractRawEntityFromSptData(resolved, noteChapterId, 'storyChapter');
    expect(noteChapterRes.found).toBe(true);
    expect(noteChapterRes.sourceRelPath).toBe('database/templates/mainQuestNotes.json');
    expect(parseRawJsonRecord(noteChapterRes.rawJson)['chapterId']).toBe(noteChapterId);

    const noteByIdChapterRes = extractRawEntityFromSptData(resolved, noteId, 'storyChapter');
    expect(noteByIdChapterRes.found).toBe(true);
    expect(noteByIdChapterRes.sourceRelPath).toBe('database/templates/mainQuestNotes.json');

    // 3. Object-map templates/achievements.json -> achievement (and its condition)
    const achRes = extractRawEntityFromSptData(resolved, achMapId, 'achievement');
    expect(achRes.found).toBe(true);
    expect(achRes.sourceRelPath).toBe('database/templates/achievements.json');
    expect(parseRawJsonRecord(achRes.rawJson)['rarity']).toBe('Legendary');

    const achCondRes = extractRawEntityFromSptData(resolved, achMapCondId, 'questCondition');
    expect(achCondRes.found).toBe(true);
    expect(achCondRes.sourceRelPath).toBe('database/templates/achievements.json');
  });
});

describe('cache.ts & SnapshotObjectCache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('roundtrips writeCachedIndex/readCachedIndex and rejects corrupt gzip, corrupt JSON, formatVersion mismatch, and maxInflatedBytes', () => {
    const dir = makeTempDir('spt-cache-unit-');
    const cacheDir = join(dir, 'cache');
    const source = detectDataSource(FIXTURE_SPT50);
    const resolved = resolveSptDataPaths(source.rootPath);
    expect(resolved).not.toBeNull();
    if (!resolved) {
      return;
    }

    const fp = computeLiveSptFingerprint(resolved, 'en');
    const payload = loadFromSptData(source, resolved, 'en');
    writeCachedIndex(cacheDir, resolved.databaseDir, 'en', fp, payload);

    // 1. Clean roundtrip
    const hit = readCachedIndex(cacheDir, resolved.databaseDir, 'en', fp);
    expect(hit).not.toBeNull();
    expect(hit?.summary.entityCount).toBe(payload.summary.entityCount);
    expect(hit?.catalogIds).toEqual(payload.catalogIds);

    // 2. maxInflatedBytes exceeded -> null
    const tooSmallCap = readCachedIndex(cacheDir, resolved.databaseDir, 'en', fp, 32);
    expect(tooSmallCap).toBeNull();

    // 3. formatVersion mismatch -> null
    const wrongVersionFp = { ...fp, formatVersion: CACHE_FORMAT_VERSION + 1 };
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', wrongVersionFp)).toBeNull();

    // Locate the single written cache file
    const cacheFiles = readdirSync(cacheDir).filter((f) => f.endsWith('.json.gz'));
    expect(cacheFiles).toHaveLength(1);
    const cacheFilePath = join(cacheDir, cacheFiles[0]!);

    // 4. Corrupt JSON inside valid gzip -> null
    writeFileSync(cacheFilePath, gzipSync(Buffer.from('{ invalid json', 'utf8')));
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', fp)).toBeNull();

    // 5. Corrupt gzip bytes -> null
    writeFileSync(cacheFilePath, Buffer.from([0x1f, 0x8b, 0xff, 0x00, 0xde, 0xad, 0xbe, 0xef]));
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', fp)).toBeNull();
  });

  it('invalidates cache on file size change with unchanged mtimeMs and on added/removed configs/*.json', () => {
    const dir = makeTempDir('spt-cache-invalidation-');
    const dataCopy = join(dir, 'spt50');
    const cacheDir = join(dir, 'cache');
    cpSync(FIXTURE_SPT50, dataCopy, { recursive: true });

    const source = detectDataSource(dataCopy);
    const resolved = resolveSptDataPaths(source.rootPath);
    expect(resolved).not.toBeNull();
    if (!resolved) {
      return;
    }

    // Pin items.json to an exact whole-second timestamp so utimesSync round-trips
    // identically across ext4/APFS/NTFS without sub-millisecond float truncation.
    const itemsPath = join(resolved.databaseDir, 'templates', 'items.json');
    const fixedEpochSec = 1_700_000_000;
    utimesSync(itemsPath, fixedEpochSec, fixedEpochSec);

    const fpInitial = computeLiveSptFingerprint(resolved, 'en');
    const payload = loadFromSptData(source, resolved, 'en');
    writeCachedIndex(cacheDir, resolved.databaseDir, 'en', fpInitial, payload);
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', fpInitial)).not.toBeNull();

    // 1. File size change with exact same mtimeMs -> null
    const beforeStat = statSync(itemsPath);
    writeFileSync(itemsPath, `${JSON.stringify({ _pad: 'extra-bytes-to-change-size' })}\n`, 'utf8');
    utimesSync(itemsPath, fixedEpochSec, fixedEpochSec);
    const afterStat = statSync(itemsPath);
    expect(Math.trunc(afterStat.mtimeMs)).toBe(Math.trunc(beforeStat.mtimeMs));
    expect(afterStat.size).not.toBe(beforeStat.size);

    const fpSizeChanged = computeLiveSptFingerprint(resolved, 'en');
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', fpSizeChanged)).toBeNull();

    // 2. Added configs/*.json -> null
    writeCachedIndex(cacheDir, resolved.databaseDir, 'en', fpSizeChanged, payload);
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', fpSizeChanged)).not.toBeNull();

    const extraCfgPath = join(resolved.dataRoot, 'configs', 'extra_test.json');
    writeFileSync(extraCfgPath, JSON.stringify({ enabled: true }), 'utf8');
    const fpConfigAdded = computeLiveSptFingerprint(resolved, 'en');
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', fpConfigAdded)).toBeNull();

    // 3. Removed configs/*.json -> null
    writeCachedIndex(cacheDir, resolved.databaseDir, 'en', fpConfigAdded, payload);
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', fpConfigAdded)).not.toBeNull();

    unlinkSync(extraCfgPath);
    const fpConfigRemoved = computeLiveSptFingerprint(resolved, 'en');
    expect(readCachedIndex(cacheDir, resolved.databaseDir, 'en', fpConfigRemoved)).toBeNull();
  });

  it('loadIndex survives an unwritable cacheDir (existing file path) for both live SPT_Data and snapshots', async () => {
    const dir = makeTempDir('spt-cache-unwritable-');
    const blockingFile = join(dir, 'not-a-directory');
    writeFileSync(blockingFile, 'occupied', 'utf8');

    const livePayload = await loadIndex({
      sourcePath: FIXTURE_SPT50,
      locale: 'en',
      cacheDir: blockingFile,
    });
    expect(livePayload.summary.fromCache).toBe(false);
    expect(livePayload.summary.entityCount).toBeGreaterThan(0);

    const snapPath = join(dir, 'tiny.v2.json.gz');
    writeGzipJson(snapPath, {
      schemaVersion: 2,
      locales: { '100000000000000000000002 Name': 'Tiny Rifle' },
      items: {
        '100000000000000000000002': {
          id: '100000000000000000000002',
          name: 'Tiny_Rifle',
          type: 'Item',
        },
      },
    });
    expect(computeSnapshotFingerprint(snapPath).files).toHaveLength(1);

    const snapPayload = await loadIndex({
      sourcePath: snapPath,
      locale: 'en',
      cacheDir: blockingFile,
    });
    expect(snapPayload.summary.fromCache).toBe(false);
    expect(snapPayload.entities.some((e) => e.id === '100000000000000000000002')).toBe(true);
  });

  it('SnapshotObjectCache caches, invalidates on file modification, and evicts after TTL under fake timers', async () => {
    const dir = makeTempDir('spt-snap-obj-cache-');
    const snapPath = join(dir, 'cached.v2.json.gz');
    const itemId = '100000000000000000000002';

    writeGzipJson(snapPath, {
      schemaVersion: 2,
      locales: {},
      items: {
        [itemId]: { id: itemId, name: 'Version_One', type: 'Item' },
      },
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cache = new SnapshotObjectCache(5_000);
    expect(cache.hasCached()).toBe(false);

    // First extraction parses and populates cache
    const first = await extractRawEntityCached({
      sourcePath: snapPath,
      id: itemId,
      kind: 'item',
      snapshotCache: cache,
    });
    expect(first.found).toBe(true);
    expect(parseRawJsonRecord(first.rawJson)['name']).toBe('Version_One');
    expect(cache.hasCached()).toBe(true);

    // Second call reuses cached parsed object
    const parsedRef1 = await cache.getOrParse(snapPath);
    const second = await extractRawEntityCached({
      sourcePath: snapPath,
      id: itemId,
      kind: 'item',
      snapshotCache: cache,
    });
    const parsedRef2 = await cache.getOrParse(snapPath);
    expect(second.found).toBe(true);
    expect(parseRawJsonRecord(second.rawJson)['name']).toBe('Version_One');
    expect(parsedRef2).toBe(parsedRef1);

    // Modifying snapshot file (different size/content) invalidates and returns updated content
    writeGzipJson(snapPath, {
      schemaVersion: 2,
      locales: {},
      items: {
        [itemId]: {
          id: itemId,
          name: 'Version_Two_Updated_With_Extra_Payload_Bytes',
          type: 'Item',
          extra: '0123456789abcdef',
        },
      },
    });
    const updated = await extractRawEntityCached({
      sourcePath: snapPath,
      id: itemId,
      kind: 'item',
      snapshotCache: cache,
    });
    expect(updated.found).toBe(true);
    expect(parseRawJsonRecord(updated.rawJson)['name']).toBe(
      'Version_Two_Updated_With_Extra_Payload_Bytes'
    );
    expect(cache.hasCached()).toBe(true);

    // Advancing fake timers past TTL evicts cached entry
    vi.advanceTimersByTime(5_001);
    expect(cache.hasCached()).toBe(false);

    // Re-extracting after eviction re-reads snapshot and repopulates cache
    const afterEvict = await extractRawEntityCached({
      sourcePath: snapPath,
      id: itemId,
      kind: 'item',
      snapshotCache: cache,
    });
    expect(afterEvict.found).toBe(true);
    expect(cache.hasCached()).toBe(true);
  });
});

describe('indexer.worker.ts — RPCs, stale load guard, and SnapshotLoadError codes', () => {
  beforeEach(() => {
    resetWorkerCatalogCacheForTest();
  });

  afterEach(() => {
    resetWorkerCatalogCacheForTest();
  });

  it('handles indexExternalMods RPC returning entities, locations Record, filesLoaded, and warnings', async () => {
    const dir = makeTempDir('spt-worker-ext-mods-');
    const wsDir = join(dir, 'workspace');
    const installedModsDir = join(dir, 'user', 'mods');
    const installedMod = join(installedModsDir, 'AlphaPack');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(installedMod, { recursive: true });

    const installedId = 'aaaaaaaaaaaaaaaaaaaaaaaa';
    const extraId = 'bbbbbbbbbbbbbbbbbbbbbbbb';

    const installedSptIdsPath = join(installedMod, '.sptids.json');
    writeFileSync(
      installedSptIdsPath,
      JSON.stringify({
        schemaVersion: 1,
        [installedId]: { name: 'Installed Mod Item', kind: 'item' },
      }),
      'utf8'
    );

    const extraFilePath = join(wsDir, 'custom.sptids.json');
    writeFileSync(
      extraFilePath,
      JSON.stringify({
        schemaVersion: 1,
        [extraId]: { name: 'Extra File Quest', kind: 'quest' },
      }),
      'utf8'
    );

    const res = await handleWorkerRequest({
      type: 'indexExternalMods',
      requestId: 1,
      extraIdFiles: [extraFilePath, join(wsDir, 'does-not-exist.sptids.json')],
      installedModsDir,
      workspaceFolders: [wsDir],
      preferredLocale: 'en',
    });

    expect(res.type).toBe('externalMods');
    if (res.type !== 'externalMods') {
      return;
    }

    const ids = res.entities.map((e) => e.id);
    expect(ids).toContain(installedId);
    expect(ids).toContain(extraId);
    expect(res.locations[installedId]?.filePath).toBe(installedSptIdsPath);
    expect(res.locations[extraId]?.filePath).toBe(extraFilePath);
    expect(res.filesLoaded).toContain(installedSptIdsPath);
    expect(res.filesLoaded).toContain(extraFilePath);
    expect(res.warnings.some((w) => w.includes('does-not-exist.sptids.json'))).toBe(true);
  });

  it('preserves newer loaded catalog against stale out-of-order load requestId', async () => {
    const dir = makeTempDir('spt-worker-stale-load-');
    const newerSnap = join(dir, 'newer.v2.json.gz');
    const olderSnap = join(dir, 'older.v2.json.gz');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });

    const newerItemId = '111111111111111111111111';
    const olderItemId = '222222222222222222222222';

    writeGzipJson(newerSnap, {
      schemaVersion: 2,
      locales: { [`${newerItemId} Name`]: 'Newer Item' },
      items: { [newerItemId]: { id: newerItemId, name: 'Newer_Item', type: 'Item' } },
    });
    writeGzipJson(olderSnap, {
      schemaVersion: 2,
      locales: { [`${olderItemId} Name`]: 'Older Item' },
      items: { [olderItemId]: { id: olderItemId, name: 'Older_Item', type: 'Item' } },
    });

    writeFileSync(
      join(wsDir, 'mod.json'),
      JSON.stringify({ newer: newerItemId, older: olderItemId }),
      'utf8'
    );

    const loadNewer = await handleWorkerRequest({
      type: 'load',
      requestId: 10,
      sourcePath: newerSnap,
      locale: 'en',
    });
    expect(loadNewer.type).toBe('loaded');

    const loadOlder = await handleWorkerRequest({
      type: 'load',
      requestId: 5,
      sourcePath: olderSnap,
      locale: 'fr',
    });
    expect(loadOlder.type).toBe('loaded');

    const scan = await handleWorkerRequest({
      type: 'scanWorkspace',
      requestId: 11,
      workspaceFolders: [wsDir],
    });
    expect(scan.type).toBe('workspaceScan');
    if (scan.type !== 'workspaceScan') {
      return;
    }

    const reportedIds = scan.results.flatMap((r) => r.diagnostics.map((d) => d.id));
    expect(reportedIds).not.toContain(newerItemId);
    expect(reportedIds).toContain(olderItemId);
  });

  it('handles scanWorkspace with explicit catalogIds, externalCustomIds, preferredLocale, includeTests, and NO_INDEX_LOADED', async () => {
    const dir = makeTempDir('spt-worker-scan-');
    const wsDir = join(dir, 'ws');
    const testsDir = join(wsDir, 'tests');
    mkdirSync(testsDir, { recursive: true });

    const catalogId = '111111111111111111111111';
    const externalCustomId = '222222222222222222222222';
    const legacySptId = '333333333333333333333333';
    const unknownProdId = '444444444444444444444444';
    const unknownTestId = '555555555555555555555555';

    // Legacy .sptids file with localized label
    writeFileSync(
      join(wsDir, '.sptids'),
      JSON.stringify({
        de: { [legacySptId]: 'Deutsches Teil' },
        en: { [legacySptId]: 'English Part' },
      }),
      'utf8'
    );
    writeFileSync(
      join(wsDir, 'config.json'),
      JSON.stringify({
        known: catalogId,
        external: externalCustomId,
        legacy: legacySptId,
        missing: unknownProdId,
      }),
      'utf8'
    );
    writeFileSync(
      join(testsDir, 'sample.json'),
      JSON.stringify({ testMissing: unknownTestId }),
      'utf8'
    );

    // 1. After resetWorkerCatalogCacheForTest(), scanning without catalogIds returns NO_INDEX_LOADED
    resetWorkerCatalogCacheForTest();
    const noIdxRes = await handleWorkerRequest({
      type: 'scanWorkspace',
      requestId: 20,
      workspaceFolders: [wsDir],
    });
    expect(noIdxRes.type).toBe('error');
    if (noIdxRes.type === 'error') {
      expect(noIdxRes.code).toBe('NO_INDEX_LOADED');
    }

    // 2. Explicit catalogIds + externalCustomIds + preferredLocale (default includeTests: false)
    const prodOnly = await handleWorkerRequest({
      type: 'scanWorkspace',
      requestId: 21,
      workspaceFolders: [wsDir],
      catalogIds: [catalogId],
      externalCustomIds: [externalCustomId],
      preferredLocale: 'de',
    });
    expect(prodOnly.type).toBe('workspaceScan');
    if (prodOnly.type !== 'workspaceScan') {
      return;
    }
    const prodDiags = prodOnly.results.flatMap((r) => r.diagnostics);
    expect(prodDiags.map((d) => d.id)).toEqual([unknownProdId]);
    expect(prodDiags[0]?.code).toBe(UNKNOWN_ID_DIAGNOSTIC_CODE);

    // 3. includeTests: true includes tests/sample.json diagnostic
    const withTests = await handleWorkerRequest({
      type: 'scanWorkspace',
      requestId: 22,
      workspaceFolders: [wsDir],
      catalogIds: [catalogId],
      externalCustomIds: [externalCustomId],
      preferredLocale: 'de',
      includeTests: true,
    });
    expect(withTests.type).toBe('workspaceScan');
    if (withTests.type !== 'workspaceScan') {
      return;
    }
    const allDiagIds = withTests.results.flatMap((r) => r.diagnostics.map((d) => d.id));
    expect(allDiagIds).toContain(unknownProdId);
    expect(allDiagIds).toContain(unknownTestId);
    expect(allDiagIds).not.toContain(catalogId);
    expect(allDiagIds).not.toContain(externalCustomId);
    expect(allDiagIds).not.toContain(legacySptId);

    // 4. Verify preferredLocale selects localized entity names across worker RPC
    const deExt = await handleWorkerRequest({
      type: 'indexExternalMods',
      requestId: 23,
      extraIdFiles: [join(wsDir, '.sptids')],
      workspaceFolders: [wsDir],
      preferredLocale: 'de',
    });
    expect(deExt.type).toBe('externalMods');
    if (deExt.type === 'externalMods') {
      expect(deExt.entities.find((e) => e.id === legacySptId)?.name).toBe('Deutsches Teil');
    }

    const enExt = await handleWorkerRequest({
      type: 'indexExternalMods',
      requestId: 24,
      extraIdFiles: [join(wsDir, '.sptids')],
      workspaceFolders: [wsDir],
      preferredLocale: 'en',
    });
    expect(enExt.type).toBe('externalMods');
    if (enExt.type === 'externalMods') {
      expect(enExt.entities.find((e) => e.id === legacySptId)?.name).toBe('English Part');
    }
  });

  it('honors load bypassCache: true and surfaces SnapshotLoadError.code on both load and extractRawEntity', async () => {
    const dir = makeTempDir('spt-worker-bypass-corrupt-');
    const cacheDir = join(dir, 'cache');

    // 1. Cold -> cached -> bypassCache: true
    const cold = await handleWorkerRequest({
      type: 'load',
      requestId: 30,
      sourcePath: FIXTURE_SPT50,
      locale: 'en',
      cacheDir,
    });
    expect(cold.type).toBe('loaded');
    if (cold.type === 'loaded') {
      expect(cold.payload.summary.fromCache).toBe(false);
    }

    const cached = await handleWorkerRequest({
      type: 'load',
      requestId: 31,
      sourcePath: FIXTURE_SPT50,
      locale: 'en',
      cacheDir,
    });
    expect(cached.type).toBe('loaded');
    if (cached.type === 'loaded') {
      expect(cached.payload.summary.fromCache).toBe(true);
    }

    const bypassed = await handleWorkerRequest({
      type: 'load',
      requestId: 32,
      sourcePath: FIXTURE_SPT50,
      locale: 'en',
      cacheDir,
      bypassCache: true,
    });
    expect(bypassed.type).toBe('loaded');
    if (bypassed.type === 'loaded') {
      expect(bypassed.payload.summary.fromCache).toBe(false);
    }

    // 2. Corrupt gzipped JSON snapshot -> SNAPSHOT_INVALID_JSON on both load & extractRawEntity
    const corruptJsonSnap = join(dir, 'corrupt-json.json.gz');
    writeFileSync(corruptJsonSnap, gzipSync(Buffer.from('{ invalid snapshot json', 'utf8')));

    const loadCorrupt = await handleWorkerRequest({
      type: 'load',
      requestId: 33,
      sourcePath: corruptJsonSnap,
      locale: 'en',
    });
    expect(loadCorrupt.type).toBe('error');
    if (loadCorrupt.type === 'error') {
      expect(loadCorrupt.code).toBe('SNAPSHOT_INVALID_JSON');
    }

    const extractCorrupt = await handleWorkerRequest({
      type: 'extractRawEntity',
      requestId: 34,
      sourcePath: corruptJsonSnap,
      id: '100000000000000000000002',
      kind: 'item',
    });
    expect(extractCorrupt.type).toBe('error');
    if (extractCorrupt.type === 'error') {
      expect(extractCorrupt.code).toBe('SNAPSHOT_INVALID_JSON');
    }

    // 3. v1 snapshot -> SNAPSHOT_V1_UNSUPPORTED on both load & extractRawEntity
    const v1Snap = join(dir, 'v1.json.gz');
    writeGzipJson(v1Snap, { schemaVersion: 1, locales: {}, items: {} });

    const loadV1 = await handleWorkerRequest({
      type: 'load',
      requestId: 35,
      sourcePath: v1Snap,
      locale: 'en',
    });
    expect(loadV1.type).toBe('error');
    if (loadV1.type === 'error') {
      expect(loadV1.code).toBe('SNAPSHOT_V1_UNSUPPORTED');
    }

    const extractV1 = await handleWorkerRequest({
      type: 'extractRawEntity',
      requestId: 36,
      sourcePath: v1Snap,
      id: '100000000000000000000002',
      kind: 'item',
    });
    expect(extractV1.type).toBe('error');
    if (extractV1.type === 'error') {
      expect(extractV1.code).toBe('SNAPSHOT_V1_UNSUPPORTED');
    }
  });
});
