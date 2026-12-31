import {
  cpSync,
  mkdirSync,
  readdirSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { createTempDirTracker } from './helpers.js';
import {
  computeLiveSptFingerprint,
  readCachedIndex,
  writeCachedIndex,
} from '../src/core/cache.js';
import {
  CompactIndex,
  encodeCommandUri,
  extractMongoIdAtColumn,
  formatHoverMarkdown,
} from '../src/core/compactIndex.js';
import { loadIndex } from '../src/core/indexFacade.js';
import { parseJsoncText } from '../src/core/json.js';
import {
  detectDataSource,
  discoverSptInstalls,
  discoverSptInstallsDetailed,
  formatInstallLabel,
  formatLocaleDisplayName,
  resolveSptDataPaths,
  selectAutoDetectedInstall,
} from '../src/core/paths.js';
import {
  buildRawEntityUriString,
  extractRawEntity,
  formatRawEntityDocument,
  parseRawEntityUriParts,
  RAW_ENTITY_AUTHORITY,
  SNAPSHOT_PRUNED_BANNER,
} from '../src/core/rawEntityExtractor.js';
import { loadFromSnapshot, SnapshotLoadError } from '../src/core/snapshotLoader.js';
import { loadFromSptData } from '../src/core/sptLoader.js';
import {
  CMD_OPEN_RAW_JSON,
  INTERNAL_CMD_COPY_ID,
} from '../src/vscode/commands.js';
import {
  handleWorkerRequest,
  resetWorkerCatalogCacheForTest,
} from '../src/worker/indexer.worker.js';

const FIXTURE_SPT50 = resolve(process.cwd(), 'tests', 'fixtures', 'spt50');
const makeTempDir = createTempDirTracker();

describe('SPT_Data path resolution & auto-discovery', () => {
  it('resolves SPT 3.11, 4.x, 5.0, SPT/SPT_Data, and direct database/ layouts', () => {
    const base = makeTempDir('spt-layouts-');
    const layouts = [
      '',
      'Server',
      'SPT_Data',
      join('SPT_Data', 'Server'),
      join('SPT', 'SPT_Data'),
      join('SPT', 'SPT_Runtime', 'SPT_Data'),
      join('SPT_Runtime', 'SPT_Data'),
      join('SPT_Runtime', 'SPT_Data', 'Server'),
      join('Aki_Data', 'Server'),
      'Aki_Data',
    ];

    for (const [idx, sub] of layouts.entries()) {
      const root = join(base, `layout_${idx}`);
      const dbDir = join(root, sub, 'database', 'templates');
      mkdirSync(dbDir, { recursive: true });
      const resolved = resolveSptDataPaths(root);
      expect(resolved, `failed for layout "${sub}"`).not.toBeNull();
      expect(resolved?.databaseDir).toBe(join(root, sub, 'database'));
    }

    // Direct `database/` directory fallback and one-level-deep child (`database/templates`)
    const directDb = join(base, 'direct_root', 'database');
    mkdirSync(join(directDb, 'templates'), { recursive: true });
    const resolvedDirect = resolveSptDataPaths(directDb);
    expect(resolvedDirect).not.toBeNull();
    expect(resolvedDirect?.databaseDir).toBe(directDb);
    expect(resolvedDirect?.dataRoot).toBe(join(base, 'direct_root'));

    const resolvedChild = resolveSptDataPaths(join(directDb, 'templates'));
    expect(resolvedChild).not.toBeNull();
    expect(resolvedChild?.databaseDir).toBe(directDb);
    expect(resolvedChild?.dataRoot).toBe(join(base, 'direct_root'));
  });

  it('discovers SPT installs via env, workspace .env, parent walk, and shallow drive probe with deduplication', () => {
    const sandbox = makeTempDir('spt-discover-');
    const envInstall = join(sandbox, 'env_spt', 'SPT_Data');
    mkdirSync(join(envInstall, 'database'), { recursive: true });

    const wsRoot = join(sandbox, 'workspace', 'user', 'mods', 'my-mod');
    mkdirSync(wsRoot, { recursive: true });
    const parentInstall = join(sandbox, 'workspace', 'SPT_Data');
    mkdirSync(join(parentInstall, 'database'), { recursive: true });

    const driveFake = join(sandbox, 'fake_drive');
    mkdirSync(join(driveFake, 'SPT_50', 'SPT_Data', 'database'), { recursive: true });
    mkdirSync(join(driveFake, 'Games', 'SPT_40', 'SPT_Runtime', 'SPT_Data', 'database'), {
      recursive: true,
    });
    // Non-SPT dir should not be probed
    mkdirSync(join(driveFake, 'OtherGame', 'SPT_Data', 'database'), { recursive: true });

    writeFileSync(join(wsRoot, '.env'), `SPT_DATA_DIR="${envInstall}"\n`, 'utf8');

    const found = discoverSptInstalls({
      workspaceFolders: [wsRoot],
      env: { SPT_DATA_DIR: envInstall },
      driveRoots: [driveFake],
    });

    expect(found).toHaveLength(4);
    expect(found[0]).toBe(envInstall);
    expect(found).toContain(parentInstall);
    expect(found).toContain(join(driveFake, 'SPT_50', 'SPT_Data'));
    expect(found).toContain(join(driveFake, 'Games', 'SPT_40', 'SPT_Runtime', 'SPT_Data'));
  });

  it('distinguishes explicit env/.env matches, stale explicit paths, and drive probes while formatting distinguishing install labels', () => {
    const sandbox = makeTempDir('spt-discover-detailed-');
    const envInstall = join(sandbox, 'SPT_5.0.1', 'SPT_Runtime', 'SPT_Data');
    mkdirSync(join(envInstall, 'database'), { recursive: true });

    const driveFake = join(sandbox, 'drive');
    const driveInstall = join(driveFake, 'SPT_4.0', 'SPT', 'SPT_Data');
    mkdirSync(join(driveInstall, 'database'), { recursive: true });

    const wsRoot = join(sandbox, 'ws');
    mkdirSync(wsRoot, { recursive: true });
    const missingDotEnvPath = join(sandbox, 'deleted_spt_311');
    writeFileSync(join(wsRoot, '.env'), `SPT_DATA_DIR="${missingDotEnvPath}"\n`, 'utf8');

    // Valid env SPT_DATA_DIR + stale workspace .env + drive-probe install
    const report = discoverSptInstallsDetailed({
      workspaceFolders: [wsRoot],
      env: { SPT_DATA_DIR: envInstall },
      driveRoots: [driveFake],
      allowWorkspaceDotEnv: true,
    });

    expect(report.explicitMatches).toEqual([{ dataRoot: envInstall, origin: 'env' }]);
    expect(report.staleExplicitPaths).toEqual([
      {
        rawValue: missingDotEnvPath,
        resolvedPath: missingDotEnvPath,
        origin: 'dotenv',
      },
    ]);
    expect(report.installs.map((i) => i.origin)).toEqual(['env', 'drive-probe']);

    // Stale env SPT_DATA_DIR + untrusted workspace (skips .env)
    const missingEnvPath = join(sandbox, 'missing_env_spt');
    const staleEnvReport = discoverSptInstallsDetailed({
      workspaceFolders: [wsRoot],
      env: { SPT_DATA_DIR: missingEnvPath },
      driveRoots: [driveFake],
      allowWorkspaceDotEnv: false,
    });
    expect(staleEnvReport.explicitMatches).toEqual([]);
    expect(staleEnvReport.staleExplicitPaths).toEqual([
      {
        rawValue: missingEnvPath,
        resolvedPath: missingEnvPath,
        origin: 'env',
      },
    ]);
    expect(staleEnvReport.installs).toEqual([{ dataRoot: driveInstall, origin: 'drive-probe' }]);

    // Distinguishing install labels across SPT 3.x / 4.x / 5.x and snapshots
    expect(formatInstallLabel('C:\\Games\\SPT_5.0.1\\SPT_Runtime\\SPT_Data')).toBe('SPT_5.0.1');
    expect(formatInstallLabel('C:\\Games\\SPT_4.0\\SPT\\SPT_Data')).toBe('SPT_4.0');
    expect(formatInstallLabel('C:\\SPT_3.11\\Aki_Data\\Server\\database')).toBe('SPT_3.11');
    expect(formatInstallLabel('C:\\SPT\\SPT_Data')).toBe('SPT');
    expect(formatInstallLabel('D:\\Games\\SPT\\SPT_Data')).toBe('SPT');
    expect(formatInstallLabel('C:\\snapshots\\spt-5.0.1.json.gz')).toBe('spt-5.0.1.json.gz');
  });

  it('probes local home directories for SPT installs while rejecting UNC and device homeDir paths', () => {
    const fakeHome = makeTempDir('spt-fake-home-');
    const homeInstall = join(fakeHome, 'Desktop', 'SPT_Home', 'SPT_Data');
    mkdirSync(join(homeInstall, 'database'), { recursive: true });

    const localReport = discoverSptInstallsDetailed({
      driveRoots: [],
      homeDir: fakeHome,
      env: {},
    });
    expect(localReport.installs).toEqual([{ dataRoot: homeInstall, origin: 'drive-probe' }]);

    const uncReport = discoverSptInstallsDetailed({
      driveRoots: [],
      homeDir: '\\\\unc-host\\share\\user',
      env: {},
    });
    expect(uncReport.installs).toEqual([]);

    // On Windows, \\?\<real-path> is readable on disk unless blocked by isUncOrDevicePath
    const deviceReport = discoverSptInstallsDetailed({
      driveRoots: [],
      homeDir: `\\\\?\\${fakeHome}`,
      env: {},
    });
    expect(deviceReport.installs).toEqual([]);
  });

  it('prioritizes explicit env/.env, then a unique workspace-parent install over sibling drive-probe installs', () => {
    const sandbox = makeTempDir('spt-autodetect-priority-');
    const spt50Data = join(sandbox, 'SPT_5.0', 'SPT_Runtime', 'SPT_Data');
    const modDirInside50 = join(sandbox, 'SPT_5.0', 'SPT_Runtime', 'user', 'mods', 'MyMod');
    mkdirSync(join(spt50Data, 'database'), { recursive: true });
    mkdirSync(modDirInside50, { recursive: true });

    const driveFake = join(sandbox, 'drive');
    const spt40Data = join(driveFake, 'SPT_4.0', 'SPT', 'SPT_Data');
    const spt311Data = join(driveFake, 'SPT_3.11', 'Aki_Data', 'Server');
    mkdirSync(join(spt40Data, 'database'), { recursive: true });
    mkdirSync(join(spt311Data, 'database'), { recursive: true });

    // Workspace sits inside SPT_5.0 while another drive install exists -> picks SPT_5.0 automatically
    const wsParentReport = discoverSptInstallsDetailed({
      workspaceFolders: [modDirInside50],
      driveRoots: [driveFake],
      env: {},
      allowWorkspaceDotEnv: true,
    });
    expect(wsParentReport.installs.length).toBeGreaterThanOrEqual(2);
    expect(selectAutoDetectedInstall(wsParentReport)).toEqual({
      kind: 'selected',
      install: { dataRoot: spt50Data, origin: 'workspace-parent' },
      reason: 'workspace-parent',
    });

    // External workspace outside all installs with 2+ drive installs -> stays ambiguous
    const externalWs = join(sandbox, 'dev', 'my-mod');
    mkdirSync(externalWs, { recursive: true });
    const ambiguousReport = discoverSptInstallsDetailed({
      workspaceFolders: [externalWs],
      driveRoots: [driveFake],
      env: {},
      allowWorkspaceDotEnv: true,
    });
    const ambiguousRes = selectAutoDetectedInstall(ambiguousReport);
    expect(ambiguousRes.kind).toBe('ambiguous');
    if (ambiguousRes.kind === 'ambiguous') {
      expect(ambiguousRes.installs.length).toBe(2);
    }

    // Multi-root workspace spanning two different SPT installs -> stays ambiguous (2 workspace-parent roots)
    const modDirInside40 = join(driveFake, 'SPT_4.0', 'SPT', 'user', 'mods', 'OtherMod');
    mkdirSync(modDirInside40, { recursive: true });
    const multiRootReport = discoverSptInstallsDetailed({
      workspaceFolders: [modDirInside50, modDirInside40],
      driveRoots: [driveFake],
      env: {},
      allowWorkspaceDotEnv: true,
    });
    expect(selectAutoDetectedInstall(multiRootReport).kind).toBe('ambiguous');

    // Explicit SPT_DATA_DIR still wins over workspace-parent
    const explicitReport = discoverSptInstallsDetailed({
      workspaceFolders: [modDirInside50],
      driveRoots: [driveFake],
      env: { SPT_DATA_DIR: spt40Data },
      allowWorkspaceDotEnv: true,
    });
    expect(selectAutoDetectedInstall(explicitReport)).toEqual({
      kind: 'selected',
      install: { dataRoot: spt40Data, origin: 'env' },
      reason: 'explicit',
    });

    // Zero installs -> none
    const emptyReport = discoverSptInstallsDetailed({
      workspaceFolders: [externalWs],
      driveRoots: [],
      skipDriveProbe: true,
      env: {},
    });
    expect(selectAutoDetectedInstall(emptyReport)).toEqual({ kind: 'none' });
  });
});

describe('Live SPT_Data loader (all 16+ domains, achievements, BOM/JSONC, 1-locale lazy load)', () => {
  it('indexes all 16 catalog domains + achievements, skips giant/corrupt files, and lazy-loads 1 locale', () => {
    const source = detectDataSource(FIXTURE_SPT50);
    expect(source.kind).toBe('spt-data');
    const resolved = resolveSptDataPaths(FIXTURE_SPT50);
    expect(resolved).not.toBeNull();
    if (!resolved) {
      return;
    }

    const payload = loadFromSptData(source, resolved, 'en');
    // de.json, assort.json, looseLoot.json, dialogue.json are intentionally corrupt and MUST NOT be read
    expect(payload.summary.warnings).toEqual([]);
    expect(payload.summary.locale).toBe('en');
    expect(payload.summary.availableLocales).toEqual(['de', 'en', 'fr']);

    const index = new CompactIndex(payload);

    // Priority 7: Items & Nodes
    expect(index.get('100000000000000000000001')?.kind).toBe('node');
    const rifle = index.get('100000000000000000000002');
    expect(rifle?.kind).toBe('item');
    expect(rifle?.name).toBe('Test Carbines Mk1');
    expect(rifle?.shortName).toBe('Mk1');
    expect(rifle?.description).toBe('Clean-room synthetic test carbine.');
    expect(rifle?.parentName).toBe('Rifle Node');
    expect(rifle?.meta?.['Handbook']).toBe('42,000 ₽');
    expect(rifle?.meta?.['Flea']).toBe('58,500 ₽');
    expect(rifle?.meta?.['Size']).toBe('4×2');

    // Priority 1a & 1c: Slots & Prototypes
    expect(index.get('100000000000000000000003')?.kind).toBe('itemSlot');
    expect(index.get('100000000000000000000004')?.kind).toBe('itemPrototype');
    expect(index.get('100000000000000000000005')?.kind).toBe('itemPrototype');
    expect(index.get('300000000000000000000003')?.kind).toBe('itemPrototype');

    // Handbook category
    expect(index.get('200000000000000000000001')?.kind).toBe('handbookCategory');
    expect(index.get('200000000000000000000001')?.name).toBe('Synthetic Weapons');

    // Customization & CustomizationNode
    expect(index.get('300000000000000000000001')?.kind).toBe('customizationNode');
    expect(index.get('300000000000000000000002')?.kind).toBe('customization');
    expect(index.get('300000000000000000000002')?.name).toBe('Field Jacket');

    // Quest, StoryChapter, QuestCondition (nested counter), QuestVariable (cond & reward)
    expect(index.get('400000000000000000000001')?.kind).toBe('quest');
    expect(index.get('400000000000000000000001')?.name).toBe('Opening Test Task');
    expect(index.get('400000000000000000000001')?.meta?.['Trader']).toBe('Quartermaster');
    expect(index.get('400000000000000000000002')?.kind).toBe('questCondition');
    expect(index.get('400000000000000000000003')?.kind).toBe('questVariable');
    expect(index.get('400000000000000000000004')?.kind).toBe('questCondition');
    expect(index.get('400000000000000000000005')?.kind).toBe('questCondition');
    expect(index.get('400000000000000000000006')?.kind).toBe('questVariable');
    expect(index.get('410000000000000000000001')?.kind).toBe('storyChapter');

    // Achievements + achievement condition
    expect(index.get('420000000000000000000001')?.kind).toBe('achievement');
    expect(index.get('420000000000000000000001')?.name).toBe('First Victory');
    expect(index.get('420000000000000000000002')?.kind).toBe('questCondition');

    // Trader & Suits
    expect(index.get('500000000000000000000001')?.kind).toBe('trader');
    expect(index.get('500000000000000000000001')?.name).toBe('Quartermaster');
    expect(index.get('510000000000000000000001')?.kind).toBe('suit');
    expect(index.get('510000000000000000000002')?.kind).toBe('suit');

    // Location
    expect(index.get('600000000000000000000001')?.kind).toBe('location');
    expect(index.get('600000000000000000000001')?.name).toBe('Alpha Sector');

    // Hideout areas, production recipes, scav recipes, customisation
    expect(index.get('700000000000000000000001')?.kind).toBe('hideoutArea');
    expect(index.get('700000000000000000000001')?.name).toBe('Workbench');
    expect(index.get('710000000000000000000001')?.kind).toBe('hideoutRecipe');
    expect(index.get('720000000000000000000001')?.kind).toBe('hideoutRecipe');
    expect(index.get('730000000000000000000001')?.kind).toBe('hideoutCustomisation');
    expect(index.get('730000000000000000000002')?.kind).toBe('hideoutCustomisation');

    // Globals ItemPresets
    expect(index.get('800000000000000000000001')?.kind).toBe('itemPreset');
    expect(index.get('800000000000000000000001')?.name).toBe('Mk1 Factory Preset');

    // Configs (includes real blacklist/preset key, EXCLUDES ephemeral customItemGlobalPresets instance _id/parentId)
    expect(index.get('900000000000000000000001')?.kind).toBe('config');
    expect(index.get('900000000000000000000002')?.kind).toBe('config');
    expect(index.hasCatalogId('999999999999999999999991')).toBe(false);
    expect(index.hasCatalogId('999999999999999999999992')).toBe(false);

    // Switch to French locale: reads fr.json only (never corrupt de.json)
    const frPayload = loadFromSptData(source, resolved, 'fr');
    expect(frPayload.summary.warnings).toEqual([]);
    expect(frPayload.summary.locale).toBe('fr');
    const frIndex = new CompactIndex(frPayload);
    expect(frIndex.get('100000000000000000000002')?.name).toBe('Carabine de Test Mk1');
    expect(frIndex.get('100000000000000000000002')?.shortName).toBe('Mk1-FR');

    // Non-tautology guard: explicitly loading corrupt de.json MUST fail JSONC parsing and warn
    const dePayload = loadFromSptData(source, resolved, 'de');
    expect(dePayload.summary.warnings.some((w) => w.includes('de.json'))).toBe(true);
  });

  it('rejects malformed or truncated JSONC in parseJsoncText and refuses to cache truncated items.json', async () => {
    expect(() => parseJsoncText('{ CORRUPT ON PURPOSE', 'corrupt.json')).toThrow(
      /Failed to parse JSONC/
    );
    expect(() =>
      parseJsoncText('{"100000000000000000000002": { "_id": "100000000000000000000002"', 'trunc.json')
    ).toThrow(/Failed to parse JSONC/);
    expect(() => parseJsoncText('{"ok": true} trailing', 'trailing.json')).toThrow(
      /Failed to parse JSONC/
    );
    expect(parseJsoncText('{\n  // valid comment\n  "ok": true,\n}\n', 'valid.jsonc')).toEqual({
      ok: true,
    });

    const dir = makeTempDir('spt-trunc-src-');
    const cacheDir = makeTempDir('spt-trunc-cache-');
    cpSync(FIXTURE_SPT50, dir, { recursive: true });
    const itemsPath = join(dir, 'SPT_Data', 'database', 'templates', 'items.json');
    writeFileSync(
      itemsPath,
      '{"100000000000000000000002": { "_id": "100000000000000000000002", "_type": "Item"',
      'utf8'
    );

    const res = await handleWorkerRequest({
      type: 'load',
      requestId: 10,
      sourcePath: dir,
      locale: 'en',
      cacheDir,
    });
    expect(res.type).toBe('error');
    expect(readdirSync(cacheDir)).toEqual([]);
  });

  it('strips UTF-8 BOM from SPT_Data JSONC files cleanly', () => {
    const dir = makeTempDir('spt-bom-');
    cpSync(FIXTURE_SPT50, dir, { recursive: true });
    const itemsPath = join(dir, 'SPT_Data', 'database', 'templates', 'items.json');
    const bomPayload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(
        `{\n  // BOM + comment\n  "aaaaaaaaaaaaaaaaaaaaaaaa": { "_id": "aaaaaaaaaaaaaaaaaaaaaaaa", "_name": "BomItem", "_type": "Item", "_props": {}, },\n}\n`,
        'utf8'
      ),
    ]);
    writeFileSync(itemsPath, bomPayload);

    const source = detectDataSource(dir);
    const resolved = resolveSptDataPaths(dir);
    expect(resolved).not.toBeNull();
    if (!resolved) {
      return;
    }
    const loaded = loadFromSptData(source, resolved, 'en');
    const index = new CompactIndex(loaded);
    expect(index.get('aaaaaaaaaaaaaaaaaaaaaaaa')?.name).toBe('BomItem');
  });

  it('indexes SPT 3.x _parent/_props quest conditions, nested counters, and GlobalVariableValue targets', () => {
    const dir = makeTempDir('spt-3x-quests-');
    cpSync(FIXTURE_SPT50, dir, { recursive: true });
    const questsPath = join(dir, 'SPT_Data', 'database', 'templates', 'quests.json');
    writeFileSync(
      questsPath,
      JSON.stringify({
        '440000000000000000000001': {
          _id: '440000000000000000000001',
          QuestName: 'Legacy 3.x Quest',
          conditions: {
            AvailableForStart: [
              {
                _parent: 'GlobalVariableValue',
                _props: {
                  id: '440000000000000000000002',
                  target: '440000000000000000000003',
                },
              },
            ],
            AvailableForFinish: [
              {
                _parent: 'CounterCreator',
                _props: {
                  id: '440000000000000000000004',
                  counter: {
                    conditions: [
                      {
                        _parent: 'Kills',
                        _props: { id: '440000000000000000000005' },
                      },
                    ],
                  },
                },
              },
            ],
          },
          rewards: {
            Success: [
              {
                type: 'Achievement',
                target: '440000000000000000000006',
              },
            ],
          },
        },
      }),
      'utf8'
    );

    const source = detectDataSource(dir);
    const resolved = resolveSptDataPaths(dir);
    expect(resolved).not.toBeNull();
    if (!resolved) {
      return;
    }
    const index = new CompactIndex(loadFromSptData(source, resolved, 'en'));
    expect(index.get('440000000000000000000001')?.kind).toBe('quest');
    expect(index.get('440000000000000000000002')?.kind).toBe('questCondition');
    expect(index.get('440000000000000000000003')?.kind).toBe('questVariable');
    expect(index.get('440000000000000000000004')?.kind).toBe('questCondition');
    expect(index.get('440000000000000000000005')?.kind).toBe('questCondition');
    expect(index.get('440000000000000000000006')?.kind).toBe('achievement');
  });
});

describe('Snapshot (.json.gz) loader', () => {
  function writeGzJson(dir: string, filename: string, obj: unknown): string {
    const p = join(dir, filename);
    writeFileSync(p, gzipSync(Buffer.from(JSON.stringify(obj), 'utf8')));
    return p;
  }

  function makeMinimalV2Snapshot(includeCustomization: 'present' | 'omitted' | 'null'): Record<string, unknown> {
    const base: Record<string, unknown> = {
      schemaVersion: 2,
      locales: {
        '100000000000000000000002 Name': 'Snap Rifle',
        '100000000000000000000002 ShortName': 'SR',
        '300000000000000000000002 Name': 'Snap Coat',
        '400000000000000000000001 name': 'Snap Quest',
        '500000000000000000000001 Nickname': 'Snap Trader',
        '600000000000000000000001 Name': 'Snap Map',
        hideout_area_10_name: 'Workbench',
      },
      items: {
        '100000000000000000000002': {
          id: '100000000000000000000002',
          name: 'Snap_Rifle',
          type: 'Item',
          protoId: '100000000000000000000004',
          width: 3,
          height: 1,
          grids: [],
          props: {
            Slots: [{ _id: '100000000000000000000003', _name: 'mod_scope' }],
          },
        },
      },
      economy: {
        handbookCategories: { '200000000000000000000001': { id: '200000000000000000000001' } },
        handbookItems: {
          '100000000000000000000002': {
            id: '100000000000000000000002',
            parentId: '200000000000000000000001',
            price: 12000,
          },
        },
        fleaPrices: { '100000000000000000000002': 19500 },
      },
      configs: { 'item.json': { blacklist: ['900000000000000000000001'] } },
      locations: {
        zone_a: {
          mapKey: 'zone_a',
          base: { baseId: '600000000000000000000001', id: 'zone_a', rawName: 'Zone A' },
        },
      },
      quests: {
        '400000000000000000000001': {
          id: '400000000000000000000001',
          rawQuestName: 'Snap Quest',
          nameLocaleKey: '400000000000000000000001 name',
          traderId: '500000000000000000000001',
          storyChapterId: '410000000000000000000001',
          conditions: {
            availableForStart: [
              {
                id: '400000000000000000000002',
                conditionType: 'GlobalVariableValue',
                targets: ['400000000000000000000003'],
                counterConditions: [],
                visibilityConditions: [],
              },
            ],
            availableForFinish: [],
            fail: [],
            autoStart: [],
          },
          rewards: { started: [], success: [], fail: [] },
        },
      },
      traders: {
        '500000000000000000000001': {
          id: '500000000000000000000001',
          base: { nickname: 'Snap Trader', currency: 'RUB' },
          offers: [],
          suits: [{ id: '510000000000000000000002', suiteId: '510000000000000000000001' }],
          services: [],
        },
      },
      hideout: {
        settings: {},
        areas: { '700000000000000000000001': { id: '700000000000000000000001', type: 10 } },
        recipes: {
          '710000000000000000000001': {
            id: '710000000000000000000001',
            areaType: 10,
            endProduct: '100000000000000000000002',
          },
        },
        scavRecipes: { '720000000000000000000001': { id: '720000000000000000000001' } },
        customisationGlobals: {
          '730000000000000000000001': { id: '730000000000000000000001', systemName: 'Poster' },
        },
        customisationSlots: {},
      },
      globals: {
        config: {},
        mastering: {},
        itemPresets: {
          '800000000000000000000001': {
            id: '800000000000000000000001',
            name: 'Snap Preset',
            rootTpl: '100000000000000000000002',
          },
        },
      },
      bots: { core: {}, types: {} },
    };

    if (includeCustomization === 'present') {
      base['customization'] = {
        '300000000000000000000002': {
          id: '300000000000000000000002',
          name: 'Snap_Coat',
          type: 'Item',
          props: {},
        },
      };
    } else if (includeCustomization === 'null') {
      base['customization'] = null;
    }

    return base;
  }

  it('rejects non-gzip files and schemaVersion 1 with upgrade guidance', async () => {
    const dir = makeTempDir('spt-snap-err-');
    const plainJson = join(dir, 'plain.json.gz');
    writeFileSync(plainJson, '{"schemaVersion":2}', 'utf8');
    expect(() => detectDataSource(plainJson)).toThrow(/0x1F 0x8B/);

    const v1Path = writeGzJson(dir, 'v1.json.gz', { schemaVersion: 1, locales: {}, items: {} });
    const v1Source = detectDataSource(v1Path);
    await expect(loadFromSnapshot(v1Source, 'en')).rejects.toMatchObject({
      code: 'SNAPSHOT_V1_UNSUPPORTED',
    });
    await expect(loadFromSnapshot(v1Source, 'en')).rejects.toThrow(/spt-data-diff snapshot/);
  });

  it('enforces inflated byte cap against zip-bomb snapshots', async () => {
    const dir = makeTempDir('spt-snap-cap-');
    const bigPayload = { schemaVersion: 2, pad: 'A'.repeat(200_000) };
    const p = writeGzJson(dir, 'big.json.gz', bigPayload);
    const source = detectDataSource(p);
    await expect(loadFromSnapshot(source, 'en', 32_768)).rejects.toBeInstanceOf(SnapshotLoadError);
    await expect(loadFromSnapshot(source, 'en', 32_768)).rejects.toMatchObject({
      code: 'SNAPSHOT_TOO_LARGE',
    });
  });

  it('accepts v2 snapshots with, without, or null customization and warns on non-en locale', async () => {
    const dir = makeTempDir('spt-snap-v2-');

    for (const mode of ['present', 'omitted', 'null'] as const) {
      const p = writeGzJson(dir, `snap_${mode}.json.gz`, makeMinimalV2Snapshot(mode));
      const source = detectDataSource(p);
      const loaded = await loadFromSnapshot(source, mode === 'omitted' ? 'fr' : 'en');
      expect(loaded.summary.source.snapshotSchemaVersion).toBe(2);
      expect(loaded.summary.locale).toBe('en');
      expect(loaded.summary.availableLocales).toEqual(['en']);

      const index = new CompactIndex(loaded);
      expect(index.get('100000000000000000000002')?.name).toBe('Snap Rifle');
      expect(index.get('100000000000000000000003')?.kind).toBe('itemSlot');
      expect(index.get('100000000000000000000004')?.kind).toBe('itemPrototype');
      expect(index.get('400000000000000000000001')?.name).toBe('Snap Quest');
      expect(index.get('400000000000000000000003')?.kind).toBe('questVariable');
      expect(index.get('710000000000000000000001')?.kind).toBe('hideoutRecipe');
      expect(index.get('800000000000000000000001')?.kind).toBe('itemPreset');
      expect(index.get('900000000000000000000001')?.kind).toBe('config');

      if (mode === 'present') {
        expect(index.get('300000000000000000000002')?.name).toBe('Snap Coat');
      } else {
        expect(index.get('300000000000000000000002')).toBeUndefined();
      }
      if (mode === 'omitted') {
        expect(loaded.summary.warnings.some((w) => w.includes('English display names only'))).toBe(true);
      }
    }
  });

  it('keeps non-en snapshot locale warnings outside the cached en payload without duplicating or leaking', async () => {
    const dir = makeTempDir('spt-snap-cache-warn-');
    const cacheDir = makeTempDir('spt-snap-cache-store-');
    const snapPath = writeGzJson(dir, 'snap.json.gz', makeMinimalV2Snapshot('present'));

    // Cold load requesting French: 1 French warning, clean en cache written
    const frCold = await handleWorkerRequest({
      type: 'load',
      requestId: 101,
      sourcePath: snapPath,
      locale: 'fr',
      cacheDir,
    });
    expect(frCold.type).toBe('loaded');
    if (frCold.type !== 'loaded') {
      return;
    }
    expect(frCold.payload.summary.fromCache).toBe(false);
    expect(frCold.payload.summary.warnings).toHaveLength(1);
    expect(frCold.payload.summary.warnings[0]).toContain('requested "fr"');

    // Warm cache hit requesting French again: still exactly 1 French warning (no duplicate)
    const frWarm = await handleWorkerRequest({
      type: 'load',
      requestId: 102,
      sourcePath: snapPath,
      locale: 'fr',
      cacheDir,
    });
    expect(frWarm.type).toBe('loaded');
    if (frWarm.type !== 'loaded') {
      return;
    }
    expect(frWarm.payload.summary.fromCache).toBe(true);
    expect(frWarm.payload.summary.warnings).toHaveLength(1);
    expect(frWarm.payload.summary.warnings[0]).toContain('requested "fr"');

    // Warm cache hit requesting German: 1 German warning, zero leaked French warnings
    const deWarm = await handleWorkerRequest({
      type: 'load',
      requestId: 103,
      sourcePath: snapPath,
      locale: 'de',
      cacheDir,
    });
    expect(deWarm.type).toBe('loaded');
    if (deWarm.type !== 'loaded') {
      return;
    }
    expect(deWarm.payload.summary.fromCache).toBe(true);
    expect(deWarm.payload.summary.warnings).toHaveLength(1);
    expect(deWarm.payload.summary.warnings[0]).toContain('requested "de"');

    // Warm cache hit requesting English: 0 warnings (no leaked non-en warning)
    const enWarm = await handleWorkerRequest({
      type: 'load',
      requestId: 104,
      sourcePath: snapPath,
      locale: 'en',
      cacheDir,
    });
    expect(enWarm.type).toBe('loaded');
    if (enWarm.type !== 'loaded') {
      return;
    }
    expect(enWarm.payload.summary.fromCache).toBe(true);
    expect(enWarm.payload.summary.warnings).toEqual([]);
  });

  it('resolves a folder containing a single depth-0 valid .json.gz snapshot in detectDataSource, keeps warning outside cache, and never matches in resolveSptDataPaths/discoverSptInstallsDetailed', async () => {
    const parent = makeTempDir('spt-snap-folder-parent-');
    const snapDir = join(parent, 'SPT_Snapshots');
    const nestedDir = join(snapDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const cacheDir = makeTempDir('spt-snap-folder-cache-');

    const childSnap = writeGzJson(snapDir, 'spt-5.0.json.gz', makeMinimalV2Snapshot('present'));
    // Non-snapshot sibling and depth-1 nested snapshot must be ignored by depth-0 fallback
    writeFileSync(join(snapDir, 'README.txt'), 'notes', 'utf8');
    writeGzJson(nestedDir, 'nested.json.gz', makeMinimalV2Snapshot('present'));

    expect(detectDataSource(snapDir)).toEqual({
      kind: 'snapshot',
      rootPath: childSnap,
    });
    expect(resolveSptDataPaths(snapDir)).toBeNull();
    const discovered = discoverSptInstallsDetailed({
      workspaceFolders: [snapDir],
      driveRoots: [parent],
      env: { SPT_DATA_DIR: snapDir },
      allowWorkspaceDotEnv: true,
    });
    expect(discovered.installs).toEqual([]);

    // Cold load via folder: loads entities and emits non-blocking direct-path warning
    const folderCold = await loadIndex({ sourcePath: snapDir, locale: 'en', cacheDir });
    expect(folderCold.summary.fromCache).toBe(false);
    expect(folderCold.summary.source.rootPath).toBe(childSnap);
    expect(new CompactIndex(folderCold).get('100000000000000000000002')?.name).toBe('Snap Rifle');
    expect(folderCold.summary.warnings).toHaveLength(1);
    expect(folderCold.summary.warnings[0]).toContain(childSnap);

    // Warm cache hit via folder: still exactly 1 warning (no duplicate)
    const folderWarm = await loadIndex({ sourcePath: snapDir, locale: 'en', cacheDir });
    expect(folderWarm.summary.fromCache).toBe(true);
    expect(folderWarm.summary.warnings).toHaveLength(1);

    // Warm cache hit via direct file path: 0 warnings (folder warning never polluted cache)
    const directWarm = await loadIndex({ sourcePath: childSnap, locale: 'en', cacheDir });
    expect(directWarm.summary.fromCache).toBe(true);
    expect(directWarm.summary.warnings).toEqual([]);
  });

  it('rejects ambiguous multi-snapshot folders, non-gzip .json.gz children, and > 64 MB compressed children cleanly', () => {
    // 1. Multiple .json.gz files -> clear disambiguation error (never silently guesses)
    const multiDir = makeTempDir('spt-snap-multi-');
    writeGzJson(multiDir, 'spt-4.0.json.gz', makeMinimalV2Snapshot('present'));
    writeGzJson(multiDir, 'spt-5.0.json.gz', makeMinimalV2Snapshot('present'));
    expect(() => detectDataSource(multiDir)).toThrow(/multiple.*\.json\.gz/i);

    // 2. Single non-gzip .json.gz child -> rejected cleanly with magic-header error
    const badGzDir = makeTempDir('spt-snap-badgz-');
    writeFileSync(join(badGzDir, 'fake.json.gz'), '{"schemaVersion":2}', 'utf8');
    expect(() => detectDataSource(badGzDir)).toThrow(/0x1F 0x8B/);

    // 3. Single oversized (> 64 MB compressed) .json.gz child -> rejected cleanly before gzip read
    const oversizedDir = makeTempDir('spt-snap-oversized-');
    const oversizedFile = join(oversizedDir, 'huge.json.gz');
    writeFileSync(oversizedFile, Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    truncateSync(oversizedFile, 64 * 1024 * 1024 + 1024);
    expect(() => detectDataSource(oversizedDir)).toThrow(/64 MB/i);
  });
});

describe('Disk cache & worker handler + hover helpers', () => {
  it('caches worker index on disk and invalidates when source mtime changes', async () => {
    const dir = makeTempDir('spt-cache-src-');
    const cacheDir = makeTempDir('spt-cache-store-');
    cpSync(FIXTURE_SPT50, dir, { recursive: true });

    const r1 = await handleWorkerRequest({
      type: 'load',
      requestId: 1,
      sourcePath: dir,
      locale: 'en',
      cacheDir,
    });
    expect(r1.type).toBe('loaded');
    if (r1.type !== 'loaded') {
      return;
    }
    expect(r1.payload.summary.fromCache).toBe(false);

    const r2 = await handleWorkerRequest({
      type: 'load',
      requestId: 2,
      sourcePath: dir,
      locale: 'en',
      cacheDir,
    });
    expect(r2.type).toBe('loaded');
    if (r2.type !== 'loaded') {
      return;
    }
    expect(r2.payload.summary.fromCache).toBe(true);
    expect(r2.payload.summary.entityCount).toBe(r1.payload.summary.entityCount);

    // Bump mtime of items.json -> cache must invalidate
    const itemsFile = join(dir, 'SPT_Data', 'database', 'templates', 'items.json');
    const future = new Date(Date.now() + 60_000);
    utimesSync(itemsFile, future, future);

    const r3 = await handleWorkerRequest({
      type: 'load',
      requestId: 3,
      sourcePath: dir,
      locale: 'en',
      cacheDir,
    });
    expect(r3.type).toBe('loaded');
    if (r3.type !== 'loaded') {
      return;
    }
    expect(r3.payload.summary.fromCache).toBe(false);
  });

  it('extracts standalone 24-hex tokens cleanly and rejects 32-hex GUID substrings', () => {
    const line = 'const a = "100000000000000000000002"; const guid = "100000000000000000000002abcdef12";';
    const tok = extractMongoIdAtColumn(line, 15);
    expect(tok).toEqual({
      id: '100000000000000000000002',
      startCol: 11,
      endCol: 35,
    });
    expect(extractMongoIdAtColumn(line, 56)).toBeNull();

    const md = formatHoverMarkdown(
      {
        id: '100000000000000000000002',
        kind: 'item',
        name: 'Test Carbines Mk1',
        shortName: 'Mk1',
      },
      { isSnapshot: true, locale: 'en' }
    );
    expect(md).toContain('Snapshot (English display names)');
    expect(md).toContain('Test Carbines Mk1');
  });

  it('collects workspace self-IDs inside the worker while skipping SPT runtime dirs and reflecting new saves', async () => {
    const ws = makeTempDir('spt-worker-selfids-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'SPT_Data', 'database'), { recursive: true });
    mkdirSync(join(ws, 'user', 'profiles'), { recursive: true });

    const modFile = join(ws, 'src', 'CustomItems.cs');
    writeFileSync(
      modFile,
      'public class CustomItems { public MongoId NewId = new("abababababab000000000001"); }\n',
      'utf8'
    );
    writeFileSync(
      join(ws, 'SPT_Data', 'database', 'items.json'),
      JSON.stringify({ _id: 'abababababab000000000099' }),
      'utf8'
    );
    writeFileSync(
      join(ws, 'user', 'profiles', 'save.json'),
      JSON.stringify({ _id: 'abababababab000000000098' }),
      'utf8'
    );

    const first = await handleWorkerRequest({
      type: 'collectSelfIds',
      requestId: 501,
      workspaceFolders: [ws],
    });
    expect(first.type).toBe('selfIds');
    if (first.type !== 'selfIds') {
      return;
    }
    expect(first.selfIds).toEqual(['abababababab000000000001']);

    // Simulate saving an additional cross-file self-ID declaration
    writeFileSync(
      join(ws, 'src', 'extra.json'),
      JSON.stringify({ _id: 'abababababab000000000002' }),
      'utf8'
    );
    const second = await handleWorkerRequest({
      type: 'collectSelfIds',
      requestId: 502,
      workspaceFolders: [ws],
    });
    expect(second.type).toBe('selfIds');
    if (second.type !== 'selfIds') {
      return;
    }
    expect(new Set(second.selfIds)).toEqual(
      new Set(['abababababab000000000001', 'abababababab000000000002'])
    );
  });

  it('runs workspace diagnostic scans in the worker, skips runtime dirs, and honors open dirty overrides', async () => {
    resetWorkerCatalogCacheForTest();
    const ws = makeTempDir('spt-worker-scan-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'SPT_Data', 'database'), { recursive: true });
    mkdirSync(join(ws, 'user', 'profiles'), { recursive: true });
    mkdirSync(join(ws, 'user', 'logs'), { recursive: true });
    mkdirSync(join(ws, 'BepInEx', 'core'), { recursive: true });

    const brokenFile = join(ws, 'src', 'broken.ts');
    writeFileSync(
      brokenFile,
      [
        'export const known = "100000000000000000000002";',
        'export const brokenA = "edededededed000000000001";',
        'export const brokenB = "edededededed000000000002";',
      ].join('\n'),
      'utf8'
    );
    // Files inside skipped runtime/log/profile dirs must be excluded from workspace scan
    writeFileSync(
      join(ws, 'SPT_Data', 'database', 'fake.json'),
      JSON.stringify({ bad: 'edededededed000000000099' }),
      'utf8'
    );
    writeFileSync(
      join(ws, 'user', 'profiles', 'save.json'),
      JSON.stringify({ bad: 'edededededed000000000098' }),
      'utf8'
    );
    writeFileSync(
      join(ws, 'user', 'logs', 'server.json'),
      JSON.stringify({ bad: 'edededededed000000000097' }),
      'utf8'
    );
    writeFileSync(
      join(ws, 'BepInEx', 'core', 'skip.json'),
      JSON.stringify({ bad: 'edededededed000000000096' }),
      'utf8'
    );

    // Cold worker with no catalog loaded returns explicit NO_INDEX_LOADED error
    const coldErr = await handleWorkerRequest({
      type: 'scanWorkspace',
      requestId: 600,
      workspaceFolders: [ws],
    });
    expect(coldErr.type).toBe('error');
    if (coldErr.type === 'error') {
      expect(coldErr.code).toBe('NO_INDEX_LOADED');
    }

    // Load fixture index into worker cache
    const loaded = await handleWorkerRequest({
      type: 'load',
      requestId: 601,
      sourcePath: FIXTURE_SPT50,
      locale: 'en',
    });
    expect(loaded.type).toBe('loaded');

    // Scan workspace using worker's cached catalog
    const scan1 = await handleWorkerRequest({
      type: 'scanWorkspace',
      requestId: 602,
      workspaceFolders: [ws],
    });
    expect(scan1.type).toBe('workspaceScan');
    if (scan1.type !== 'workspaceScan') {
      return;
    }
    expect(scan1.filesScanned).toBe(1);
    expect(scan1.totalDiagnostics).toBe(2);
    expect(scan1.results[0]?.filePath).toBe(brokenFile);
    expect(scan1.results[0]?.diagnostics.map((d) => d.id)).toEqual([
      'edededededed000000000001',
      'edededededed000000000002',
    ]);

    // Dirty openFileOverrides suppress fixed IDs without writing to disk
    const scan2 = await handleWorkerRequest({
      type: 'scanWorkspace',
      requestId: 603,
      workspaceFolders: [ws],
      openFileOverrides: [
        {
          filePath: brokenFile,
          text: 'export const known = "100000000000000000000002";\n',
        },
      ],
    });
    expect(scan2.type).toBe('workspaceScan');
    if (scan2.type !== 'workspaceScan') {
      return;
    }
    expect(scan2.filesScanned).toBe(1);
    expect(scan2.totalDiagnostics).toBe(0);
    expect(scan2.results).toEqual([]);
  });

  it('names shadowed vanilla entities in worker scanWorkspace .sptids* diagnostics and caps readCachedIndex inflation', async () => {
    resetWorkerCatalogCacheForTest();
    const loaded = await handleWorkerRequest({
      type: 'load',
      requestId: 610,
      sourcePath: FIXTURE_SPT50,
      locale: 'en',
    });
    expect(loaded.type).toBe('loaded');
    if (loaded.type !== 'loaded') {
      return;
    }

    const ws = makeTempDir('spt-worker-shadow-');
    const sptIdsPath = join(ws, '.sptids.jsonc');
    writeFileSync(
      sptIdsPath,
      JSON.stringify({ schemaVersion: 1, '100000000000000000000002': 'Shadow Attempt' }, null, 2),
      'utf8'
    );

    const scan = await handleWorkerRequest({
      type: 'scanWorkspace',
      requestId: 611,
      workspaceFolders: [ws],
    });
    expect(scan.type).toBe('workspaceScan');
    if (scan.type === 'workspaceScan') {
      expect(scan.totalDiagnostics).toBe(1);
      expect(scan.results[0]?.filePath).toBe(sptIdsPath);
      expect(scan.results[0]?.diagnostics[0]?.code).toBe('sptIdLens.vanillaShadow');
      expect(scan.results[0]?.diagnostics[0]?.message).toContain('Test Carbines Mk1');
    }

    // readCachedIndex must reject cache payloads exceeding maxInflatedBytes
    const cacheDir = makeTempDir('spt-cache-cap-');
    const resolved = resolveSptDataPaths(FIXTURE_SPT50)!;
    const fp = computeLiveSptFingerprint(resolved, 'en');
    writeCachedIndex(cacheDir, FIXTURE_SPT50, 'en', fp, loaded.payload);
    expect(readCachedIndex(cacheDir, FIXTURE_SPT50, 'en', fp)).not.toBeNull();
    expect(readCachedIndex(cacheDir, FIXTURE_SPT50, 'en', fp, 128)).toBeNull();
  });
});

describe('Kind-routed raw SPT JSON extraction, virtual URIs & scoped hover action links', () => {
  it('builds and validates spt-id-lens://entity/<kind>/<id>.jsonc URIs strictly', () => {
    expect(buildRawEntityUriString('item', '100000000000000000000002')).toBe(
      'spt-id-lens://entity/item/100000000000000000000002.jsonc'
    );
    expect(buildRawEntityUriString('node', '10000000000000000000000A')).toBe(
      'spt-id-lens://entity/node/10000000000000000000000a.jsonc'
    );
    expect(buildRawEntityUriString('custom', '100000000000000000000002')).toBeNull();
    expect(buildRawEntityUriString('item', 'not-a-mongoid')).toBeNull();

    expect(
      parseRawEntityUriParts(RAW_ENTITY_AUTHORITY, '/item/100000000000000000000002.jsonc')
    ).toEqual({ kind: 'item', id: '100000000000000000000002' });
    expect(
      parseRawEntityUriParts(RAW_ENTITY_AUTHORITY, '/hideoutRecipe/71000000000000000000000A.jsonc')
    ).toEqual({ kind: 'hideoutRecipe', id: '71000000000000000000000a' });

    // Reject malformed/traversal/custom URIs
    expect(parseRawEntityUriParts('other', '/item/100000000000000000000002.jsonc')).toBeNull();
    expect(parseRawEntityUriParts(RAW_ENTITY_AUTHORITY, '/custom/100000000000000000000002.jsonc')).toBeNull();
    expect(parseRawEntityUriParts(RAW_ENTITY_AUTHORITY, '/unknownKind/100000000000000000000002.jsonc')).toBeNull();
    expect(parseRawEntityUriParts(RAW_ENTITY_AUTHORITY, '/../item/100000000000000000000002.jsonc')).toBeNull();
    expect(parseRawEntityUriParts(RAW_ENTITY_AUTHORITY, '/item/100000000000000000000002.json')).toBeNull();
    expect(parseRawEntityUriParts(RAW_ENTITY_AUTHORITY, '/item/short.jsonc')).toBeNull();
  });

  it('routes raw extraction by entity.kind across all live SPT_Data domains without touching unrelated files', async () => {
    const cases: Array<{
      kind: import('../src/core/types.js').EntityKind;
      id: string;
      hint?: import('../src/core/types.js').ExtractRawEntityHint;
      expectedPath: string;
      expectedSubstring: string;
    }> = [
      {
        kind: 'item',
        id: '100000000000000000000002',
        expectedPath: 'database/templates/items.json',
        expectedSubstring: '"Synthetic_Rifle"',
      },
      {
        kind: 'node',
        id: '100000000000000000000001',
        expectedPath: 'database/templates/items.json',
        expectedSubstring: '"Node_Category_Root"',
      },
      {
        kind: 'itemSlot',
        id: '100000000000000000000003',
        hint: { parentId: '100000000000000000000002' },
        expectedPath: 'database/templates/items.json',
        expectedSubstring: '"mod_barrel"',
      },
      {
        kind: 'itemPrototype',
        id: '100000000000000000000005',
        hint: { parentId: '100000000000000000000002' },
        expectedPath: 'database/templates/items.json',
        expectedSubstring: '"100000000000000000000005"',
      },
      {
        kind: 'itemPrototype',
        id: '300000000000000000000003',
        hint: { parentId: '300000000000000000000002' },
        expectedPath: 'database/templates/customization.json',
        expectedSubstring: '"300000000000000000000003"',
      },
      {
        kind: 'quest',
        id: '400000000000000000000001',
        expectedPath: 'database/templates/quests.json',
        expectedSubstring: '"Synthetic Task"',
      },
      {
        kind: 'questCondition',
        id: '400000000000000000000005',
        hint: { parentId: '400000000000000000000001' },
        expectedPath: 'database/templates/quests.json',
        expectedSubstring: '"Kills"',
      },
      {
        kind: 'questCondition',
        id: '420000000000000000000002',
        hint: { parentId: '420000000000000000000001' },
        expectedPath: 'database/templates/achievements.json',
        expectedSubstring: '"420000000000000000000002"',
      },
      {
        kind: 'questVariable',
        id: '400000000000000000000003',
        hint: { parentId: '400000000000000000000001' },
        expectedPath: 'database/templates/quests.json',
        expectedSubstring: '"GlobalVariableValue"',
      },
      {
        kind: 'storyChapter',
        id: '410000000000000000000001',
        expectedPath: 'database/templates/mainQuests.json',
        expectedSubstring: '"410000000000000000000001"',
      },
      {
        kind: 'trader',
        id: '500000000000000000000001',
        expectedPath: 'database/traders/500000000000000000000001/base.json',
        expectedSubstring: '"500000000000000000000001"',
      },
      {
        kind: 'suit',
        id: '510000000000000000000001',
        hint: { parentId: '500000000000000000000001' },
        expectedPath: 'database/traders/500000000000000000000001/suits.json',
        expectedSubstring: '"510000000000000000000001"',
      },
      {
        kind: 'location',
        id: '600000000000000000000001',
        hint: { mapKey: 'zone_alpha' },
        expectedPath: 'database/locations/zone_alpha/base.json',
        expectedSubstring: '"600000000000000000000001"',
      },
      {
        kind: 'handbookCategory',
        id: '200000000000000000000001',
        expectedPath: 'database/templates/handbook.json',
        expectedSubstring: '"200000000000000000000001"',
      },
      {
        kind: 'hideoutArea',
        id: '700000000000000000000001',
        expectedPath: 'database/hideout/areas.json',
        expectedSubstring: '"700000000000000000000001"',
      },
      {
        kind: 'hideoutRecipe',
        id: '710000000000000000000001',
        expectedPath: 'database/hideout/production.json',
        expectedSubstring: '"710000000000000000000001"',
      },
      {
        kind: 'hideoutRecipe',
        id: '720000000000000000000001',
        expectedPath: 'database/hideout/production.json',
        expectedSubstring: '"720000000000000000000001"',
      },
      {
        kind: 'hideoutCustomisation',
        id: '730000000000000000000001',
        expectedPath: 'database/hideout/customisation.json',
        expectedSubstring: '"730000000000000000000001"',
      },
      {
        kind: 'itemPreset',
        id: '800000000000000000000001',
        expectedPath: 'database/globals.json',
        expectedSubstring: '"800000000000000000000001"',
      },
      {
        kind: 'customization',
        id: '300000000000000000000002',
        expectedPath: 'database/templates/customization.json',
        expectedSubstring: '"300000000000000000000002"',
      },
      {
        kind: 'customizationNode',
        id: '300000000000000000000001',
        expectedPath: 'database/templates/customization.json',
        expectedSubstring: '"300000000000000000000001"',
      },
      {
        kind: 'achievement',
        id: '420000000000000000000001',
        expectedPath: 'database/templates/achievements.json',
        expectedSubstring: '"Rare"',
      },
      {
        kind: 'config',
        id: '900000000000000000000001',
        hint: { configFile: 'item.json' },
        expectedPath: 'configs/item.json',
        expectedSubstring: '"blacklist"',
      },
    ];

    for (const tc of cases) {
      const res = await extractRawEntity(FIXTURE_SPT50, tc.id, tc.kind, tc.hint);
      expect(res.found, `expected ${tc.kind}/${tc.id} to resolve`).toBe(true);
      expect(res.sourceKind).toBe('spt-data');
      expect(res.sourceRelPath).toBe(tc.expectedPath);
      expect(res.rawJson).toContain(tc.expectedSubstring);
      // Must be valid JSON
      expect(() => JSON.parse(res.rawJson!)).not.toThrow();
    }

    // Proof of kind routing: corrupting items.json MUST NOT break trader or location extraction
    const isolated = makeTempDir('spt-raw-route-');
    cpSync(FIXTURE_SPT50, isolated, { recursive: true });
    writeFileSync(
      join(isolated, 'SPT_Data', 'database', 'templates', 'items.json'),
      '{ CORRUPT ITEMS JSON',
      'utf8'
    );
    const traderRes = await extractRawEntity(isolated, '500000000000000000000001', 'trader');
    expect(traderRes.found).toBe(true);
    expect(traderRes.sourceRelPath).toBe('database/traders/500000000000000000000001/base.json');

    // Traversal hint in mapKey / configFile must be ignored safely
    const locRes = await extractRawEntity(isolated, '600000000000000000000001', 'location', {
      mapKey: '../../evil',
    });
    expect(locRes.found).toBe(true);
    expect(locRes.sourceRelPath).toBe('database/locations/zone_alpha/base.json');
  });

  it('extracts pruned snapshot entries with the required snapshot banner and handles worker requests', async () => {
    const dir = makeTempDir('spt-raw-snap-');
    const snapPath = join(dir, 'snap.v2.json.gz');
    const snapObj = {
      schemaVersion: 2,
      locales: { '100000000000000000000002 Name': 'Snap Rifle' },
      items: {
        '100000000000000000000002': {
          id: '100000000000000000000002',
          name: 'Snap_Rifle',
          type: 'Item',
          width: 3,
          height: 1,
          props: {
            Slots: [{ _id: '100000000000000000000003', _name: 'mod_scope' }],
          },
        },
      },
      economy: {
        handbookCategories: { '200000000000000000000001': { id: '200000000000000000000001' } },
      },
      configs: { 'item.json': { blacklist: ['900000000000000000000001'] } },
      locations: {
        zone_a: {
          mapKey: 'zone_a',
          base: { baseId: '600000000000000000000001', id: 'zone_a', rawName: 'Zone A' },
        },
      },
      quests: {
        '400000000000000000000001': {
          id: '400000000000000000000001',
          rawQuestName: 'Snap Quest',
          traderId: '500000000000000000000001',
        },
      },
      traders: {
        '500000000000000000000001': {
          id: '500000000000000000000001',
          base: { nickname: 'Snap Trader', currency: 'RUB' },
          offers: [],
          suits: [{ id: '510000000000000000000002', suiteId: '510000000000000000000001' }],
          services: [],
        },
      },
      hideout: {
        areas: { '700000000000000000000001': { id: '700000000000000000000001', type: 10 } },
        recipes: { '710000000000000000000001': { id: '710000000000000000000001', areaType: 10 } },
        scavRecipes: {},
        customisationGlobals: {},
        customisationSlots: {},
      },
      globals: {
        itemPresets: { '800000000000000000000001': { id: '800000000000000000000001', name: 'Snap Preset' } },
      },
    };
    writeFileSync(snapPath, gzipSync(Buffer.from(JSON.stringify(snapObj), 'utf8')));

    const workerRes = await handleWorkerRequest({
      type: 'extractRawEntity',
      requestId: 701,
      sourcePath: snapPath,
      id: '100000000000000000000002',
      kind: 'item',
    });
    expect(workerRes.type).toBe('rawEntity');
    if (workerRes.type !== 'rawEntity') {
      return;
    }
    expect(workerRes.found).toBe(true);
    expect(workerRes.sourceKind).toBe('snapshot');
    expect(workerRes.rawJson).toContain('"Snap_Rifle"');

    const docText = formatRawEntityDocument({
      id: '100000000000000000000002',
      kind: 'item',
      entityName: 'Snap Rifle',
      result: workerRes,
    });
    expect(docText.startsWith(SNAPSHOT_PRUNED_BANNER)).toBe(true);
    expect(() => parseJsoncText(docText, 'virtual.jsonc')).not.toThrow();

    // Achievements are live-only -> clear not-found message and valid fallback JSONC
    const achRes = await handleWorkerRequest({
      type: 'extractRawEntity',
      requestId: 702,
      sourcePath: snapPath,
      id: '420000000000000000000001',
      kind: 'achievement',
    });
    expect(achRes.type).toBe('rawEntity');
    if (achRes.type !== 'rawEntity') {
      return;
    }
    expect(achRes.found).toBe(false);
    const missingDoc = formatRawEntityDocument({
      id: '420000000000000000000001',
      kind: 'achievement',
      result: achRes,
    });
    expect(() => parseJsoncText(missingDoc, 'missing.jsonc')).not.toThrow();
  });

  it('formats scoped hover action links cleanly without leaking links into completion docs', () => {
    const itemEntity = {
      id: '100000000000000000000002',
      kind: 'item' as const,
      name: 'Test Carbines Mk1',
      shortName: 'Mk1',
      parentId: '100000000000000000000001',
      parentName: 'Rifle Node',
      source: 'vanilla' as const,
    };

    const withAllLinks = formatHoverMarkdown(itemEntity, {
      isSnapshot: false,
      locale: 'en',
      actions: {
        openRawJsonCommand: CMD_OPEN_RAW_JSON,
        copyIdCommand: INTERNAL_CMD_COPY_ID,
        parentEntity: {
          id: '100000000000000000000001',
          kind: 'node',
          name: 'Rifle Node',
        },
      },
    });
    expect(withAllLinks).toContain(
      `[Inspect Raw JSON](${encodeCommandUri(CMD_OPEN_RAW_JSON, [{ id: '100000000000000000000002', kind: 'item' }])})`
    );
    expect(withAllLinks).toContain(
      `[Copy ID](${encodeCommandUri(INTERNAL_CMD_COPY_ID, ['100000000000000000000002'])})`
    );
    expect(withAllLinks).toContain(
      `[Inspect Parent](${encodeCommandUri(CMD_OPEN_RAW_JSON, [{ id: '100000000000000000000001', kind: 'node' }])})`
    );
    expect(withAllLinks).toContain(' | ');

    // Custom .sptids entity: Copy ID only, never Inspect Raw JSON
    const customMd = formatHoverMarkdown(
      {
        id: 'cccccccccccc000000000001',
        kind: 'item',
        name: 'Custom Sight',
        source: 'sptids',
      },
      {
        actions: {
          openRawJsonCommand: CMD_OPEN_RAW_JSON,
          copyIdCommand: INTERNAL_CMD_COPY_ID,
        },
      }
    );
    expect(customMd).not.toContain('Inspect Raw JSON');
    expect(customMd).toContain('[Copy ID](');

    // Without actions option (e.g. completion item docs): zero command URIs
    const plainMd = formatHoverMarkdown(itemEntity, { locale: 'en' });
    expect(plainMd).not.toContain('command:');
  });

  it('rejects path-traversal locales, tolerates corrupt sibling files, and caps oversized rawJson', async () => {
    // 1. Path-traversal locale must be rejected safely without reading outside locales/global/
    const source = detectDataSource(FIXTURE_SPT50);
    const resolved = resolveSptDataPaths(source.rootPath)!;
    const traversalPayload = loadFromSptData(source, resolved, '../../templates/prices');
    expect(traversalPayload.summary.locale).toBe('en');
    expect(
      traversalPayload.summary.warnings.some((w) => w.includes('Invalid locale'))
    ).toBe(true);

    // 2. Corrupt sibling file in configs/ must not abort searching remaining valid configs
    const isolated = makeTempDir('spt-raw-sibling-');
    cpSync(FIXTURE_SPT50, isolated, { recursive: true });
    writeFileSync(
      join(isolated, 'SPT_Data', 'configs', '000_corrupt.json'),
      '{ CORRUPT SIBLING CONFIG',
      'utf8'
    );
    const cfgRes = await extractRawEntity(isolated, '900000000000000000000001', 'config');
    expect(cfgRes.found).toBe(true);
    expect(cfgRes.sourceRelPath).toBe('configs/item.json');

    // 3. Oversized rawJson output is bounded & annotated, and concurrent worker snapshot calls coalesce cleanly
    const snapDir = makeTempDir('spt-raw-cap-');
    const snapPath = join(snapDir, 'big.v2.json.gz');
    const hugeBlob = 'x'.repeat(8_600_000);
    const snapObj = {
      schemaVersion: 2,
      locales: { '100000000000000000000002 Name': 'Huge Item' },
      items: {
        '100000000000000000000002': {
          id: '100000000000000000000002',
          name: 'Huge_Item',
          type: 'Item',
          props: { Blob: hugeBlob },
        },
        '100000000000000000000005': {
          id: '100000000000000000000005',
          name: 'Small_Item',
          type: 'Item',
        },
      },
    };
    writeFileSync(snapPath, gzipSync(Buffer.from(JSON.stringify(snapObj), 'utf8')));

    resetWorkerCatalogCacheForTest();
    const [r1, r2] = await Promise.all([
      handleWorkerRequest({
        type: 'extractRawEntity',
        requestId: 101,
        sourcePath: snapPath,
        id: '100000000000000000000002',
        kind: 'item',
      }),
      handleWorkerRequest({
        type: 'extractRawEntity',
        requestId: 102,
        sourcePath: snapPath,
        id: '100000000000000000000005',
        kind: 'item',
      }),
    ]);

    expect(r1.type).toBe('rawEntity');
    if (r1.type === 'rawEntity') {
      expect(r1.found).toBe(true);
      expect(r1.rawJson).toContain('Output truncated');
      expect(Buffer.byteLength(r1.rawJson ?? '', 'utf8')).toBeLessThan(8_600_000);
    }
    expect(r2.type).toBe('rawEntity');
    if (r2.type === 'rawEntity') {
      expect(r2.found).toBe(true);
      expect(r2.rawJson).toContain('"Small_Item"');
    }
  });

  it('falls through cleanly when direct trader base.json is malformed instead of throwing', async () => {
    const isolated = makeTempDir('spt-raw-trader-corrupt-');
    cpSync(FIXTURE_SPT50, isolated, { recursive: true });
    const traderId = '500000000000000000000001';
    writeFileSync(
      join(isolated, 'SPT_Data', 'database', 'traders', traderId, 'base.json'),
      '{ MALFORMED TRADER BASE JSON',
      'utf8'
    );

    const missingRes = await extractRawEntity(isolated, traderId, 'trader');
    expect(missingRes.found).toBe(false);

    // Fallback scan over sibling trader folders still succeeds if another directory matches _id
    const altDir = join(isolated, 'SPT_Data', 'database', 'traders', 'zzz_alt_trader');
    mkdirSync(altDir, { recursive: true });
    writeFileSync(
      join(altDir, 'base.json'),
      JSON.stringify({ _id: traderId, nickname: 'Fallback Trader' }),
      'utf8'
    );
    const fallbackRes = await extractRawEntity(isolated, traderId, 'trader');
    expect(fallbackRes.found).toBe(true);
    expect(fallbackRes.sourceRelPath).toBe('database/traders/zzz_alt_trader/base.json');
    expect(fallbackRes.rawJson).toContain('Fallback Trader');
  });

  it('guards snapshot location mapKey hint lookup against Object.prototype property names', async () => {
    const snapDir = makeTempDir('spt-raw-loc-proto-');
    const snapPath = join(snapDir, 'loc.v2.json.gz');
    const locId = '600000000000000000000001';
    writeFileSync(
      snapPath,
      gzipSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            locales: {},
            items: {},
            economy: { handbookCategories: {}, handbookItems: {}, fleaPrices: {} },
            locations: {
              zone_alpha: { base: { baseId: locId, name: 'Alpha' } },
            },
          })
        )
      )
    );

    for (const protoMapKey of ['__proto__', 'constructor', 'toString']) {
      const res = await extractRawEntity(snapPath, locId, 'location', { mapKey: protoMapKey });
      expect(res.found).toBe(true);
      expect(res.sourceRelPath).toBe('snapshot:locations.zone_alpha');
      expect(res.rawJson).toContain(locId);
    }
  });
});

describe('Friendly SPT locale display names', () => {
  it('maps all 20 Tarkov/SPT non-ISO codes and common ISO aliases without mislabeling', () => {
    expect(formatLocaleDisplayName('en')).toBe('English');
    expect(formatLocaleDisplayName('ge')).toBe('German');
    expect(formatLocaleDisplayName('ch')).toBe('Chinese');
    expect(formatLocaleDisplayName('cz')).toBe('Czech');
    expect(formatLocaleDisplayName('jp')).toBe('Japanese');
    expect(formatLocaleDisplayName('kr')).toBe('Korean');
    expect(formatLocaleDisplayName('po')).toBe('Portuguese');
    expect(formatLocaleDisplayName('tu')).toBe('Turkish');
    expect(formatLocaleDisplayName('in')).toBe('Indonesian');
    expect(formatLocaleDisplayName('es')).toBe('Spanish');
    expect(formatLocaleDisplayName('es-mx')).toBe('Spanish (Mexico)');
    expect(formatLocaleDisplayName('ES-MX')).toBe('Spanish (Mexico)');
    expect(formatLocaleDisplayName('ru')).toBe('Russian');
    expect(formatLocaleDisplayName('fr')).toBe('French');
    expect(formatLocaleDisplayName('hu')).toBe('Hungarian');
    expect(formatLocaleDisplayName('it')).toBe('Italian');
    expect(formatLocaleDisplayName('pl')).toBe('Polish');
    expect(formatLocaleDisplayName('ro')).toBe('Romanian');
    expect(formatLocaleDisplayName('sk')).toBe('Slovak');
    expect(formatLocaleDisplayName('th')).toBe('Thai');
    expect(formatLocaleDisplayName('vi')).toBe('Vietnamese');
    // Standard ISO aliases used in fixtures or community locale packs
    expect(formatLocaleDisplayName('de')).toBe('German');
    expect(formatLocaleDisplayName('ja')).toBe('Japanese');
    expect(formatLocaleDisplayName('zh')).toBe('Chinese');
    // Unknown / custom / Object.prototype property names degrade gracefully to undefined
    expect(formatLocaleDisplayName('custom_mod_lang')).toBeUndefined();
    expect(formatLocaleDisplayName('')).toBeUndefined();
    expect(formatLocaleDisplayName('constructor')).toBeUndefined();
    expect(formatLocaleDisplayName('__proto__')).toBeUndefined();
    expect(formatLocaleDisplayName('toString')).toBeUndefined();
    expect(formatLocaleDisplayName('hasOwnProperty')).toBeUndefined();
    expect(formatLocaleDisplayName('valueOf')).toBeUndefined();
  });
});
