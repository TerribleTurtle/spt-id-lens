import { gzipSync } from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTempDirTracker } from './helpers.js';
import { CACHE_FORMAT_VERSION } from '../src/core/cache.js';
import { CompactIndex, formatHoverMarkdown, formatInlineLabel } from '../src/core/compactIndex.js';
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
  formatDurationSeconds,
} from '../src/core/hoverStats.js';
import { detectDataSource, resolveSptDataPaths } from '../src/core/paths.js';
import { loadIndex } from '../src/core/indexFacade.js';
import { loadFromSnapshot } from '../src/core/snapshotLoader.js';
import { loadFromSptData } from '../src/core/sptLoader.js';

const makeTempDir = createTempDirTracker();

describe('Phase 2: Rich offline hover stats & live/snapshot parity', () => {
  it('bumps CACHE_FORMAT_VERSION to 4 for ragfair.json Flea blacklist metadata', () => {
    expect(CACHE_FORMAT_VERSION).toBe(4);
  });

  it('formats durations cleanly across seconds, minutes, and hours', () => {
    expect(formatDurationSeconds(45)).toBe('45s');
    expect(formatDurationSeconds(90)).toBe('1m 30s');
    expect(formatDurationSeconds(3600)).toBe('1h');
    expect(formatDurationSeconds(5400)).toBe('1h 30m');
    expect(formatDurationSeconds(7265)).toBe('2h 1m');
  });

  it('distinguishes ammo bullet, buckshot, and slugs using ProjectileCount (never buckshotBullets)', () => {
    const ammoNode = '5485a8684bdc2da71d8b4567';
    const parentById = new Map<string, string>([
      ['aa0000000000000000000001', ammoNode],
      ['aa0000000000000000000002', ammoNode],
      ['aa0000000000000000000003', ammoNode],
    ]);
    const propsById = new Map<string, Record<string, unknown>>();
    const nameById = new Map<string, string>();

    // Standard rifle bullet
    const bulletMeta = buildItemHoverMeta({
      id: 'aa0000000000000000000001',
      props: {
        Caliber: 'Caliber556x45NATO',
        Damage: 42,
        PenetrationPower: 53,
        ArmorDamage: 58,
        ProjectileCount: 1,
        buckshotBullets: 0,
        InitialSpeed: 961,
        Tracer: true,
        TracerColor: 'red',
        HeavyBleedingDelta: 0.15,
        Weight: 0.012,
      },
      parentById,
      propsById,
      nameById,
    });
    expect(bulletMeta['Caliber']).toBe('556x45NATO');
    expect(bulletMeta['Ballistics']).toBe('Dmg 42 · Pen 53 · Armor 58%');
    expect(bulletMeta['Velocity']).toBe('961 m/s');
    expect(String(bulletMeta['Effects'])).toContain('Tracer');
    expect(String(bulletMeta['Effects'])).toContain('Heavy Bleed +15%');
    expect(Object.keys(bulletMeta).length).toBeLessThanOrEqual(6);

    // Buckshot (9 pellets)
    const buckMeta = buildItemHoverMeta({
      id: 'aa0000000000000000000002',
      props: {
        Caliber: 'Caliber12g',
        Damage: 35,
        PenetrationPower: 3,
        ArmorDamage: 26,
        ProjectileCount: 9,
        buckshotBullets: 9,
        InitialSpeed: 430,
      },
      parentById,
      propsById,
      nameById,
    });
    expect(buckMeta['Ballistics']).toBe('Dmg 35×9 (315) · Pen 3 · Armor 26%');

    // Slug with misleading buckshotBullets: 8 but ProjectileCount: 1 (real SPT 5.0 Poleva-3 behavior!)
    const slugMeta = buildItemHoverMeta({
      id: 'aa0000000000000000000003',
      props: {
        Caliber: 'Caliber12g',
        Damage: 140,
        PenetrationPower: 17,
        ArmorDamage: 40,
        ProjectileCount: 1,
        buckshotBullets: 8,
        InitialSpeed: 410,
      },
      parentById,
      propsById,
      nameById,
    });
    expect(slugMeta['Ballistics']).toBe('Dmg 140 · Pen 17 · Armor 40%');
  });

  it('aggregates hard plates and locked soft armor separately on armorClass "0" carriers while skipping Plate: ""', () => {
    const vestNode = '5448e5284bdc2dcb718b4567';
    const plateCarrierNode = '6ae864769f8be12373086334'; // SPT 5.0 intermediate node
    const armorPlateNode = '644120aa86ffbe10ee032b6f';
    const platesSubNode = '6ae86bbbcaa9da06590fca6d'; // SPT 5.0 intermediate node

    const carrierId = 'bb0000000000000000000001';
    const hardPlateId = 'bb0000000000000000000002';
    const softInsertId = 'bb0000000000000000000003';

    const parentById = new Map<string, string>([
      [plateCarrierNode, vestNode],
      [carrierId, plateCarrierNode],
      [platesSubNode, armorPlateNode],
      [hardPlateId, platesSubNode],
      [softInsertId, armorPlateNode],
    ]);

    const hardPlateProps = {
      armorClass: '6',
      MaxDurability: 60,
      ArmorMaterial: 'Ceramic',
      speedPenaltyPercent: -2,
      weaponErgonomicPenalty: -1.5,
    };
    const softInsertProps = {
      armorClass: '3',
      MaxDurability: 50,
      ArmorMaterial: 'Aramid',
    };
    const carrierProps = {
      armorClass: '0',
      MaxDurability: 0,
      Weight: 8.5,
      Slots: [
        {
          _name: 'Front_plate',
          _props: { filters: [{ Plate: hardPlateId, locked: false }] },
        },
        {
          _name: 'Back_plate',
          _props: { filters: [{ Plate: '', locked: false }] },
        },
        {
          _name: 'Soft_armor_front',
          _props: { filters: [{ Plate: softInsertId, locked: true }] },
        },
      ],
      Grids: [
        { _props: { cellsH: 2, cellsV: 2 } },
        { _props: { cellsH: 1, cellsV: 2 } },
      ],
    };

    const propsById = new Map<string, Record<string, unknown>>([
      [carrierId, carrierProps],
      [hardPlateId, hardPlateProps],
      [softInsertId, softInsertProps],
    ]);

    const carrierMeta = buildItemHoverMeta({
      id: carrierId,
      props: carrierProps,
      parentById,
      propsById,
      nameById: new Map(),
    });
    expect(carrierMeta['Armor']).toBe('Plates Class 6 · Soft Class 3 · Dur 110');
    expect(carrierMeta['Capacity']).toBe('6 slots (2 grids)');
    expect(carrierMeta['Weight']).toBe('8.5 kg');

    const plateMeta = buildItemHoverMeta({
      id: hardPlateId,
      props: hardPlateProps,
      parentById,
      propsById,
      nameById: new Map(),
    });
    expect(plateMeta['Armor']).toBe('Class 6 · Dur 60 · Ceramic');
    expect(plateMeta['Penalties']).toBe('Speed -2% · Ergo -1.5');
  });

  it('extracts weapon, med, food, key, magazine, and weapon mod stats cleanly', () => {
    const weaponNode = '5422acb9af1c889c16000029';
    const arNode = '5447b5f14bdc2d61278b4567';
    const medsNode = '543be5664bdc2dd4348b4569';
    const foodNode = '543be6674bdc2df1348b4569';
    const keyNode = '543be5e94bdc2df1348b4568';
    const magNode = '5448bc234bdc2d3c308b4569';
    const modNode = '5448fe124bdc2da5018b4567';

    const parentById = new Map<string, string>([
      [arNode, weaponNode],
      ['cc0000000000000000000001', arNode],
      ['cc0000000000000000000002', medsNode],
      ['cc0000000000000000000003', foodNode],
      ['cc0000000000000000000004', keyNode],
      ['cc0000000000000000000005', magNode],
      ['cc0000000000000000000006', modNode],
    ]);
    const nameById = new Map<string, string>([
      ['aa0000000000000000000001', '5.56x45mm M995'],
    ]);

    const weapMeta = buildItemHoverMeta({
      id: 'cc0000000000000000000001',
      props: {
        ammoCaliber: 'Caliber556x45NATO',
        bFirerate: 800,
        weapFireType: ['single', 'fullauto'],
        Ergonomics: 43,
        RecoilForceUp: 71,
        RecoilForceBack: 206,
        defAmmo: 'aa0000000000000000000001',
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(weapMeta['Caliber']).toBe('556x45NATO');
    expect(weapMeta['Fire']).toBe('800 RPM (single, fullauto)');
    expect(weapMeta['Handling']).toBe('Ergo 43 · Recoil 71 / 206');
    expect(weapMeta['Default Ammo']).toBe('5.56x45mm M995');

    const medMeta = buildItemHoverMeta({
      id: 'cc0000000000000000000002',
      props: {
        MaxHpResource: 400,
        medUseTime: 3,
        effects_damage: { LightBleeding: {}, HeavyBleeding: {} },
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(medMeta['Med']).toBe('400 HP · 3s use');
    expect(medMeta['Treats']).toBe('Heavy Bleed, Light Bleed');

    const foodMeta = buildItemHoverMeta({
      id: 'cc0000000000000000000003',
      props: {
        MaxResource: 60,
        foodUseTime: 3,
        effects_health: { Energy: { value: 15 }, Hydration: { value: 60 } },
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(foodMeta['Consumable']).toBe('60 units · 3s use');
    expect(foodMeta['Effects']).toBe('Energy +15 · Hydration +60');

    const keyMeta = buildItemHoverMeta({
      id: 'cc0000000000000000000004',
      props: { MaximumNumberOfUsage: 40 },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(keyMeta['Uses']).toBe('40');

    const magMeta = buildItemHoverMeta({
      id: 'cc0000000000000000000005',
      props: { Cartridges: [{ _max_count: 42 }], Ergonomics: -3 },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(magMeta['Mag']).toBe('42 rds · Ergo -3');

    const modMeta = buildItemHoverMeta({
      id: 'cc0000000000000000000006',
      props: { Ergonomics: 6, Recoil: -4, Accuracy: 5 },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(modMeta['Mod Stats']).toBe('Ergo +6 · Recoil -4% · Acc +5%');
  });

  it('normalizes live PascalCase vs v2 snapshot camelCase quests and hideout areas/recipes identically', () => {
    const locName = (id: string) => (id === '300000000000000000000001' ? 'Customs' : undefined);
    const questName = (id: string) => (id === '400000000000000000000000' ? 'Debut' : undefined);

    const liveQuestMeta = buildQuestHoverMeta({
      rawQuest: {
        location: '300000000000000000000001',
        conditions: {
          AvailableForStart: [
            { conditionType: 'Level', value: 15 },
            { conditionType: 'Quest', target: '400000000000000000000000' },
          ],
          AvailableForFinish: [{ id: '1' }, { id: '2' }],
        },
        rewards: {
          Success: [
            { type: 'Experience', value: 3000 },
            { type: 'TraderStanding', value: 0.02 },
            { type: 'Item', value: 1 },
          ],
        },
      },
      resolveLocationName: locName,
      resolveQuestName: questName,
    });

    const snapQuestMeta = buildQuestHoverMeta({
      rawQuest: {
        location: '300000000000000000000001',
        conditions: {
          availableForStart: [
            { conditionType: 'Level', value: 15 },
            { conditionType: 'Quest', targets: ['400000000000000000000000'] },
          ],
          availableForFinish: [{ id: '1' }, { id: '2' }],
        },
        rewards: {
          success: [
            { type: 'Experience', value: 3000 },
            { type: 'TraderStanding', value: 0.02 },
            { type: 'Item', value: 1 },
          ],
        },
      },
      resolveLocationName: locName,
      resolveQuestName: questName,
    });

    expect(liveQuestMeta).toEqual(snapQuestMeta);
    expect(liveQuestMeta).toEqual({
      Map: 'Customs',
      Requirements: 'Lv 15 · Prereq: Debut',
      Objectives: 2,
      Rewards: '3,000 XP · +0.02 rep · 1 item',
    });

    // IEEE-754 rep cancellation (+0.1 + 0.2 - 0.3) must omit "+0 rep" and coerce string Level
    const cancelQuestMeta = buildQuestHoverMeta({
      rawQuest: {
        conditions: {
          AvailableForStart: [{ conditionType: 'Level', value: '20' }],
        },
        rewards: {
          Success: [
            { type: 'Experience', value: '500' },
            { type: 'TraderStanding', value: 0.1 },
            { type: 'TraderStanding', value: 0.2 },
            { type: 'TraderStanding', value: -0.3 },
          ],
        },
      },
      resolveLocationName: locName,
      resolveQuestName: questName,
    });
    expect(cancelQuestMeta['Map']).toBe('Any');
    expect(cancelQuestMeta['Requirements']).toBe('Lv 20');
    expect(cancelQuestMeta['Rewards']).toBe('500 XP');

    // Cap enforcement: > 6 candidate stats on one item truncates cleanly to <= 6
    const cappedMeta = buildItemHoverMeta({
      id: 'dd0000000000000000000001',
      props: {
        Caliber: 'Caliber556x45NATO',
        Damage: 42,
        PenetrationPower: 53,
        ArmorDamage: 58,
        InitialSpeed: 961,
        Tracer: true,
        armorClass: '5',
        MaxDurability: 50,
        DeafStrength: 'High',
        speedPenaltyPercent: -5,
        Grids: [{ _props: { cellsH: 2, cellsV: 2 } }],
        Weight: 1.5,
      },
      parentById: new Map([['dd0000000000000000000001', '5485a8684bdc2da71d8b4567']]),
      propsById: new Map(),
      nameById: new Map(),
    });
    expect(Object.keys(cappedMeta).length).toBe(6);

    // Hideout area excludes unbuilt stage "0"
    const areaMeta = buildHideoutAreaHoverMeta({
      needsFuel: true,
      stages: { '0': {}, '1': {}, '2': {}, '3': {} },
    });
    expect(areaMeta).toEqual({
      Stages: 'Max Lv 3',
      Fuel: 'Required',
    });

    // Hideout recipe
    const recipeMeta = buildHideoutRecipeHoverMeta({
      productionTime: 5400,
      requirements: [
        { type: 'Area', areaType: 10, requiredLevel: 2 },
        { type: 'Item', templateId: '100000000000000000000002', count: 2 },
        { type: 'Tool', templateId: '100000000000000000000003' },
      ],
    });
    expect(recipeMeta).toEqual({
      'Craft Time': '1h 30m',
      Requires: 'Lv 2 · 1 item, 1 tool',
    });
  });

  it('captures handbookCategoryId and produces identical item/quest/hideout meta across live SPT_Data and v2 snapshot loaders', async () => {
    const dir = makeTempDir('spt-id-lens-hover-parity-');
    const db = join(dir, 'SPT_Data', 'database');
    mkdirSync(join(db, 'templates'), { recursive: true });
    mkdirSync(join(db, 'locales', 'global'), { recursive: true });
    mkdirSync(join(db, 'hideout'), { recursive: true });
    mkdirSync(join(db, 'locations', 'bigmap'), { recursive: true });
    mkdirSync(join(db, 'traders', '500000000000000000000001'), { recursive: true });

    const ammoNode = '5485a8684bdc2da71d8b4567';
    const ammoId = '600000000000000000000001';
    const stimNode = '5448f3a64bdc2d60728b456a';
    const medsNode = '543be5664bdc2dd4348b4569';
    const stimId = '600000000000000000000002';
    const hbCatId = '200000000000000000000001';
    const locId = '300000000000000000000001';
    const keyId = '600000000000000000000003';
    const questId = '400000000000000000000001';
    const traderId = '500000000000000000000001';
    const suitOfferId = '510000000000000000000001';
    const suiteId = '520000000000000000000001';
    const custBodyId = '520000000000000000000002';
    const areaId = '700000000000000000000001';
    const recId = '710000000000000000000001';
    const scavId = '720000000000000000000001';
    const presetId = '800000000000000000000001';

    const ammoProps = {
      Width: 1,
      Height: 1,
      Weight: 0.01,
      StackMaxSize: 60,
      CanSellOnRagfair: false,
      Caliber: 'Caliber556x45NATO',
      Damage: 42,
      PenetrationPower: 53,
      ArmorDamage: 58,
      ProjectileCount: 1,
      buckshotBullets: 8,
      InitialSpeed: 961,
    };
    const stimProps = {
      Width: 1,
      Height: 1,
      Weight: 0.05,
      CanSellOnRagfair: false,
      MaxHpResource: 0,
      medUseTime: 2,
      StimulatorBuffs: 'BuffsPropital',
    };
    const keyProps = {
      Width: 1,
      Height: 1,
      CanSellOnRagfair: true,
    };
    const stimGlobalsConfig = {
      Health: {
        Effects: {
          Stimulator: {
            Buffs: {
              BuffsPropital: [
                { BuffType: 'HealthRate', Value: 1, Duration: 300, SkillName: '' },
              ],
            },
          },
        },
      },
    };

    writeFileSync(
      join(db, 'templates', 'items.json'),
      JSON.stringify({
        [ammoNode]: { _id: ammoNode, _name: 'Ammo', _type: 'Node', _props: { CanSellOnRagfair: false } },
        [medsNode]: { _id: medsNode, _name: 'Meds', _type: 'Node', _props: {} },
        [stimNode]: { _id: stimNode, _name: 'Stimulator', _parent: medsNode, _type: 'Node', _props: {} },
        [ammoId]: {
          _id: ammoId,
          _name: 'ammo_m995',
          _parent: ammoNode,
          _type: 'Item',
          _props: ammoProps,
        },
        [stimId]: {
          _id: stimId,
          _name: 'stim_propital',
          _parent: stimNode,
          _type: 'Item',
          _props: stimProps,
        },
        [keyId]: {
          _id: keyId,
          _name: 'key_labs',
          _parent: ammoNode,
          _type: 'Item',
          _props: keyProps,
        },
      })
    );
    writeFileSync(
      join(db, 'templates', 'customization.json'),
      JSON.stringify({
        [suiteId]: {
          _id: suiteId,
          _name: 'bear_suite_1',
          _type: 'Item',
          _props: { Side: ['Bear'] },
        },
        [custBodyId]: {
          _id: custBodyId,
          _name: 'top_bear_1',
          _type: 'Item',
          _props: { BodyPart: 'Body', Side: ['Usec', 'Bear'] },
        },
      })
    );
    writeFileSync(
      join(db, 'globals.json'),
      JSON.stringify({
        config: stimGlobalsConfig,
        ItemPresets: {
          [presetId]: {
            _id: presetId,
            _name: 'M995 Test Preset',
            _encyclopedia: ammoId,
            _items: [{ _id: '1', _tpl: ammoId }, { _id: '2', _tpl: keyId }],
          },
        },
      })
    );
    writeFileSync(
      join(db, 'templates', 'handbook.json'),
      JSON.stringify({
        Categories: [{ Id: hbCatId, ParentId: null }],
        Items: [{ Id: ammoId, ParentId: hbCatId, Price: 1200 }],
      })
    );
    writeFileSync(join(db, 'templates', 'prices.json'), JSON.stringify({ [ammoId]: 2400 }));
    writeFileSync(
      join(db, 'locales', 'global', 'en.json'),
      JSON.stringify({
        [`${ammoNode} Name`]: 'Ammo',
        [`${ammoId} Name`]: '5.56x45mm M995',
        [`${ammoId} ShortName`]: 'M995',
        [`${stimId} Name`]: 'Propital',
        [`${keyId} Name`]: 'Labs Keycard',
        [hbCatId]: 'Rounds',
        [`${locId} Name`]: 'Customs',
        [`${questId} name`]: 'First Shot',
        [`${suiteId} Name`]: 'BEAR Voin',
        [`${custBodyId} Name`]: 'Field Jacket',
        hideout_area_10_name: 'Workbench',
      })
    );
    writeFileSync(
      join(db, 'traders', traderId, 'base.json'),
      JSON.stringify({
        _id: traderId,
        nickname: 'Prapor',
        currency: 'RUB',
        availableInRaid: false,
        loyaltyLevels: [{ minLevel: 1 }, { minLevel: 15 }, { minLevel: 26 }, { minLevel: 36 }],
        insurance: { availability: true, min_return_hour: 12, max_return_hour: 20, max_storage_time: 168 },
        repair: { availability: true, quality: 1.2 },
      })
    );
    writeFileSync(
      join(db, 'traders', traderId, 'suits.json'),
      JSON.stringify([
        {
          _id: suitOfferId,
          suiteId,
          requirements: {
            profileLevel: 25,
            loyaltyLevel: 2,
            standing: 0,
            questRequirements: [],
            achievementRequirements: [],
            itemRequirements: [{ _tpl: keyId, count: 2 }],
          },
        },
      ])
    );
    writeFileSync(
      join(db, 'locations', 'bigmap', 'base.json'),
      JSON.stringify({
        _Id: locId,
        Name: 'Customs',
        EscapeTimeLimit: 35,
        BotMax: 30,
        RequiredPlayerLevelMin: 0,
        RequiredPlayerLevelMax: 20,
        AccessKeys: [keyId],
        BossLocationSpawn: [{ BossName: 'pmcBEAR' }, { BossName: 'bossBully' }],
        exits: [{ Name: 'ZB-1011' }, { Name: 'Crossroads' }],
        secretExits: [{ Name: 'Smuggler' }],
      })
    );
    writeFileSync(
      join(db, 'templates', 'quests.json'),
      JSON.stringify({
        [questId]: {
          _id: questId,
          name: `${questId} name`,
          traderId,
          type: 'Elimination',
          location: locId,
          isStoryQuest: true,
          conditions: {
            AvailableForStart: [{ conditionType: 'Level', value: 5 }],
            AvailableForFinish: [{ id: '400000000000000000000002', conditionType: 'Kills' }],
            Fail: [{ id: '400000000000000000000003', conditionType: 'Fail' }],
          },
          rewards: {
            Success: [
              { type: 'Experience', value: 1500 },
              { type: 'AssortmentUnlock', value: 1 },
            ],
          },
        },
      })
    );
    writeFileSync(
      join(db, 'hideout', 'areas.json'),
      JSON.stringify([
        { _id: areaId, type: 10, needsFuel: false, stages: { '0': {}, '1': {}, '2': {} } },
      ])
    );
    writeFileSync(
      join(db, 'hideout', 'production.json'),
      JSON.stringify({
        recipes: [
          {
            _id: recId,
            areaType: 10,
            endProduct: ammoId,
            count: 60,
            productionTime: 3600,
            locked: true,
            continuous: false,
            requirements: [{ type: 'Area', areaType: 10, requiredLevel: 1 }],
          },
        ],
        scavRecipes: [
          {
            _id: scavId,
            productionTime: 7200,
            requirements: [{ type: 'Item', templateId: keyId, count: 1 }],
            endProducts: {
              Common: { min: 0, max: 0 },
              Rare: { min: 1, max: 2 },
              Superrare: { min: 1, max: 1 },
            },
          },
        ],
      })
    );

    // Matching v2 snapshot
    const snapPath = join(dir, 'parity.v2.json.gz');
    writeFileSync(
      snapPath,
      gzipSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            locales: {
              [`${ammoNode} Name`]: 'Ammo',
              [`${ammoId} Name`]: '5.56x45mm M995',
              [`${ammoId} ShortName`]: 'M995',
              [`${stimId} Name`]: 'Propital',
              [`${keyId} Name`]: 'Labs Keycard',
              [hbCatId]: 'Rounds',
              [`${locId} Name`]: 'Customs',
              [`${questId} name`]: 'First Shot',
              [`${suiteId} Name`]: 'BEAR Voin',
              [`${custBodyId} Name`]: 'Field Jacket',
              hideout_area_10_name: 'Workbench',
            },
            items: {
              [ammoNode]: { id: ammoNode, name: 'Ammo', type: 'Node', canSellOnRagfair: false, props: { CanSellOnRagfair: false } },
              [medsNode]: { id: medsNode, name: 'Meds', type: 'Node', props: {} },
              [stimNode]: { id: stimNode, name: 'Stimulator', parentId: medsNode, type: 'Node', props: {} },
              [ammoId]: {
                id: ammoId,
                name: 'ammo_m995',
                parentId: ammoNode,
                type: 'Item',
                width: 1,
                height: 1,
                canSellOnRagfair: false,
                props: ammoProps,
              },
              [stimId]: {
                id: stimId,
                name: 'stim_propital',
                parentId: stimNode,
                type: 'Item',
                width: 1,
                height: 1,
                canSellOnRagfair: false,
                props: stimProps,
              },
              [keyId]: {
                id: keyId,
                name: 'key_labs',
                parentId: ammoNode,
                type: 'Item',
                width: 1,
                height: 1,
                canSellOnRagfair: true,
                props: keyProps,
              },
            },
            customization: {
              [suiteId]: { id: suiteId, name: 'bear_suite_1', type: 'Item', props: { Side: ['Bear'] } },
              [custBodyId]: { id: custBodyId, name: 'top_bear_1', type: 'Item', props: { BodyPart: 'Body', Side: ['Usec', 'Bear'] } },
            },
            economy: {
              handbookCategories: { [hbCatId]: { id: hbCatId, parentId: null } },
              handbookItems: { [ammoId]: { id: ammoId, parentId: hbCatId, price: 1200 } },
              fleaPrices: { [ammoId]: 2400 },
            },
            traders: {
              [traderId]: {
                id: traderId,
                base: {
                  nickname: 'Prapor',
                  currency: 'RUB',
                  availableInRaid: false,
                  loyaltyLevels: [{ minLevel: 1 }, { minLevel: 15 }, { minLevel: 26 }, { minLevel: 36 }],
                  insurance: { availability: true, minReturnHour: 12, maxReturnHour: 20, maxStorageTime: 168 },
                  repair: { availability: true, quality: 1.2 },
                },
                suits: [
                  {
                    id: suitOfferId,
                    suiteId,
                    requirements: {
                      profileLevel: 25,
                      loyaltyLevel: 2,
                      standing: 0,
                      questRequirements: [],
                      achievementRequirements: [],
                      itemRequirements: [{ tpl: keyId, count: 2 }],
                    },
                  },
                ],
              },
            },
            locations: {
              bigmap: {
                base: {
                  baseId: locId,
                  rawName: 'Customs',
                  escapeTimeLimit: 35,
                  botMax: 30,
                  requiredPlayerLevelMin: 0,
                  requiredPlayerLevelMax: 20,
                  accessKeys: [keyId],
                },
                bossSpawns: [{ bossName: 'pmcBEAR' }, { bossName: 'bossBully' }],
                extracts: {
                  exits: [{ name: 'ZB-1011' }, { name: 'Crossroads' }],
                  secretExits: [{ name: 'Smuggler' }],
                },
              },
            },
            quests: {
              [questId]: {
                id: questId,
                nameLocaleKey: `${questId} name`,
                traderId,
                type: 'Elimination',
                location: locId,
                isStoryQuest: true,
                conditions: {
                  availableForStart: [{ conditionType: 'Level', value: 5 }],
                  availableForFinish: [{ id: '400000000000000000000002', conditionType: 'Kills' }],
                  fail: [{ id: '400000000000000000000003', conditionType: 'Fail' }],
                },
                rewards: {
                  success: [
                    { type: 'Experience', value: 1500 },
                    { type: 'AssortmentUnlock', value: 1 },
                  ],
                },
              },
            },
            hideout: {
              areas: {
                [areaId]: { id: areaId, type: 10, needsFuel: false, stages: { '0': {}, '1': {}, '2': {} } },
              },
              recipes: {
                [recId]: {
                  id: recId,
                  areaType: 10,
                  endProduct: ammoId,
                  count: 60,
                  productionTime: 3600,
                  locked: true,
                  continuous: false,
                  requirements: [{ type: 'Area', areaType: 10, requiredLevel: 1 }],
                },
              },
              scavRecipes: {
                [scavId]: {
                  id: scavId,
                  productionTime: 7200,
                  requirements: [{ type: 'Item', templateId: keyId, count: 1 }],
                  endProducts: {
                    Common: { min: 0, max: 0 },
                    Rare: { min: 1, max: 2 },
                    Superrare: { min: 1, max: 1 },
                  },
                },
              },
            },
            globals: {
              config: stimGlobalsConfig,
              itemPresets: {
                [presetId]: {
                  id: presetId,
                  name: 'M995 Test Preset',
                  encyclopedia: ammoId,
                  rootTpl: ammoId,
                  canonicalItems: [
                    { _tpl: ammoId, children: [{ _tpl: keyId }] },
                  ],
                },
              },
            },
          }),
          'utf8'
        )
      )
    );

    const liveResolved = resolveSptDataPaths(dir)!;
    const liveIdx = new CompactIndex(loadFromSptData(detectDataSource(dir), liveResolved, 'en'));
    const snapIdx = new CompactIndex(await loadFromSnapshot(detectDataSource(snapPath), 'en'));

    // Exact structured parity across all v1.1 enriched kinds + handbookCategoryId
    for (const id of [
      ammoNode,
      ammoId,
      stimId,
      locId,
      traderId,
      suitOfferId,
      suiteId,
      custBodyId,
      questId,
      areaId,
      recId,
      scavId,
      presetId,
    ]) {
      const liveE = liveIdx.get(id)!;
      const snapE = snapIdx.get(id)!;
      expect(liveE, `live missing ${id}`).toBeDefined();
      expect(snapE, `snap missing ${id}`).toBeDefined();
      expect(liveE.meta, `meta drift for ${id}`).toEqual(snapE.meta);
      expect(liveE.handbookCategoryId, `handbookCategoryId drift for ${id}`).toBe(
        snapE.handbookCategoryId
      );
    }

    // Abstract Node must never receive Flea: Blacklisted
    expect(liveIdx.get(ammoNode)?.meta?.['Flea']).toBeUndefined();
    // Flea-blacklisted with & without price + folded Stack size
    expect(liveIdx.get(ammoId)?.meta?.['Flea']).toBe('2,400 ₽ (blacklisted)');
    expect(liveIdx.get(ammoId)?.meta?.['Size']).toBe('1×1 · Stack 60');
    expect(liveIdx.get(stimId)?.meta?.['Flea']).toBe('Blacklisted');
    expect(String(liveIdx.get(stimId)?.meta?.['Buffs'])).toContain('BuffsPropital');
    // Sparse kinds enriched cleanly
    expect(liveIdx.get(locId)?.meta?.['Raid']).toBe('35m · max 30 bots · Lv 0–20');
    expect(liveIdx.get(locId)?.meta?.['Bosses']).toBe('bossBully');
    expect(liveIdx.get(traderId)?.meta?.['Loyalty']).toBe('4 tiers (Lv 1–36) · 1 suit');
    expect(liveIdx.get(traderId)?.meta?.['Services']).toBe('Insurance 12–20h (168h hold) · Repair Q 1.2');
    expect(liveIdx.get(suitOfferId)?.meta?.['Unlock']).toBe('Lv 25 · LL 2');
    expect(liveIdx.get(suiteId)?.meta?.['Details']).toBe('Bear');
    expect(liveIdx.get(suiteId)?.meta?.['Unlock']).toBe('Lv 25 · LL 2');
    expect(liveIdx.get(custBodyId)?.meta?.['Details']).toBe('Body · Bear, Usec');
    expect(liveIdx.get(scavId)?.meta?.['Cost']).toBe('1 × Labs Keycard');
    expect(liveIdx.get(presetId)?.meta?.['Build']).toBe('2 parts · Default');
    expect(liveIdx.get(questId)?.meta?.['Flags']).toBe('Story · Can fail');
    expect(liveIdx.get(recId)?.meta?.['Flags']).toBe('Locked');

    expect(liveIdx.get(ammoId)?.handbookCategoryId).toBe(hbCatId);
    expect(liveIdx.get(recId)?.meta?.['Count']).toBe(60);
    expect(snapIdx.get(recId)?.meta?.['Count']).toBe(60);

    // Hover markdown renders cleanly with escaped stats, suppresses Node "Item" clutter & duplicate quest Trader
    const md = formatHoverMarkdown(liveIdx.get(ammoId)!);
    expect(md).toContain('**Ballistics:**');
    expect(md).toContain('Dmg 42');

    const nodeMd = formatHoverMarkdown({
      id: ammoNode,
      kind: 'node',
      name: 'Assault rifle',
      shortName: 'Item',
      description: 'Item',
      meta: { Size: '1×1' },
    });
    expect(nodeMd).not.toContain('(Item)');
    expect(nodeMd).not.toContain('**Size:**');
    expect(nodeMd).not.toMatch(/\nItem$/);

    const questMd = formatHoverMarkdown(liveIdx.get(questId)!);
    expect(questMd).toContain('**Parent:** Prapor');
    expect(questMd).not.toContain('**Trader:** Prapor');

    // Hover falls back to actions.parentEntity.name when entity.parentName is absent (e.g. Customizations)
    const custMd = formatHoverMarkdown(
      {
        id: '5d1f566d86f7744bcd13459a',
        kind: 'customization',
        name: 'BEAR Black Lynx',
        parentId: '5cc0868e14c02e000c6bea68',
      },
      {
        actions: {
          parentEntity: {
            id: '5cc0868e14c02e000c6bea68',
            kind: 'customizationNode',
            name: 'Body',
          },
        },
      }
    );
    expect(custMd).toContain('**Parent:** Body (`5cc0868e14c02e000c6bea68`)');

    // Workspace self-ID hover renders Workspace Self-ID badge, source file:line badge, and Go to Declaration
    const selfMd = formatHoverMarkdown(
      {
        id: 'bbbb00000000000000000001',
        kind: 'custom',
        name: 'Workspace Self-ID',
      },
      {
        actions: {
          openRawJsonCommand: 'sptIdLens.openRawJson',
          copyIdCommand: 'sptIdLens._copyId',
          customSourceLabel: 'src/provider.cs:1',
          canJumpToCustomDeclaration: true,
          isSelfId: true,
        },
      }
    );
    expect(selfMd).toContain('`Workspace Self-ID` · `bbbb00000000000000000001` · `src/provider.cs:1`');
    expect(selfMd).not.toContain('Custom (.sptids)');
    expect(selfMd).toContain('[Go to Declaration](command:sptIdLens.openRawJson?');
    expect(selfMd).toContain('[Copy ID](command:sptIdLens._copyId?');
    expect(selfMd).not.toContain('Inspect Raw JSON');

    // String-encoded productionTime parses cleanly for live/snapshot parity
    const strRecipeMeta = buildHideoutRecipeHoverMeta({ productionTime: '3600' });
    expect(strRecipeMeta['Craft Time']).toBe('1h');
  });

  it('extracts v1.1 item stats (stims, grenades, optics, armor zones, filtered containers, sparse flags) within <= 9 lines', () => {
    const medsNode = '543be5664bdc2dd4348b4569';
    const stimNode = '5448f3a64bdc2d60728b456a';
    const foodNode = '543be6674bdc2df1348b4569';
    const grenadeNode = '543be6564bdc2df4348b4568';
    const modNode = '5448fe124bdc2da5018b4567';
    const sightNode = '5448fe7a4bdc2d6f028b456b';
    const opticNode = '55818ae44bdc2dde698b456c';
    const ironNode = '55818ac54bdc2d5b648b456e';
    const thermalNode = '5d21f59b6dbe99052b54ef83';
    const nvgNode = '5a2c3a9486f774688b05e574';
    const ammoNode = '5485a8684bdc2da71d8b4567';
    const rootItemNode = '54009119af1c881c07000029';

    const parentById = new Map<string, string>([
      [stimNode, medsNode],
      [sightNode, modNode],
      [opticNode, sightNode],
      [ironNode, sightNode],
      [thermalNode, sightNode],
      [nvgNode, sightNode],
      ['ee0000000000000000000001', stimNode],
      ['ee0000000000000000000002', foodNode],
      ['ee0000000000000000000003', grenadeNode],
      ['ee0000000000000000000004', grenadeNode],
      ['ee0000000000000000000005', grenadeNode],
      ['ee0000000000000000000006', opticNode],
      ['ee0000000000000000000007', ironNode],
      ['ee0000000000000000000008', thermalNode],
      ['ee0000000000000000000012', nvgNode],
      ['ee0000000000000000000009', rootItemNode],
      ['ee0000000000000000000010', rootItemNode],
      ['ee0000000000000000000011', rootItemNode],
    ]);

    const nameById = new Map<string, string>([
      [ammoNode, 'Ammo'],
      [medsNode, 'Meds'],
      [rootItemNode, 'Item'],
    ]);

    const stimBuffs = extractStimulatorBuffsFromGlobals({
      config: {
        Health: {
          Effects: {
            Stimulator: {
              Buffs: {
                BuffsPropital: [
                  { BuffType: 'HealthRate', Value: 1, Duration: 300, SkillName: '' },
                  { BuffType: 'SkillRate', Value: 20, Duration: 300, SkillName: 'Metabolism' },
                  { BuffType: 'SkillRate', Value: 20, Duration: 300, SkillName: 'Health' },
                  { BuffType: 'SkillRate', Value: 20, Duration: 300, SkillName: 'Vitality' },
                ],
                Buffs_knife: [
                  { BuffType: 'Pain', Value: 0, Duration: 60, SkillName: '' },
                ],
              },
            },
          },
        },
      },
    });

    // Stimulator injector + food/drink with StimulatorBuffs
    const propitalMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000001',
      props: { MaxHpResource: 0, medUseTime: 2, StimulatorBuffs: 'BuffsPropital', Weight: 0.05 },
      parentById,
      propsById: new Map(),
      nameById,
      stimulatorBuffsByKey: stimBuffs,
    });
    expect(propitalMeta['Med']).toBe('2s use');
    expect(String(propitalMeta['Buffs'])).toContain('BuffsPropital');
    expect(String(propitalMeta['Buffs'])).toContain('Health +1/s');
    expect(String(propitalMeta['Buffs'])).toContain('Metabolism +20');
    expect(String(propitalMeta['Buffs'])).toContain('+1');
    expect(stimBuffs.get('Buffs_knife')).toBe('Buffs_knife (Pain)');

    const moonshineMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000002',
      props: { MaxResource: 1, foodUseTime: 6, StimulatorBuffs: 'BuffsCustomUnlisted' },
      parentById,
      propsById: new Map(),
      nameById,
      stimulatorBuffsByKey: stimBuffs,
    });
    expect(moonshineMeta['Buffs']).toBe('BuffsCustomUnlisted');

    // Grenades: impact frag, flash, smoke
    const rgnMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000003',
      props: {
        ThrowType: 'frag_grenade',
        ExplDelay: 3,
        MinTimeToContactExplode: 0.3,
        FragmentsCount: 75,
        MinExplosionDistance: 2,
        MaxExplosionDistance: 5,
        ContusionDistance: 13,
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(rgnMeta['Grenade']).toBe('Frag · Impact 0.3s (3s fuse)');
    expect(rgnMeta['Blast']).toBe('75 frags · 2–5m');

    const zaryaMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000004',
      props: {
        ThrowType: 'flash_grenade',
        ExplDelay: 2,
        MinTimeToContactExplode: -1,
        FragmentsCount: 0,
        ContusionDistance: 10,
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(zaryaMeta['Grenade']).toBe('Flash · 2s fuse');
    expect(zaryaMeta['Blast']).toBe('10m stun');

    const smokeMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000005',
      props: {
        ThrowType: 'smoke_grenade',
        ExplDelay: 1,
        MinTimeToContactExplode: -1,
        EmitTime: 90,
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(smokeMeta['Grenade']).toBe('Smoke · 1s fuse · 90s cloud');
    expect(smokeMeta['Blast']).toBeUndefined();

    // Optics: magnified scope keeps Mod Stats AND adds Optic; 1x iron sight suppresses Optic; thermal emits Optic
    const scopeMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000006',
      props: { Ergonomics: -4, Zooms: [[4, 1], [1]], SightingRange: 800 },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(scopeMeta['Mod Stats']).toBe('Ergo -4');
    expect(scopeMeta['Optic']).toBe('1–4x · 800m');

    const ironMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000007',
      props: { Ergonomics: 1, Zooms: [[1]], SightingRange: 300 },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(ironMeta['Mod Stats']).toBe('Ergo +1');
    expect(ironMeta['Optic']).toBeUndefined();

    const thermalMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000008',
      props: { Zooms: [[1]], SightingRange: 0 },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(thermalMeta['Optic']).toBe('Thermal');

    const nvgMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000012',
      props: { Zooms: [[1]], SightingRange: 0 },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(nvgMeta['Optic']).toBe('NVG');

    // Armor zones folded into Armor line (direct plate + slot-based helmet)
    const plateWithZones = buildItemHoverMeta({
      id: 'ee0000000000000000000009',
      props: {
        armorClass: '6',
        MaxDurability: 60,
        ArmorMaterial: 'Ceramic',
        armorPlateColliders: ['Plate_Granit_SAPI_chest', 'Plate_Granit_SAPI_back'],
        BlocksEarpiece: true,
        RarityPvE: 'Superrare',
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(plateWithZones['Armor']).toBe('Class 6 · Dur 60 · Ceramic · Back, Chest');
    expect(plateWithZones['BlocksEarpiece']).toBeUndefined();
    expect(plateWithZones['Rarity']).toBeUndefined();

    // Filtered container folds into Capacity; universal root-item container stays unfiltered
    const ammoCaseMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000010',
      props: {
        Grids: [
          {
            _props: {
              cellsH: 7,
              cellsV: 7,
              filters: [{ Filter: [ammoNode], ExcludedFilter: [] }],
            },
          },
        ],
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(ammoCaseMeta['Capacity']).toBe('49 slots (1 grid · filtered: Ammo)');

    const normalBagMeta = buildItemHoverMeta({
      id: 'ee0000000000000000000011',
      props: {
        Grids: [
          {
            _props: {
              cellsH: 5,
              cellsV: 6,
              filters: [{ Filter: [rootItemNode], ExcludedFilter: ['59fb042886f7746c5005a7b2'] }],
            },
          },
        ],
        IsSpecialSlotOnly: true,
        IsUnremovable: true,
        InsuranceDisabled: true,
        DiscardLimit: 0,
      },
      parentById,
      propsById: new Map(),
      nameById,
    });
    expect(normalBagMeta['Capacity']).toBe('30 slots (1 grid)');
    expect(normalBagMeta['Flags']).toBe('Special slot only · Unremovable');
  });

  it('extracts quest flags + split reward unlocks and hideout recipe flags cleanly', () => {
    const qMeta = buildQuestHoverMeta({
      rawQuest: {
        location: 'any',
        isStoryQuest: true,
        restartable: true,
        secretQuest: true,
        side: 'Pmc',
        conditions: {
          AvailableForStart: [],
          AvailableForFinish: [{ id: '1' }],
          Fail: [{ id: 'f1' }],
        },
        rewards: {
          Success: [
            { type: 'Experience', value: 5000 },
            { type: 'Item', value: 1 },
            { type: 'Item', value: 1 },
            { type: 'AssortmentUnlock', value: 1 },
            { type: 'ProductionScheme', value: 1 },
            { type: 'TraderUnlock', value: 1 },
            { type: 'LocationUnlock', value: 1 },
          ],
        },
      },
      resolveLocationName: () => undefined,
      resolveQuestName: () => undefined,
    });
    expect(qMeta['Rewards']).toBe(
      '5,000 XP · 2 items · 1 offer unlock · 1 craft unlock · 1 trader unlock · 1 map unlock'
    );
    expect(qMeta['Flags']).toBe('Story · Can fail · Restartable');
    expect(qMeta['Side']).toBeUndefined();

    const lockedCraft = buildHideoutRecipeHoverMeta({
      productionTime: 1800,
      locked: true,
      continuous: true,
      requirements: [],
    });
    expect(lockedCraft['Flags']).toBe('Locked · Continuous');

    const normalCraft = buildHideoutRecipeHoverMeta({
      productionTime: 1800,
      locked: false,
      continuous: false,
      requirements: [],
    });
    expect(normalCraft['Flags']).toBeUndefined();
  });

  it('builds compact <= 4 line hover metadata for locations, traders, scav case, suits, customizations, and presets', () => {
    const countDetailLines = (md: string): number =>
      md
        .split('\n')
        .filter((line) => /^\*\*[^*]+:\*\*/.test(line.trim()))
        .length;

    // Locations: live vs snapshot parity, boss filtering, non-default level cap, no Insurance
    const liveLoc = buildLocationHoverMeta({
      mapKey: 'laboratory',
      base: {
        EscapeTimeLimit: 30,
        BotMax: 25,
        RequiredPlayerLevelMin: 0,
        RequiredPlayerLevelMax: 20,
        Insurance: false,
        AccessKeys: ['5c94bbff86f7747ee735c08f'],
        BossLocationSpawn: [
          { BossName: 'pmcBEAR' },
          { BossName: 'pmcUSEC' },
          { BossName: 'bossKnight' },
          { BossName: 'sectantPriest' },
          { BossName: 'bossKnight' },
        ],
        exits: [{ Name: 'A' }, { Name: 'B' }],
        secretExits: [{ Name: 'S1' }],
      },
      resolveItemName: (id) =>
        id === '5c94bbff86f7747ee735c08f' ? 'Labs access keycard' : undefined,
    });
    const snapLoc = buildLocationHoverMeta({
      mapKey: 'laboratory',
      base: {
        escapeTimeLimit: 30,
        botMax: 25,
        requiredPlayerLevelMin: 0,
        requiredPlayerLevelMax: 20,
        insurance: false,
        accessKeys: ['5c94bbff86f7747ee735c08f'],
      },
      bossSpawns: [
        { bossName: 'pmcBEAR' },
        { bossName: 'bossKnight' },
        { bossName: 'sectantPriest' },
      ],
      exits: [{ name: 'A' }, { name: 'B' }],
      secretExits: [{ name: 'S1' }],
      resolveItemName: (id) =>
        id === '5c94bbff86f7747ee735c08f' ? 'Labs access keycard' : undefined,
    });
    expect(liveLoc).toEqual(snapLoc);
    expect(liveLoc).toEqual({
      MapKey: 'laboratory',
      Raid: '30m · max 25 bots · Lv 0–20',
      Extracts: '2 (+1 secret) · Key: Labs access keycard',
      Bosses: 'bossKnight, sectantPriest',
    });
    expect(
      countDetailLines(
        formatHoverMarkdown({
          id: '5b0fc42d86f7744a585f9105',
          kind: 'location',
          name: 'The Lab',
          meta: liveLoc,
        })
      )
    ).toBeLessThanOrEqual(4);

    // Traders: live snake_case vs snapshot camelCase parity
    const liveTrader = buildTraderHoverMeta({
      base: {
        currency: 'RUB',
        availableInRaid: false,
        loyaltyLevels: [
          { minLevel: 1 },
          { minLevel: 15 },
          { minLevel: 26 },
          { minLevel: 36 },
        ],
        insurance: {
          availability: true,
          min_return_hour: 12,
          max_return_hour: 20,
          max_storage_time: 168,
        },
        repair: { availability: true, quality: 1.2 },
      },
      uniqueSuitCount: 109,
    });
    const snapTrader = buildTraderHoverMeta({
      base: {
        currency: 'RUB',
        availableInRaid: false,
        loyaltyLevels: [
          { minLevel: 1 },
          { minLevel: 15 },
          { minLevel: 26 },
          { minLevel: 36 },
        ],
        insurance: {
          availability: true,
          minReturnHour: 12,
          maxReturnHour: 20,
          maxStorageTime: 168,
        },
        repair: { availability: true, quality: 1.2 },
      },
      uniqueSuitCount: 109,
    });
    expect(liveTrader).toEqual(snapTrader);
    expect(liveTrader).toEqual({
      Currency: 'RUB',
      Loyalty: '4 tiers (Lv 1–36) · 109 suits',
      Services: 'Insurance 12–20h (168h hold) · Repair Q 1.2',
    });
    expect(
      countDetailLines(
        formatHoverMarkdown({
          id: '54cb50c76803fa8b248b4571',
          kind: 'trader',
          name: 'Prapor',
          meta: liveTrader,
        })
      )
    ).toBeLessThanOrEqual(4);

    // Scav Case
    const scavMeta = buildScavCaseHoverMeta({
      rawRecipe: {
        productionTime: 16800,
        requirements: [{ type: 'Item', templateId: '5d1b376e86f774252519444e', count: 1 }],
        endProducts: {
          Common: { min: 0, max: 0 },
          Rare: { min: 1, max: 1 },
          Superrare: { min: 3, max: 5 },
        },
      },
      resolveItemName: (id) => (id === '5d1b376e86f774252519444e' ? 'Moonshine' : undefined),
    });
    expect(scavMeta).toEqual({
      Cost: '1 × Moonshine',
      Duration: '4h 40m',
      Yields: 'Rare 1 · Superrare 3–5',
    });
    expect(
      countDetailLines(
        formatHoverMarkdown({
          id: '6271093e621b0a76055cd61e',
          kind: 'hideoutRecipe',
          name: 'Scav Case Recipe',
          meta: scavMeta,
        })
      )
    ).toBeLessThanOrEqual(4);

    // Suits: live _tpl vs snapshot tpl
    const liveSuit = buildSuitHoverMeta({
      rawSuit: {
        requirements: {
          profileLevel: 40,
          loyaltyLevel: 3,
          standing: 0.6,
          prestigeLevel: 1,
          questRequirements: ['400000000000000000000001'],
          achievementRequirements: [],
          itemRequirements: [{ _tpl: '5449016a4bdc2d6f028b456f', count: 1800000 }],
        },
      },
      resolveItemName: (id) => (id === '5449016a4bdc2d6f028b456f' ? 'Roubles' : undefined),
    });
    const snapSuit = buildSuitHoverMeta({
      rawSuit: {
        requirements: {
          profileLevel: 40,
          loyaltyLevel: 3,
          standing: 0.6,
          prestigeLevel: 1,
          questRequirements: ['400000000000000000000001'],
          achievementRequirements: [],
          itemRequirements: [{ tpl: '5449016a4bdc2d6f028b456f', count: 1800000 }],
        },
      },
      resolveItemName: (id) => (id === '5449016a4bdc2d6f028b456f' ? 'Roubles' : undefined),
    });
    expect(liveSuit).toEqual(snapSuit);
    expect(liveSuit).toEqual({
      Unlock: 'Lv 40 · LL 3 · Rep 0.6 · 1 quest · Prestige 1',
      Cost: '1,800,000 × Roubles',
    });
    expect(
      countDetailLines(
        formatHoverMarkdown({
          id: '5d1f65e586f7744bce0ef714',
          kind: 'suit',
          name: 'BEAR Voin (offer)',
          parentId: '5ac3b934156ae10c4430e83c',
          parentName: 'Ragman',
          meta: liveSuit,
        })
      )
    ).toBeLessThanOrEqual(4);

    // Customizations: BodyPart + sorted Side, no Prefab path
    const custMeta = buildCustomizationHoverMeta({
      props: {
        BodyPart: 'Body',
        Side: ['Usec', 'Bear'],
        Prefab: { path: 'assets/content/characters/character/prefabs/top_bear.bundle' },
      },
      mergedSuitMeta: liveSuit,
    });
    expect(custMeta).toEqual({
      Details: 'Body · Bear, Usec',
      Unlock: 'Lv 40 · LL 3 · Rep 0.6 · 1 quest · Prestige 1',
      Cost: '1,800,000 × Roubles',
    });
    expect(
      countDetailLines(
        formatHoverMarkdown({
          id: '5d1f566d86f7744bcd13459a',
          kind: 'customization',
          name: 'BEAR Black Lynx',
          parentId: '5cc0868e14c02e000c6bea68',
          parentName: 'Body',
          meta: custMeta,
        })
      )
    ).toBeLessThanOrEqual(4);

    // Item Presets: live flat _items vs snapshot nested canonicalItems
    const livePreset = buildItemPresetHoverMeta({
      rawPreset: {
        _encyclopedia: '5644bd2b4bdc2d3b4c8b4572',
        _items: [{ _tpl: 'a' }, { _tpl: 'b' }, { _tpl: 'c' }],
      },
    });
    const snapPreset = buildItemPresetHoverMeta({
      rawPreset: {
        encyclopedia: '5644bd2b4bdc2d3b4c8b4572',
        canonicalItems: [
          { _tpl: 'a', children: [{ _tpl: 'b', children: [{ _tpl: 'c' }] }] },
        ],
      },
    });
    expect(livePreset).toEqual(snapPreset);
    expect(livePreset).toEqual({ Build: '3 parts · Default' });
    expect(
      countDetailLines(
        formatHoverMarkdown({
          id: '5841474424597759ba49be91',
          kind: 'itemPreset',
          name: 'AK-74N',
          parentId: '5644bd2b4bdc2d3b4c8b4572',
          parentName: 'AK-74N',
          meta: livePreset,
        })
      )
    ).toBeLessThanOrEqual(4);
  });

  it('omits empty parent code spans when parentId is absent and falls back to .sptids after badge sanitization', () => {
    const parentNoIdMd = formatHoverMarkdown({
      id: '100000000000000000000002',
      kind: 'item',
      name: 'Loose Parent Item',
      parentName: 'AssaultRifle',
    });
    expect(parentNoIdMd).toContain('**Parent:** AssaultRifle');
    expect(parentNoIdMd).not.toContain('(``)');

    const customBacktickBadgeMd = formatHoverMarkdown(
      {
        id: 'f11100000000000000000001',
        kind: 'custom',
        name: 'Custom Badge Item',
        source: 'sptids',
      },
      {
        actions: {
          customSourceLabel: '```   \n```',
        },
      }
    );
    expect(customBacktickBadgeMd).toContain('`.sptids`');
    expect(customBacktickBadgeMd).not.toContain('``');

    const selfIdBacktickBadgeMd = formatHoverMarkdown(
      {
        id: 'f11100000000000000000002',
        kind: 'custom',
        name: 'Workspace Self-ID',
      },
      {
        actions: {
          isSelfId: true,
          customSourceLabel: '```',
        },
      }
    );
    expect(selfIdBacktickBadgeMd).not.toContain('``');
  });

  it('guards DAMAGE_EFFECT_LABELS, ARMOR_COLLIDER_ZONES, and GRENADE_TYPE_LABELS against Object.prototype keys', () => {
    const medsNode = '543be5664bdc2dd4348b4569';
    const grenadeNode = '543be6564bdc2df4348b4568';
    const armorNode = '5448e54d4bdc2dcc718b4568';
    const medId = '600000000000000000000101';
    const grenadeId = '600000000000000000000102';
    const armorId = '600000000000000000000103';

    const parentById = new Map<string, string>([
      [medId, medsNode],
      [grenadeId, grenadeNode],
      [armorId, armorNode],
    ]);

    const medMeta = buildItemHoverMeta({
      id: medId,
      props: {
        MaxHpResource: 100,
        effects_damage: { constructor: {}, toString: {}, HeavyBleeding: {} },
      },
      parentById,
      propsById: new Map(),
      nameById: new Map(),
    });
    expect(medMeta['Treats']).toBe('constructor, Heavy Bleed, toString');

    const grenadeMeta = buildItemHoverMeta({
      id: grenadeId,
      props: {
        ThrowType: 'constructor',
        ExplDelay: 3.5,
      },
      parentById,
      propsById: new Map(),
      nameById: new Map(),
    });
    expect(grenadeMeta['Grenade']).toBe('constructor · 3.5s fuse');

    const armorMeta = buildItemHoverMeta({
      id: armorId,
      props: {
        armorClass: 4,
        MaxDurability: 50,
        armorColliders: ['constructor', '__proto__', 'toString', 'ParietalHead'],
      },
      parentById,
      propsById: new Map(),
      nameById: new Map(),
    });
    expect(armorMeta['Armor']).toBe('Class 4 · Dur 50 · Top');
  });

  it('places hover action links above stats/description, pairs Price and Size/Weight rows, and suppresses junk Item shortName on nodes', () => {
    const carrierMd = formatHoverMarkdown(
      {
        id: '5e4ac41886f77406a511c9a8',
        kind: 'item',
        name: 'Ars Arma CPC MOD.1 plate carrier (A-TACS FG)',
        shortName: 'CPC MOD.1',
        parentId: '6ae864769f8be12373086334',
        parentName: 'PlateCarrier',
        description: 'Modular plate carrier designed for ballistic protection.',
        meta: {
          Handbook: '3,450 ₽',
          Flea: '79,099 ₽',
          Size: '4×3',
          Armor: 'Plates Class 5 · Soft Class 3 · Dur 240',
          Penalties: 'Ergo -1',
          Capacity: '23 slots (11 grids)',
          Weight: '2.75 kg',
        },
      },
      {
        actions: {
          openRawJsonCommand: 'sptIdLens.openRawJson',
          copyIdCommand: 'sptIdLens._copyId',
          parentEntity: {
            id: '6ae864769f8be12373086334',
            kind: 'node',
            name: 'PlateCarrier',
          },
        },
      }
    );

    const badgeIdx = carrierMd.indexOf('`Item` · `5e4ac41886f77406a511c9a8`');
    const actionIdx = carrierMd.indexOf('[Inspect Raw JSON](');
    const parentIdx = carrierMd.indexOf('**Parent:**');
    const descIdx = carrierMd.indexOf('Modular plate carrier');
    expect(badgeIdx).toBeGreaterThan(-1);
    expect(actionIdx).toBeGreaterThan(badgeIdx);
    expect(parentIdx).toBeGreaterThan(actionIdx);
    expect(descIdx).toBeGreaterThan(parentIdx);

    // Paired Handbook + Flea and Size + Weight rows compact the hover card without losing values
    expect(carrierMd).toContain('**Price:** Handbook 3,450 ₽ · Flea 79,099 ₽');
    expect(carrierMd).not.toContain('**Handbook:**');
    expect(carrierMd).not.toContain('**Flea:**');
    expect(carrierMd).toContain('**Size:** 4×3 · 2\\.75 kg');
    expect(carrierMd).not.toContain('**Weight:**');

    // Single-sided Handbook or Weight rows keep their standalone labels
    const handbookOnlyMd = formatHoverMarkdown({
      id: '5e4ac41886f77406a511c9a9',
      kind: 'item',
      name: 'Handbook Only Item',
      meta: { Handbook: '1,000 ₽', Weight: '0.5 kg' },
    });
    expect(handbookOnlyMd).toContain('**Handbook:** 1,000 ₽');
    expect(handbookOnlyMd).toContain('**Weight:** 0\\.5 kg');

    // Abstract Template Nodes must never show junk "Item" shortName inline
    expect(
      formatInlineLabel({
        id: '5447b5f14bdc2d61278b4567',
        kind: 'node',
        name: 'Assault rifle',
        shortName: 'Item',
      })
    ).toBe('Assault rifle');
    expect(
      formatInlineLabel({
        id: '5cc0868e14c02e000c6bea68',
        kind: 'customizationNode',
        name: 'Body',
        shortName: 'Item',
      })
    ).toBe('Body');
    expect(
      formatInlineLabel({
        id: '5447a9cd4bdc2dbd208b4567',
        kind: 'item',
        name: 'Colt M4A1 5.56x45 assault rifle',
        shortName: 'M4A1',
      })
    ).toBe('M4A1');
  });

  it('honors configs/ragfair.json dynamic.blacklist across live SPT_Data and v2 snapshots', async () => {
    const ammoBoxNode = '543be5cb4bdc2deb348b4568';
    const maskNode = 'aa1000000000000000000001';
    const customBannedPriced = 'aa1000000000000000000002';
    const customBannedUnpriced = 'aa1000000000000000000003';
    const catBannedItem = 'aa1000000000000000000004';
    const damagedBoxItem = 'aa1000000000000000000005';
    const normalBoxItem = 'aa1000000000000000000006';
    const bsgBannedItem = 'aa1000000000000000000007';
    const questOnlyItem = 'aa1000000000000000000008';

    const ragfairConfig = {
      dynamic: {
        blacklist: {
          enableBsgList: true,
          custom: [customBannedPriced, customBannedUnpriced, maskNode],
          enableCustomItemCategoryList: true,
          customItemCategoryList: [maskNode],
          enableQuestList: true,
          damagedAmmoPacks: true,
        },
      },
    };

    const dir = makeTempDir('spt-id-lens-ragfair-bl-');
    const sptData = join(dir, 'SPT_Data');
    const db = join(sptData, 'database');
    const configsDir = join(sptData, 'configs');
    mkdirSync(join(db, 'templates'), { recursive: true });
    mkdirSync(join(db, 'locales', 'global'), { recursive: true });
    mkdirSync(configsDir, { recursive: true });

    writeFileSync(
      join(db, 'templates', 'items.json'),
      JSON.stringify({
        [ammoBoxNode]: { _id: ammoBoxNode, _name: 'AmmoBox', _type: 'Node', _props: {} },
        [maskNode]: { _id: maskNode, _name: 'CustomMaskNode', _type: 'Node', _props: {} },
        [customBannedPriced]: {
          _id: customBannedPriced,
          _name: 'item_spec_mine_detector',
          _type: 'Item',
          _props: { CanSellOnRagfair: true, Width: 1, Height: 1 },
        },
        [customBannedUnpriced]: {
          _id: customBannedUnpriced,
          _name: 'item_leftover_mask',
          _type: 'Item',
          _props: { CanSellOnRagfair: true, Width: 1, Height: 1 },
        },
        [catBannedItem]: {
          _id: catBannedItem,
          _name: 'item_cat_banned_mask',
          _parent: maskNode,
          _type: 'Item',
          _props: { CanSellOnRagfair: true, Width: 1, Height: 1 },
        },
        [damagedBoxItem]: {
          _id: damagedBoxItem,
          _name: 'item_ammo_box_545x39_120_ps_damaged',
          _parent: ammoBoxNode,
          _type: 'Item',
          _props: { CanSellOnRagfair: true, Width: 2, Height: 1 },
        },
        [normalBoxItem]: {
          _id: normalBoxItem,
          _name: 'item_ammo_box_545x39_120_ps',
          _parent: ammoBoxNode,
          _type: 'Item',
          _props: { CanSellOnRagfair: true, Width: 2, Height: 1 },
        },
        [bsgBannedItem]: {
          _id: bsgBannedItem,
          _name: 'item_bsg_banned',
          _type: 'Item',
          _props: { CanSellOnRagfair: false, Width: 1, Height: 1 },
        },
        [questOnlyItem]: {
          _id: questOnlyItem,
          _name: 'item_quest_case',
          _type: 'Item',
          _props: { CanSellOnRagfair: true, QuestItem: true, Width: 1, Height: 1 },
        },
      }),
      'utf8'
    );
    writeFileSync(
      join(db, 'templates', 'prices.json'),
      JSON.stringify({
        [customBannedPriced]: 100500,
        [catBannedItem]: 22500,
        [damagedBoxItem]: 24000,
        [normalBoxItem]: 24000,
        [bsgBannedItem]: 50000,
      }),
      'utf8'
    );
    writeFileSync(join(db, 'locales', 'global', 'en.json'), JSON.stringify({}), 'utf8');
    writeFileSync(join(configsDir, 'ragfair.json'), JSON.stringify(ragfairConfig), 'utf8');

    const snapPath = join(dir, 'ragfair-bl.v2.json.gz');
    writeFileSync(
      snapPath,
      gzipSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            locales: {},
            items: {
              [ammoBoxNode]: { id: ammoBoxNode, name: 'AmmoBox', type: 'Node', props: {} },
              [maskNode]: { id: maskNode, name: 'CustomMaskNode', type: 'Node', props: {} },
              [customBannedPriced]: {
                id: customBannedPriced,
                name: 'item_spec_mine_detector',
                type: 'Item',
                width: 1,
                height: 1,
                canSellOnRagfair: true,
                props: { CanSellOnRagfair: true },
              },
              [customBannedUnpriced]: {
                id: customBannedUnpriced,
                name: 'item_leftover_mask',
                type: 'Item',
                width: 1,
                height: 1,
                canSellOnRagfair: true,
                props: { CanSellOnRagfair: true },
              },
              [catBannedItem]: {
                id: catBannedItem,
                name: 'item_cat_banned_mask',
                parentId: maskNode,
                type: 'Item',
                width: 1,
                height: 1,
                canSellOnRagfair: true,
                props: { CanSellOnRagfair: true },
              },
              [damagedBoxItem]: {
                id: damagedBoxItem,
                name: 'item_ammo_box_545x39_120_ps_damaged',
                parentId: ammoBoxNode,
                type: 'Item',
                width: 2,
                height: 1,
                canSellOnRagfair: true,
                props: { CanSellOnRagfair: true },
              },
              [normalBoxItem]: {
                id: normalBoxItem,
                name: 'item_ammo_box_545x39_120_ps',
                parentId: ammoBoxNode,
                type: 'Item',
                width: 2,
                height: 1,
                canSellOnRagfair: true,
                props: { CanSellOnRagfair: true },
              },
              [bsgBannedItem]: {
                id: bsgBannedItem,
                name: 'item_bsg_banned',
                type: 'Item',
                width: 1,
                height: 1,
                canSellOnRagfair: false,
                props: { CanSellOnRagfair: false },
              },
              [questOnlyItem]: {
                id: questOnlyItem,
                name: 'item_quest_case',
                type: 'Item',
                width: 1,
                height: 1,
                questItem: true,
                canSellOnRagfair: true,
                props: { CanSellOnRagfair: true, QuestItem: true },
              },
            },
            economy: {
              handbookCategories: {},
              handbookItems: {},
              fleaPrices: {
                [customBannedPriced]: 100500,
                [catBannedItem]: 22500,
                [damagedBoxItem]: 24000,
                [normalBoxItem]: 24000,
                [bsgBannedItem]: 50000,
              },
            },
            configs: { 'ragfair.json': ragfairConfig },
          }),
          'utf8'
        )
      )
    );

    const liveResolved = resolveSptDataPaths(sptData)!;
    const liveIdx = new CompactIndex(loadFromSptData(detectDataSource(sptData), liveResolved, 'en'));
    const snapIdx = new CompactIndex(await loadFromSnapshot(detectDataSource(snapPath), 'en'));

    for (const id of [
      maskNode,
      customBannedPriced,
      customBannedUnpriced,
      catBannedItem,
      damagedBoxItem,
      normalBoxItem,
      bsgBannedItem,
      questOnlyItem,
    ]) {
      expect(liveIdx.get(id)?.meta, `live/snap drift for ${id}`).toEqual(snapIdx.get(id)?.meta);
    }

    // Abstract Node in custom blacklist must never receive Flea: Blacklisted
    expect(liveIdx.get(maskNode)?.meta?.['Flea']).toBeUndefined();
    // dynamic.blacklist.custom overrides CanSellOnRagfair: true
    expect(liveIdx.get(customBannedPriced)?.meta?.['Flea']).toBe('100,500 ₽ (blacklisted)');
    expect(liveIdx.get(customBannedUnpriced)?.meta?.['Flea']).toBe('Blacklisted');
    // dynamic.blacklist.customItemCategoryList when enableCustomItemCategoryList: true
    expect(liveIdx.get(catBannedItem)?.meta?.['Flea']).toBe('22,500 ₽ (blacklisted)');
    // dynamic.blacklist.damagedAmmoPacks blocks _damaged AmmoBox items only
    expect(liveIdx.get(damagedBoxItem)?.meta?.['Flea']).toBe('24,000 ₽ (blacklisted)');
    expect(liveIdx.get(normalBoxItem)?.meta?.['Flea']).toBe('24,000 ₽');
    // BSG CanSellOnRagfair: false honored while enableBsgList: true
    expect(liveIdx.get(bsgBannedItem)?.meta?.['Flea']).toBe('50,000 ₽ (blacklisted)');
    // QuestItem without Flea ban stays uncluttered (QuestItem flag already shown)
    expect(liveIdx.get(questOnlyItem)?.meta?.['QuestItem']).toBe(true);
    expect(liveIdx.get(questOnlyItem)?.meta?.['Flea']).toBeUndefined();

    // Respect enableBsgList: false and enableCustomItemCategoryList: false, and verify loadIndex
    // invalidates its disk cache automatically when configs/ragfair.json changes on disk
    const cacheDir = join(dir, 'cache');
    const warm1 = await loadIndex({ sourcePath: sptData, locale: 'en', cacheDir });
    expect(warm1.summary.fromCache).toBe(false);
    const warm2 = await loadIndex({ sourcePath: sptData, locale: 'en', cacheDir });
    expect(warm2.summary.fromCache).toBe(true);
    expect(new CompactIndex(warm2).get(bsgBannedItem)?.meta?.['Flea']).toBe('50,000 ₽ (blacklisted)');

    const relaxedRagfair = {
      dynamic: {
        blacklist: {
          enableBsgList: false,
          custom: [customBannedPriced],
          enableCustomItemCategoryList: false,
          customItemCategoryList: [maskNode],
          damagedAmmoPacks: false,
        },
      },
    };
    writeFileSync(join(configsDir, 'ragfair.json'), JSON.stringify(relaxedRagfair), 'utf8');
    const reloaded = await loadIndex({ sourcePath: sptData, locale: 'en', cacheDir });
    expect(reloaded.summary.fromCache).toBe(false);
    const relaxedIdx = new CompactIndex(reloaded);
    expect(relaxedIdx.get(bsgBannedItem)?.meta?.['Flea']).toBe('50,000 ₽');
    expect(relaxedIdx.get(catBannedItem)?.meta?.['Flea']).toBe('22,500 ₽');
    expect(relaxedIdx.get(damagedBoxItem)?.meta?.['Flea']).toBe('24,000 ₽');
    expect(relaxedIdx.get(customBannedPriced)?.meta?.['Flea']).toBe('100,500 ₽ (blacklisted)');
  });
});
