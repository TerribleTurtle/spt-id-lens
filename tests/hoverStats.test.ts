import { gzipSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CACHE_FORMAT_VERSION } from '../src/core/cache.js';
import { CompactIndex, formatHoverMarkdown } from '../src/core/compactIndex.js';
import {
  buildHideoutAreaHoverMeta,
  buildHideoutRecipeHoverMeta,
  buildItemHoverMeta,
  buildQuestHoverMeta,
  formatDurationSeconds,
} from '../src/core/hoverStats.js';
import { detectDataSource, resolveSptDataPaths } from '../src/core/paths.js';
import { loadFromSnapshot } from '../src/core/snapshotLoader.js';
import { loadFromSptData } from '../src/core/sptLoader.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 2: Rich offline hover stats & live/snapshot parity', () => {
  it('bumps CACHE_FORMAT_VERSION to 2 for rich hover stats and handbookCategoryId', () => {
    expect(CACHE_FORMAT_VERSION).toBe(2);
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
      Rewards: '3,000 XP · +0.02 rep · 1 reward',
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
    const hbCatId = '200000000000000000000001';
    const locId = '300000000000000000000001';
    const questId = '400000000000000000000001';
    const areaId = '700000000000000000000001';
    const recId = '710000000000000000000001';

    const ammoProps = {
      Width: 1,
      Height: 1,
      Weight: 0.01,
      Caliber: 'Caliber556x45NATO',
      Damage: 42,
      PenetrationPower: 53,
      ArmorDamage: 58,
      ProjectileCount: 1,
      buckshotBullets: 8,
      InitialSpeed: 961,
    };

    writeFileSync(
      join(db, 'templates', 'items.json'),
      JSON.stringify({
        [ammoNode]: { _id: ammoNode, _name: 'Ammo', _type: 'Node', _props: {} },
        [ammoId]: {
          _id: ammoId,
          _name: 'ammo_m995',
          _parent: ammoNode,
          _type: 'Item',
          _props: ammoProps,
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
        [hbCatId]: 'Rounds',
        [`${locId} Name`]: 'Customs',
        [`${questId} name`]: 'First Shot',
        hideout_area_10_name: 'Workbench',
      })
    );
    writeFileSync(
      join(db, 'traders', '500000000000000000000001', 'base.json'),
      JSON.stringify({ _id: '500000000000000000000001', nickname: 'Prapor', currency: 'RUB' })
    );
    writeFileSync(
      join(db, 'locations', 'bigmap', 'base.json'),
      JSON.stringify({ _Id: locId, Name: 'Customs' })
    );
    writeFileSync(
      join(db, 'templates', 'quests.json'),
      JSON.stringify({
        [questId]: {
          _id: questId,
          name: `${questId} name`,
          traderId: '500000000000000000000001',
          type: 'Elimination',
          location: locId,
          conditions: {
            AvailableForStart: [{ conditionType: 'Level', value: 5 }],
            AvailableForFinish: [{ id: '400000000000000000000002', conditionType: 'Kills' }],
          },
          rewards: {
            Success: [{ type: 'Experience', value: 1500 }],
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
            requirements: [{ type: 'Area', areaType: 10, requiredLevel: 1 }],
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
              [hbCatId]: 'Rounds',
              [`${locId} Name`]: 'Customs',
              [`${questId} name`]: 'First Shot',
              hideout_area_10_name: 'Workbench',
            },
            items: {
              [ammoNode]: { id: ammoNode, name: 'Ammo', type: 'Node', props: {} },
              [ammoId]: {
                id: ammoId,
                name: 'ammo_m995',
                parentId: ammoNode,
                type: 'Item',
                width: 1,
                height: 1,
                props: ammoProps,
              },
            },
            economy: {
              handbookCategories: { [hbCatId]: { id: hbCatId, parentId: null } },
              handbookItems: { [ammoId]: { id: ammoId, parentId: hbCatId, price: 1200 } },
              fleaPrices: { [ammoId]: 2400 },
            },
            traders: {
              '500000000000000000000001': {
                id: '500000000000000000000001',
                base: { nickname: 'Prapor', currency: 'RUB' },
              },
            },
            locations: {
              bigmap: { base: { baseId: locId, rawName: 'Customs' } },
            },
            quests: {
              [questId]: {
                id: questId,
                nameLocaleKey: `${questId} name`,
                traderId: '500000000000000000000001',
                type: 'Elimination',
                location: locId,
                conditions: {
                  availableForStart: [{ conditionType: 'Level', value: 5 }],
                  availableForFinish: [{ id: '400000000000000000000002', conditionType: 'Kills' }],
                },
                rewards: {
                  success: [{ type: 'Experience', value: 1500 }],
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
                  requirements: [{ type: 'Area', areaType: 10, requiredLevel: 1 }],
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

    // Exact structured parity across item, quest, hideoutArea, hideoutRecipe + handbookCategoryId
    for (const id of [ammoId, questId, areaId, recId]) {
      const liveE = liveIdx.get(id)!;
      const snapE = snapIdx.get(id)!;
      expect(liveE).toBeDefined();
      expect(snapE).toBeDefined();
      expect(liveE.meta).toEqual(snapE.meta);
      expect(liveE.handbookCategoryId).toBe(snapE.handbookCategoryId);
    }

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

    // String-encoded productionTime parses cleanly for live/snapshot parity
    const strRecipeMeta = buildHideoutRecipeHoverMeta({ productionTime: '3600' });
    expect(strRecipeMeta['Craft Time']).toBe('1h');
  });
});
