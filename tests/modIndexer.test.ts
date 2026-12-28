import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv from 'ajv';
import { describe, expect, it } from 'vitest';
import { createTempDirTracker } from './helpers.js';
import { scanWorkspaceFoldersForDiagnostics } from '../src/core/diagnosticsEngine.js';
import { isUncOrDevicePath, readUtf8FileCapped } from '../src/core/fsSecurity.js';
import { parseJsoncText } from '../src/core/json.js';
import {
  indexExternalIdSources,
  indexModDirectory,
} from '../src/core/modIndexer.js';
import { detectDataSource, discoverSptInstalls, resolveInstalledModsDir } from '../src/core/paths.js';
import {
  exportModToSptIdsJsonc,
  isLegacySptIdsText,
  resolveTargetSptIdsFile,
  resolveWritableSptIdsTarget,
  upsertSptIdsEntry,
} from '../src/core/sptidsLoader.js';
import type { CompactEntity } from '../src/core/types.js';

const makeTempDir = createTempDirTracker();

describe('Phase 3.1: UNC/symlink guards, WTT/mod indexer & .sptids.jsonc batch export', () => {
  it('rejects UNC and Windows device paths strictly before any filesystem access', () => {
    expect(isUncOrDevicePath('\\\\evil-server\\share\\file.json')).toBe(true);
    expect(isUncOrDevicePath('//evil-server/share/file.json')).toBe(true);
    expect(isUncOrDevicePath('\\\\?\\UNC\\server\\share\\file.json')).toBe(true);
    expect(isUncOrDevicePath('\\\\.\\pipe\\foo')).toBe(true);
    expect(isUncOrDevicePath('C:\\dev\\personal\\mod\\.sptids.jsonc')).toBe(false);
    expect(isUncOrDevicePath('/home/user/mod/.sptids.jsonc')).toBe(false);

    expect(readUtf8FileCapped('\\\\127.0.0.1\\nonexistent\\file.json', 1024)).toBeNull();
    expect(resolveInstalledModsDir('\\\\evil-server\\share\\SPT')).toBeNull();
  });

  it('resolves user/mods across SPT 3.x, 4.x, and 5.x layouts and returns null for snapshots', () => {
    // 5.x layout: <root>/SPT_Runtime/SPT_Data + <root>/SPT_Runtime/user/mods
    const root5 = makeTempDir('spt-id-lens-mods5-');
    mkdirSync(join(root5, 'SPT_Runtime', 'SPT_Data', 'database'), { recursive: true });
    const mods5 = join(root5, 'SPT_Runtime', 'user', 'mods');
    mkdirSync(mods5, { recursive: true });
    expect(resolveInstalledModsDir(root5)?.toLowerCase()).toBe(mods5.toLowerCase());
    expect(resolveInstalledModsDir(join(root5, 'SPT_Runtime', 'SPT_Data'))?.toLowerCase()).toBe(
      mods5.toLowerCase()
    );

    // 3.x layout: <root>/Aki_Data/Server/database + <root>/user/mods
    const root3 = makeTempDir('spt-id-lens-mods3-');
    mkdirSync(join(root3, 'Aki_Data', 'Server', 'database'), { recursive: true });
    const mods3 = join(root3, 'user', 'mods');
    mkdirSync(mods3, { recursive: true });
    expect(resolveInstalledModsDir(join(root3, 'Aki_Data', 'Server'))?.toLowerCase()).toBe(
      mods3.toLowerCase()
    );

    // Snapshot file -> degrades cleanly to null
    const snapFile = join(root5, 'snap.v2.json.gz');
    writeFileSync(snapFile, Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    expect(resolveInstalledModsDir(snapFile)).toBeNull();
  });

  it('indexes all WTT-CommonLib multi-shape schemas and native C# NewItemFromCloneDetails with exact locations', () => {
    const modDir = makeTempDir('spt-id-lens-wtt-mod-');

    const itemId = '691000000000000000000001';
    const embeddedPresetId = '691000000000000000000002';
    const questItemId = '691000000000000000000003';
    const parentNodeId = '691000000000000000000004';
    const questId = '691000000000000000000005';
    const questAssortIgnored = '691000000000000000000006';
    const clothSuiteId = '691000000000000000000007';
    const clothOutfitId = '691000000000000000000008';
    const clothTopId = '691000000000000000000009';
    const clothHandsId = '69100000000000000000000a';
    const custItemId = '69100000000000000000000b';
    const hideoutGlobalId = '69100000000000000000000c';
    const headId = '69100000000000000000000d';
    const voiceId = '69100000000000000000000e';
    const recipeId = '69100000000000000000000f';
    const achievementId = '691000000000000000000010';
    const presetId = '691000000000000000000011';
    const vanillaOverlayOnlyId = '5447a9cd4bdc2dbd208b4567';
    const csItemId = '691000000000000000000012';

    mkdirSync(join(modDir, 'db', 'CustomItems'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomQuestItems'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomParents'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomQuests', 'prapor', 'Quests'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomQuests', 'prapor', 'Locales'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomQuests', 'prapor', 'QuestAssort'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomClothing'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomCustomization', 'Customization'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomCustomization', 'HideoutCustomizationGlobals'), {
      recursive: true,
    });
    mkdirSync(join(modDir, 'db', 'CustomHeads'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomVoices'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomHideoutRecipes'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomAchievements', 'Achievements'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomAchievements', 'Locales'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomWeaponPresets'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomLocales'), { recursive: true });
    mkdirSync(join(modDir, 'src'), { recursive: true });

    // CustomItems (dict with embedded weaponPresets)
    const itemsFile = join(modDir, 'db', 'CustomItems', 'rifles.jsonc');
    writeFileSync(
      itemsFile,
      JSON.stringify(
        {
          [itemId]: {
            itemTplToClone: '5447a9cd4bdc2dbd208b4567',
            parentId: '5447b5f14bdc2d61278b4567',
            locales: { en: { name: 'WTT Custom Rifle', shortName: 'WTT-AR', description: 'Custom AR' } },
            weaponPresets: [{ _id: embeddedPresetId, _name: 'WTT Rifle Default' }],
          },
        },
        null,
        2
      )
    );

    // CustomQuestItems
    writeFileSync(
      join(modDir, 'db', 'CustomQuestItems', 'qitems.json'),
      JSON.stringify({
        [questItemId]: {
          itemTplToClone: '590c621186f774138d11ea29',
          locales: { en: { name: 'Secret Intel Folder', shortName: 'Intel' } },
        },
      })
    );

    // CustomParents (array root)
    writeFileSync(
      join(modDir, 'db', 'CustomParents', 'parents.json'),
      JSON.stringify([{ _id: parentNodeId, _name: 'WTT_Custom_Node', _parent: '54009119af1c881c07000029' }])
    );

    // CustomQuests + Locales + ignored QuestTimeData/QuestAssort
    writeFileSync(
      join(modDir, 'db', 'CustomQuests', 'prapor', 'Quests', 'quests.json'),
      JSON.stringify({ [questId]: { _id: questId, QuestName: 'Fallback Quest', traderId: '54cb50c76803fa8b248b4571' } })
    );
    writeFileSync(
      join(modDir, 'db', 'CustomQuests', 'prapor', 'Locales', 'en.json'),
      JSON.stringify({ [`${questId} name`]: 'WTT Localized Quest' })
    );
    writeFileSync(
      join(modDir, 'db', 'CustomQuests', 'prapor', 'QuestAssort', 'assort.json'),
      JSON.stringify({ success: { [questAssortIgnored]: itemId } })
    );
    writeFileSync(
      join(modDir, 'db', 'CustomQuests', 'prapor', 'Quests', 'QuestTimeData.json'),
      JSON.stringify({ [questAssortIgnored]: 3600 })
    );

    // CustomClothing (root array, up to 4 IDs per entry)
    writeFileSync(
      join(modDir, 'db', 'CustomClothing', 'tops.json'),
      JSON.stringify([
        {
          type: 'top',
          suiteId: clothSuiteId,
          outfitId: clothOutfitId,
          topId: clothTopId,
          handsId: clothHandsId,
          locales: { en: { name: 'Tactical Jacket', description: 'Warm jacket' } },
        },
      ])
    );

    // CustomCustomization (dict + array subdirs)
    writeFileSync(
      join(modDir, 'db', 'CustomCustomization', 'Customization', 'cust.json'),
      JSON.stringify({ [custItemId]: { _id: custItemId, _name: 'Custom_Patch' } })
    );
    writeFileSync(
      join(modDir, 'db', 'CustomCustomization', 'HideoutCustomizationGlobals', 'globals.json'),
      JSON.stringify([{ id: hideoutGlobalId, systemName: 'Poster_WTT' }])
    );

    // CustomHeads & CustomVoices (flat string locales)
    writeFileSync(
      join(modDir, 'db', 'CustomHeads', 'heads.json'),
      JSON.stringify({ [headId]: { locales: { en: 'WTT Operator Head' } } })
    );
    writeFileSync(
      join(modDir, 'db', 'CustomVoices', 'voices.json'),
      JSON.stringify({ [voiceId]: { name: 'WTT_Voice', locales: { en: 'WTT Operator Voice' } } })
    );

    // CustomHideoutRecipes (single object root)
    writeFileSync(
      join(modDir, 'db', 'CustomHideoutRecipes', 'craft.json'),
      JSON.stringify({ _id: recipeId, areaType: 10, endProduct: itemId })
    );

    // CustomAchievements (root array + Locales)
    writeFileSync(
      join(modDir, 'db', 'CustomAchievements', 'Achievements', 'ach.json'),
      JSON.stringify([{ id: achievementId, name: 'raw_ach' }])
    );
    writeFileSync(
      join(modDir, 'db', 'CustomAchievements', 'Locales', 'en.json'),
      JSON.stringify({ [`${achievementId} name`]: 'WTT Master Collector' })
    );

    // CustomWeaponPresets (uses preset._id, NOT outer dict key)
    writeFileSync(
      join(modDir, 'db', 'CustomWeaponPresets', 'presets.json'),
      JSON.stringify({
        my_named_preset_key: { _id: presetId, _name: 'WTT Carbine Build' },
      })
    );

    // CustomLocales (enrichment-only: must NOT register vanillaOverlayOnlyId as a custom entity!)
    writeFileSync(
      join(modDir, 'db', 'CustomLocales', 'en.json'),
      JSON.stringify({ [`${vanillaOverlayOnlyId} Name`]: 'Renamed Vanilla M4A1' })
    );

    // Native C# NewItemFromCloneDetails (multi-line nested initializers before NewId)
    writeFileSync(
      join(modDir, 'src', 'Registrar.cs'),
      [
        'var details = new NewItemFromCloneDetails {',
        '  ItemTplToClone = "544fb45d4bdc2dee738b4568",',
        '  OverrideProperties = new TemplateItemProperties',
        '  {',
        '    Weight = 0.25f',
        '  },',
        '  Locales = new Dictionary<string, LocaleDetails>',
        '  {',
        '    ["en"] = new LocaleDetails',
        '    {',
        '      Name = "Vital Boost",',
        '      ShortName = "VBoost",',
        '      Description = "Heals fast"',
        '    }',
        '  },',
        `  NewId = "${csItemId}",`,
        '  NewItemName = "CSharp_Stim"',
        '};',
      ].join('\n')
    );

    const indexed = indexModDirectory(modDir);

    expect(indexed.entities.get(itemId)).toMatchObject({
      kind: 'item',
      name: 'WTT Custom Rifle',
      shortName: 'WTT-AR',
    });
    expect(indexed.locations.get(itemId)?.filePath).toBe(itemsFile);
    expect(indexed.entities.get(embeddedPresetId)?.kind).toBe('itemPreset');
    expect(indexed.entities.get(questItemId)?.name).toBe('Secret Intel Folder');
    expect(indexed.entities.get(parentNodeId)?.kind).toBe('node');
    expect(indexed.entities.get(questId)?.name).toBe('WTT Localized Quest');
    expect(indexed.entities.has(questAssortIgnored)).toBe(false);
    expect(indexed.entities.get(clothSuiteId)?.name).toBe('Tactical Jacket');
    expect(indexed.entities.get(clothOutfitId)?.kind).toBe('suit');
    expect(indexed.entities.get(clothTopId)?.kind).toBe('customization');
    expect(indexed.entities.get(clothHandsId)?.kind).toBe('customization');
    expect(indexed.entities.get(custItemId)?.kind).toBe('customization');
    expect(indexed.entities.get(hideoutGlobalId)?.kind).toBe('hideoutCustomisation');
    expect(indexed.entities.get(headId)?.name).toBe('WTT Operator Head');
    expect(indexed.entities.get(voiceId)?.name).toBe('WTT Operator Voice');
    expect(indexed.entities.get(recipeId)?.kind).toBe('hideoutRecipe');
    expect(indexed.entities.get(achievementId)?.name).toBe('WTT Master Collector');
    expect(indexed.entities.get(presetId)?.name).toBe('WTT Carbine Build');
    expect(indexed.entities.has(vanillaOverlayOnlyId)).toBe(false);
    expect(indexed.entities.get(csItemId)).toMatchObject({
      kind: 'item',
      name: 'Vital Boost',
      shortName: 'VBoost',
    });
  });

  it('exports comment-safe .sptids.jsonc deduplicating case-insensitively, preserving user edits, excluding vanilla IDs, and passing AJV schema', () => {
    const schema = JSON.parse(
      readFileSync(join(process.cwd(), 'schemas', 'sptids.v1.schema.json'), 'utf8')
    ) as Record<string, unknown>;
    const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);

    const existingIdUpper = '6920000000000000000000AA';
    const existingIdLower = existingIdUpper.toLowerCase();
    const newId = '6920000000000000000000bb';
    const vanillaId = '5447a9cd4bdc2dbd208b4567';

    const existingText = [
      '{',
      '  // keep my header comment',
      '  "schemaVersion": 1,',
      `  "${existingIdUpper}": "Hand Edited Label"`,
      '}',
      '',
    ].join('\n');

    const extracted = new Map<string, CompactEntity>([
      [
        existingIdLower,
        { id: existingIdLower, kind: 'item', name: 'Auto Name', source: 'sptids' },
      ],
      [
        newId,
        {
          id: newId,
          kind: 'item',
          name: 'Custom Sight',
          shortName: 'CSight',
          description: 'Clean reticle',
          source: 'sptids',
        },
      ],
      [
        vanillaId,
        { id: vanillaId, kind: 'item', name: 'Vanilla Shadow Attempt', source: 'sptids' },
      ],
    ]);

    const res = exportModToSptIdsJsonc({
      existingText,
      extracted,
      vanillaCatalogHasId: (id) => id === vanillaId,
    });

    expect(res.addedCount).toBe(1);
    expect(res.updatedCount).toBe(0);
    expect(res.skippedExistingCount).toBe(1);
    expect(res.skippedVanillaCount).toBe(1);
    expect(res.text).toContain('// keep my header comment');
    expect(res.text).toContain('"Hand Edited Label"');
    expect(res.text).not.toContain(vanillaId);

    const parsed = parseJsoncText(res.text, '.sptids.jsonc') as Record<string, unknown>;
    // Must not duplicate uppercase/lowercase key
    expect(Object.keys(parsed).filter((k) => k.toLowerCase() === existingIdLower)).toHaveLength(1);
    expect(validate(parsed), JSON.stringify(validate.errors)).toBe(true);
  });

  it('keeps externalCustomIds separate from vanilla catalogIds in scanWorkspace so vanillaShadow never false-fires', () => {
    const ws = makeTempDir('spt-id-lens-ext-scan-');
    const extId = '693000000000000000000001';
    const vanillaId = '5447a9cd4bdc2dbd208b4567';

    writeFileSync(
      join(ws, '.sptids.jsonc'),
      JSON.stringify({ schemaVersion: 1, [extId]: 'Local Override Label' }, null, 2)
    );
    writeFileSync(
      join(ws, 'config.jsonc'),
      JSON.stringify({ item: extId, vanilla: vanillaId }, null, 2)
    );

    const externalEntities = new Map<string, CompactEntity>([
      [extId, { id: extId, kind: 'item', name: 'External Mod Item', source: 'sptids' }],
    ]);

    const scan = scanWorkspaceFoldersForDiagnostics(
      [ws],
      { hasCatalogId: (id) => id === vanillaId },
      { externalCustomEntities: externalEntities }
    );
    expect(scan.totalDiagnostics).toBe(0);

    // Also verify indexExternalIdSources honors extraIdFiles > user/mods precedence
    const modsDir = makeTempDir('spt-id-lens-usermods-');
    const modA = join(modsDir, 'ModA');
    mkdirSync(join(modA, 'db', 'CustomItems'), { recursive: true });
    writeFileSync(
      join(modA, 'db', 'CustomItems', 'items.json'),
      JSON.stringify({
        [extId]: { itemTplToClone: vanillaId, locales: { en: { name: 'From UserMods' } } },
      })
    );
    const extraFile = join(makeTempDir('spt-id-lens-extra-'), '.sptids.jsonc');
    writeFileSync(
      extraFile,
      JSON.stringify({ schemaVersion: 1, [extId]: 'From ExtraIdFiles' })
    );

    const combined = indexExternalIdSources({
      extraIdFiles: [extraFile],
      installedModsDir: modsDir,
    });
    expect(combined.entities.get(extId)?.name).toBe('From ExtraIdFiles');
  });

  it('blocks mixed-slash UNC/device paths, skips untrusted workspace auto-discovery, ignores non-code assets in maxFiles, and parses C# verbatim/char literals', () => {
    // 1. Mixed-slash UNC / Windows device paths must be rejected before any fs call
    for (const badPath of [
      '\\/attacker\\share\\SPT',
      '/\\attacker\\share\\SPT',
      '\\/?\\UNC\\attacker\\share',
      '/\\.\\pipe\\spt',
    ]) {
      expect(isUncOrDevicePath(badPath)).toBe(true);
      expect(() => detectDataSource(badPath)).toThrow(/UNC/i);
      expect(readUtf8FileCapped(badPath, 1024)).toBeNull();
    }

    // 2. Untrusted workspace (allowWorkspaceDotEnv: false) must not auto-discover SPT_Data in workspace
    const untrustedWs = makeTempDir('spt-id-lens-untrusted-');
    mkdirSync(join(untrustedWs, 'SPT_Data', 'database', 'templates'), { recursive: true });
    writeFileSync(join(untrustedWs, 'SPT_Data', 'database', 'globals.json'), '{}');
    expect(
      discoverSptInstalls({
        workspaceFolders: [untrustedWs],
        allowWorkspaceDotEnv: false,
        skipDriveProbe: true,
        env: {},
      })
    ).toEqual([]);
    expect(
      discoverSptInstalls({
        workspaceFolders: [untrustedWs],
        allowWorkspaceDotEnv: true,
        skipDriveProbe: true,
        env: {},
      })
    ).toHaveLength(1);

    // 3. Asset files (.png) in zzz_textures/ must not exhaust maxFiles before db/ is indexed
    const modDir = makeTempDir('spt-id-lens-assets-');
    mkdirSync(join(modDir, 'zzz_textures'), { recursive: true });
    for (let i = 0; i < 40; i++) {
      writeFileSync(join(modDir, 'zzz_textures', `tex_${i}.png`), 'PNG');
    }
    const dbItemId = '694000000000000000000001';
    mkdirSync(join(modDir, 'db', 'CustomItems'), { recursive: true });
    writeFileSync(
      join(modDir, 'db', 'CustomItems', 'items.json'),
      JSON.stringify({
        [dbItemId]: {
          itemTplToClone: '5447a9cd4bdc2dbd208b4567',
          locales: { en: { name: 'DB Item Past Assets' } },
        },
      })
    );
    const indexedAssetsMod = indexModDirectory(modDir, { maxFiles: 10 });
    expect(indexedAssetsMod.entities.get(dbItemId)?.name).toBe('DB Item Past Assets');

    // 4. C# NewItemFromCloneDetails with verbatim string ending in backslash and char literals
    const csModDir = makeTempDir('spt-id-lens-cs-');
    const csItemId = '694000000000000000000002';
    writeFileSync(
      join(csModDir, 'Mod.cs'),
      [
        'var item = new NewItemFromCloneDetails {',
        '  Note = @"path\\to\\dir\\",',
        "  Quote = '\"',",
        "  Brace = '}',",
        `  NewId = "${csItemId}",`,
        '  ItemTplToClone = "5447a9cd4bdc2dbd208b4567",',
        '  Locales = new() { ["en"] = new() { Name = "Verbatim Safe Item" } }',
        '};',
      ].join('\n')
    );
    const csIndexed = indexModDirectory(csModDir);
    expect(csIndexed.entities.get(csItemId)?.name).toBe('Verbatim Safe Item');
  });

  it('indexes legacy .sptids files in mods and routes Quick Fix / export writes to sibling .sptids.jsonc without corrupting legacy files', () => {
    const ws = makeTempDir('spt-id-lens-legacy-route-');
    const legacyId = '695000000000000000000001';
    const legacyPath = join(ws, '.sptids');
    const legacyText = JSON.stringify(
      {
        [legacyId]: {
          en: {
            Name: 'Legacy Mod Gun',
            ShortName: 'LMG',
            Type: 'Item',
          },
          fr: {
            Name: 'Fusil Heritage',
            ShortName: 'FH',
          },
        },
      },
      null,
      2
    );
    writeFileSync(legacyPath, legacyText, 'utf8');

    expect(isLegacySptIdsText(legacyText)).toBe(true);
    expect(isLegacySptIdsText('{"schemaVersion": 1, "695000000000000000000001": "Flat"}')).toBe(
      false
    );

    // Mod indexer respects preferredLocale on legacy .sptids
    const modIndexed = indexModDirectory(ws, { preferredLocale: 'fr' });
    expect(modIndexed.entities.get(legacyId)?.name).toBe('Fusil Heritage');

    // resolveTargetSptIdsFile & resolveWritableSptIdsTarget route away from legacy .sptids to sibling .sptids.jsonc
    const siblingJsonc = join(ws, '.sptids.jsonc');
    expect(resolveWritableSptIdsTarget(legacyPath)).toBe(siblingJsonc);
    expect(resolveTargetSptIdsFile(ws, join(ws, 'mod.ts'), [legacyPath])).toBe(siblingJsonc);

    // Direct writes into legacy .sptids text MUST throw instead of producing corrupt hybrid JSON
    expect(() =>
      upsertSptIdsEntry(legacyText, '695000000000000000000002', 'New Custom')
    ).toThrow(/legacy \.sptids/i);
    expect(() =>
      exportModToSptIdsJsonc({
        existingText: legacyText,
        extracted: new Map<string, CompactEntity>([
          [
            '695000000000000000000002',
            { id: '695000000000000000000002', kind: 'item', name: 'New', source: 'sptids' },
          ],
        ]),
      })
    ).toThrow(/legacy \.sptids/i);
  });

  it('tracks filesScanned and enforces total installed-mod file cap even when earlier mods yield 0 custom IDs', () => {
    const modsDir = makeTempDir('spt-id-lens-cap-mods-');
    const modA = join(modsDir, '01_EmptyModA');
    const modB = join(modsDir, '02_EmptyModB');
    const modC = join(modsDir, '03_CustomModC');
    mkdirSync(modA, { recursive: true });
    mkdirSync(modB, { recursive: true });
    mkdirSync(join(modC, 'db', 'CustomItems'), { recursive: true });

    for (let i = 0; i < 5; i++) {
      writeFileSync(join(modA, `cfg_${i}.json`), JSON.stringify({ enabled: true, idx: i }), 'utf8');
      writeFileSync(join(modB, `cfg_${i}.json`), JSON.stringify({ enabled: true, idx: i }), 'utf8');
    }
    const modCItemId = '696000000000000000000001';
    writeFileSync(
      join(modC, 'db', 'CustomItems', 'items.json'),
      JSON.stringify({
        [modCItemId]: {
          itemTplToClone: '5447a9cd4bdc2dbd208b4567',
          locales: { en: { name: 'ModC Custom Rifle' } },
        },
      }),
      'utf8'
    );

    const single = indexModDirectory(modA);
    expect(single.filesLoaded).toEqual([]);
    expect(single.filesScanned).toBe(5);

    // Budget of 8 files is exhausted across ModA (5) + ModB (3), so ModC must not be scanned
    const capped = indexExternalIdSources({
      extraIdFiles: [],
      installedModsDir: modsDir,
      maxTotalInstalledModFiles: 8,
    });
    expect(capped.filesScanned).toBe(8);
    expect(capped.entities.has(modCItemId)).toBe(false);

    // Higher budget (12) reaches ModC cleanly
    const uncapped = indexExternalIdSources({
      extraIdFiles: [],
      installedModsDir: modsDir,
      maxTotalInstalledModFiles: 12,
    });
    expect(uncapped.filesScanned).toBe(11);
    expect(uncapped.entities.get(modCItemId)?.name).toBe('ModC Custom Rifle');
  });

  it('indexes C# NewItemFromCloneDetails containing raw """ string literals with braces', () => {
    const modDir = makeTempDir('spt-mod-cs-raw-');
    const customId = '696000000000000000000099';
    writeFileSync(
      join(modDir, 'CustomItems.cs'),
      [
        'var item = new NewItemFromCloneDetails {',
        '  Description = """Includes {braces} and } closing brace inside raw string""",',
        `  NewId = "${customId}",`,
        '  Name = """Raw String Carbine""",',
        '  ShortName = "RSC"',
        '};',
      ].join('\n'),
      'utf8'
    );

    const indexed = indexModDirectory(modDir);
    const entity = indexed.entities.get(customId);
    expect(entity).toBeDefined();
    expect(entity?.name).toBe('Raw String Carbine');
    expect(entity?.shortName).toBe('RSC');
    expect(entity?.description).toBe('Includes {braces} and } closing brace inside raw string');
    expect(indexed.locations.get(customId)?.line).toBe(2);
  });

  it('indexes CustomClothing.bottomId, CustomCustomization/CustomizationStorage, and generic non-WTT JSON/JSONC custom items', () => {
    const modDir = makeTempDir('spt-mod-extra-shapes-');
    const bottomSuiteId = '697000000000000000000001';
    const bottomOutfitId = '697000000000000000000002';
    const bottomId = '697000000000000000000003';
    const storageNamedId = '697000000000000000000004';
    const storageBareId = '697000000000000000000005';
    const storageSharedId = '697000000000000000000006';
    const genericCloneId = '697000000000000000000007';
    const genericBareId = '697000000000000000000008';

    mkdirSync(join(modDir, 'db', 'CustomClothing'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomCustomization', 'Customization'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomCustomization', 'CustomizationStorage'), { recursive: true });
    mkdirSync(join(modDir, 'db', 'CustomLocales'), { recursive: true });
    mkdirSync(join(modDir, 'config'), { recursive: true });

    writeFileSync(
      join(modDir, 'db', 'CustomLocales', 'en.json'),
      JSON.stringify({
        [`${storageNamedId} Name`]: 'Named Storage Patch',
        [`${genericCloneId} Name`]: 'Generic Localized Rifle',
      }),
      'utf8'
    );

    writeFileSync(
      join(modDir, 'db', 'CustomClothing', 'bottoms.json'),
      JSON.stringify([
        {
          type: 'bottom',
          suiteId: bottomSuiteId,
          outfitId: bottomOutfitId,
          bottomId,
          locales: { en: { name: 'Tactical Pants' } },
        },
      ]),
      'utf8'
    );

    writeFileSync(
      join(modDir, 'db', 'CustomCustomization', 'Customization', 'primary.json'),
      JSON.stringify({
        [storageSharedId]: { _id: storageSharedId, _name: 'Primary_Customization_Name' },
      }),
      'utf8'
    );
    writeFileSync(
      join(modDir, 'db', 'CustomCustomization', 'CustomizationStorage', 'storage.json'),
      JSON.stringify([
        { id: storageNamedId },
        { _id: storageBareId },
        { id: storageSharedId },
      ]),
      'utf8'
    );

    const genericFile = join(modDir, 'config', 'custom_gear.jsonc');
    writeFileSync(
      genericFile,
      [
        '{',
        '  // Non-WTT custom item definitions',
        `  "${genericCloneId}": { "itemTplToClone": "5447a9cd4bdc2dbd208b4567" },`,
        `  "fallback": { "_id": "${genericBareId}" }`,
        '}',
      ].join('\n'),
      'utf8'
    );

    const indexed = indexModDirectory(modDir);

    expect(indexed.entities.get(bottomSuiteId)).toMatchObject({
      kind: 'customization',
      name: 'Tactical Pants',
    });
    expect(indexed.entities.get(bottomOutfitId)).toMatchObject({
      kind: 'suit',
      name: 'Tactical Pants (outfit)',
      parentId: bottomSuiteId,
    });
    expect(indexed.entities.get(bottomId)).toMatchObject({
      kind: 'customization',
      name: 'Tactical Pants (bottom)',
      parentId: bottomSuiteId,
    });

    expect(indexed.entities.get(storageNamedId)).toMatchObject({
      kind: 'customization',
      name: 'Named Storage Patch',
    });
    expect(indexed.entities.get(storageBareId)).toMatchObject({
      kind: 'customization',
      name: storageBareId,
    });
    // CustomizationStorage uses overwrite=false so primary Customization metadata is preserved
    expect(indexed.entities.get(storageSharedId)).toMatchObject({
      kind: 'customization',
      name: 'Primary_Customization_Name',
    });

    expect(indexed.entities.get(genericCloneId)).toMatchObject({
      kind: 'custom',
      name: 'Generic Localized Rifle',
      source: 'sptids',
    });
    expect(indexed.locations.get(genericCloneId)).toMatchObject({
      filePath: genericFile,
      line: 2,
    });
    expect(indexed.entities.get(genericBareId)).toMatchObject({
      kind: 'custom',
      name: `Custom ID ${genericBareId.slice(0, 8)}`,
      source: 'sptids',
    });
    expect(indexed.locations.get(genericBareId)).toMatchObject({
      filePath: genericFile,
      line: 3,
    });
  });

  it('resolves relative extraIdFiles, directory extraIdFiles, and emits missing-path warnings in indexExternalIdSources', () => {
    const ws = makeTempDir('spt-ext-ws-');
    const externalModDir = makeTempDir('spt-ext-dir-');
    const relFileId = '698000000000000000000001';
    const dirModItemId = '698000000000000000000002';
    const sharedOverrideId = '698000000000000000000003';

    const relDir = join(ws, 'shared');
    mkdirSync(relDir, { recursive: true });
    writeFileSync(
      join(relDir, 'extra.sptids.jsonc'),
      JSON.stringify({
        schemaVersion: 1,
        [relFileId]: 'Relative Extra File Item',
        [sharedOverrideId]: 'Overridden By Later Relative File',
      }),
      'utf8'
    );

    mkdirSync(join(externalModDir, 'db', 'CustomItems'), { recursive: true });
    writeFileSync(
      join(externalModDir, 'db', 'CustomItems', 'items.json'),
      JSON.stringify({
        [dirModItemId]: {
          itemTplToClone: '5447a9cd4bdc2dbd208b4567',
          locales: { en: { name: 'Directory Extra Mod Item' } },
        },
        [sharedOverrideId]: {
          itemTplToClone: '5447a9cd4bdc2dbd208b4567',
          locales: { en: { name: 'Earlier Directory Entry' } },
        },
      }),
      'utf8'
    );

    const missingFile = join(ws, 'does-not-exist.sptids.jsonc');
    const missingModsDir = join(ws, 'missing-user-mods');

    const result = indexExternalIdSources({
      workspaceFolders: [ws],
      installedModsDir: missingModsDir,
      extraIdFiles: [externalModDir, 'shared/extra.sptids.jsonc', missingFile],
    });

    expect(result.entities.get(dirModItemId)?.name).toBe('Directory Extra Mod Item');
    expect(result.entities.get(relFileId)?.name).toBe('Relative Extra File Item');
    // Later extraIdFiles entry overrides earlier directory entry
    expect(result.entities.get(sharedOverrideId)?.name).toBe('Overridden By Later Relative File');
    expect(result.filesScanned).toBe(2);
    expect(
      result.warnings.some((w) => /Skipped installed mods directory/i.test(w))
    ).toBe(true);
    expect(
      result.warnings.some(
        (w) => w.includes('does-not-exist.sptids.jsonc') && /missing/i.test(w)
      )
    ).toBe(true);
  });
});
