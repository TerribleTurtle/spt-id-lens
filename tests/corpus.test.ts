import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createTempDirTracker } from './helpers.js';
import { CompactIndex, formatHoverMarkdown } from '../src/core/compactIndex.js';
import {
  collectWorkspaceSelfIds,
  discoverScannableWorkspaceFiles,
  evaluateFileDiagnostics,
  scanWorkspaceForDiagnostics,
} from '../src/core/diagnosticsEngine.js';
import { getArray, isRecord, normalizeMongoId, readJsoncFile } from '../src/core/json.js';
import {
  detectDataSource,
  discoverSptInstalls,
  readDotEnvValue,
  resolveSptDataPaths,
} from '../src/core/paths.js';
import { loadFromSnapshot } from '../src/core/snapshotLoader.js';
import { loadFromSptData } from '../src/core/sptLoader.js';
import { extractRawEntity } from '../src/core/rawEntityExtractor.js';
import { loadWorkspaceSptIds } from '../src/core/sptidsLoader.js';
import { detectSptWorkspaceSignal } from '../src/core/workspaceSignal.js';

const SPT_DATA_DIFF_ENV = resolve(process.cwd(), '..', 'spt-data-diff', '.env');
const PERSONAL_ROOT = resolve(process.cwd(), '..');
const OSS_ROOT = resolve(process.cwd(), '..', '..', 'oss');
const makeTempDir = createTempDirTracker('afterAll');

function findSnapshotsDir(): string | null {
  const candidates = [
    process.env['SPT_SNAPSHOTS_DIR'],
    readDotEnvValue(SPT_DATA_DIFF_ENV, 'SPT_SNAPSHOTS_DIR'),
  ];
  for (const cand of candidates) {
    if (cand && existsSync(cand)) {
      return cand;
    }
  }
  return null;
}

function findLiveSpt50DataDir(): { dataRoot: string; gameRoot: string } | null {
  const candidates = [
    process.env['SPT_50_DATA_DIR'],
    readDotEnvValue(SPT_DATA_DIFF_ENV, 'SPT_50_DATA_DIR'),
  ];
  for (const cand of candidates) {
    if (!cand) {
      continue;
    }
    const resolved = resolveSptDataPaths(cand);
    if (resolved) {
      // Derive game root above SPT_Runtime\SPT_Data or plain SPT_Data
      const norm = resolved.dataRoot.replace(/[\\/]+$/, '');
      const gameRoot = norm.replace(/(?:[\\/]SPT_Runtime)?[\\/]SPT_Data$/i, '');
      return { dataRoot: resolved.dataRoot, gameRoot };
    }
  }
  return null;
}

function findSnapshotFile(dir: string, matcher: RegExp): string | null {
  const files = readdirSync(dir)
    .filter((f) => matcher.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const picked = files[files.length - 1];
  return picked ? join(dir, picked) : null;
}

function findLatestSpt50Snapshot(dir: string): string | null {
  return (
    findSnapshotFile(dir, /^spt-5\.0\.\d+-release.*\.v2\.json\.gz$/i) ??
    findSnapshotFile(dir, /^spt-5\.0\.\d+.*\.v2\.json\.gz$/i)
  );
}

function isSptDataDiffAvailable(): boolean {
  try {
    execFileSync(
      process.platform === 'win32' ? 'cmd.exe' : 'spt-data-diff',
      process.platform === 'win32'
        ? ['/d', '/c', 'call', 'spt-data-diff', '--version']
        : ['--version'],
      { stdio: 'pipe' }
    );
    return true;
  } catch {
    return false;
  }
}

interface SptDataDiffCheckReport {
  impact?: {
    scannedFileCount?: number;
    distinctReferencedIdCount?: number;
    verifiedIdCount?: number;
    alerts?: Array<{
      kind?: string;
      target?: string;
    }>;
  };
}

const execFileAsync = promisify(execFile);

async function runSptDataDiffCheck(
  snapshotPath: string,
  modDir: string
): Promise<SptDataDiffCheckReport> {
  const checkArgs = ['check', snapshotPath, snapshotPath, modDir, '-f', 'json'];
  const { stdout } = await execFileAsync(
    process.platform === 'win32' ? 'cmd.exe' : 'spt-data-diff',
    process.platform === 'win32' ? ['/d', '/c', 'call', 'spt-data-diff', ...checkArgs] : checkArgs,
    {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    }
  );
  return JSON.parse(stdout) as SptDataDiffCheckReport;
}

describe('Layer 2: Multi-snapshot & live SPT 5.0 corpus parity (skip-if-absent)', () => {
  it('validates v1 snapshot rejection and loads 4.1.6, 4.1.7, and 5.0.x v2 snapshots cleanly', async () => {
    const snapDir = findSnapshotsDir();
    if (!snapDir) {
      console.log('[corpus] Skipped snapshot matrix: SPT_SNAPSHOTS_DIR not present.');
      return;
    }

    const v1 = findSnapshotFile(snapDir, /^spt-4\.1\.6\.json\.gz$/i);
    if (v1) {
      const v1Source = detectDataSource(v1);
      await expect(loadFromSnapshot(v1Source, 'en')).rejects.toMatchObject({
        code: 'SNAPSHOT_V1_UNSUPPORTED',
      });
    }

    const v2Patterns = [
      { label: '4.1.6 v2', re: /^spt-4\.1\.6.*\.v2\.json\.gz$/i },
      { label: '4.1.7 v2', re: /^spt-4\.1\.7.*\.v2\.json\.gz$/i },
      { label: '5.0.0 v2', re: /^spt-5\.0\.0.*\.v2\.json\.gz$/i },
      { label: '5.0.1 v2', re: /^spt-5\.0\.1.*\.v2\.json\.gz$/i },
    ];

    let loadedCount = 0;
    for (const spec of v2Patterns) {
      const file = findSnapshotFile(snapDir, spec.re);
      if (!file) {
        continue;
      }
      const source = detectDataSource(file);
      const payload = await loadFromSnapshot(source, 'en');
      expect(payload.summary.source.snapshotSchemaVersion, spec.label).toBe(2);
      expect(payload.summary.locale, spec.label).toBe('en');
      expect(payload.summary.warnings, spec.label).toEqual([]);
      expect(payload.summary.entityCount, spec.label).toBeGreaterThan(10_000);
      loadedCount++;
      console.log(
        `[corpus] Snapshot ${spec.label} (${file}): entities=${payload.summary.entityCount}, elapsed=${payload.summary.elapsedMs}ms`
      );
    }

    expect(loadedCount).toBeGreaterThan(0);
  });

  it('verifies 16-domain parity between 5.0.x v2 snapshot and live SPT 5.0 SPT_Data plus live-only achievements and mainQuestNotes', async () => {
    const snapDir = findSnapshotsDir();
    const live = findLiveSpt50DataDir();
    if (!snapDir || !live) {
      console.log('[corpus] Skipped snapshot-vs-live parity: local snapshot or SPT 5.0 SPT_Data absent.');
      return;
    }

    const snap50 = findLatestSpt50Snapshot(snapDir);
    if (!snap50) {
      console.log('[corpus] Skipped snapshot-vs-live parity: no 5.0.x v2 snapshot found.');
      return;
    }

    const snapPayload = await loadFromSnapshot(detectDataSource(snap50), 'en');
    const resolvedLive = resolveSptDataPaths(live.dataRoot);
    expect(resolvedLive).not.toBeNull();
    if (!resolvedLive) {
      return;
    }
    const livePayload = loadFromSptData(detectDataSource(live.dataRoot), resolvedLive, 'en');

    const snapIndex = new CompactIndex(snapPayload);
    const liveIndex = new CompactIndex(livePayload);

    // Every ID in the 5.0.0 v2 snapshot across the shared persisted domains must exist in live SPT 5.0
    const sharedDomains = [
      'item',
      'node',
      'itemSlot',
      'itemPrototype',
      'handbookCategory',
      'customization',
      'customizationNode',
      'quest',
      'storyChapter',
      'questCondition',
      'questVariable',
      'trader',
      'suit',
      'location',
      'hideoutArea',
      'hideoutRecipe',
      'hideoutCustomisation',
      'itemPreset',
      'config',
    ] as const;

    for (const kind of sharedDomains) {
      const snapCount = snapPayload.summary.countsByKind[kind] ?? 0;
      const liveCount = livePayload.summary.countsByKind[kind] ?? 0;
      if (snapCount > 0) {
        expect(liveCount, `domain ${kind} present in snapshot must be present in live`).toBeGreaterThan(0);
      }
    }

    // Core structural domains must match closely between snapshot and live SPT 5.0
    const missingFromLive: string[] = [];
    for (const entity of snapIndex.getAllEntities()) {
      if (!liveIndex.hasCatalogId(entity.id)) {
        missingFromLive.push(`${entity.kind}:${entity.id}`);
      }
    }
    expect(
      missingFromLive,
      `Snapshot IDs missing from live SPT 5.0: ${missingFromLive.slice(0, 10).join(', ')}`
    ).toEqual([]);

    // Live-only domains: achievements.json and mainQuestNotes.json
    const liveAchievements = livePayload.summary.countsByKind['achievement'] ?? 0;
    const snapAchievements = snapPayload.summary.countsByKind['achievement'] ?? 0;
    expect(liveAchievements).toBeGreaterThan(50);
    expect(liveAchievements).toBeGreaterThan(snapAchievements);

    const mainQuestNotesPath = join(resolvedLive.databaseDir, 'templates', 'mainQuestNotes.json');
    if (existsSync(mainQuestNotesPath)) {
      const rawNotes = readJsoncFile(mainQuestNotesPath);
      const noteIds: string[] = [];
      const entries = Array.isArray(rawNotes)
        ? rawNotes
        : isRecord(rawNotes)
          ? Object.values(rawNotes)
          : [];
      for (const entry of entries) {
        if (!isRecord(entry)) {
          continue;
        }
        const nid = normalizeMongoId(entry['id'] ?? entry['_id']);
        if (nid) {
          noteIds.push(nid);
        }
        const condIds = getArray(entry, 'conditionIds');
        if (condIds) {
          for (const c of condIds) {
            const cid = normalizeMongoId(c);
            if (cid) {
              noteIds.push(cid);
            }
          }
        }
      }
      expect(noteIds.length).toBeGreaterThan(0);
      for (const id of noteIds) {
        expect(liveIndex.hasCatalogId(id), `mainQuestNotes ID ${id} missing from live index`).toBe(true);
      }
    }

    console.log(
      `[corpus] 5.0.x parity OK (${snap50}): snap=${snapIndex.getEntityCount()}, live=${liveIndex.getEntityCount()}, ` +
        `liveAchievements=${liveAchievements} (snap=${snapAchievements})`
    );

    // Phase 2: Structured hover-stat meta & handbookCategoryId parity across real SPT 5.0 entities
    const hoverParitySpecs: Array<{
      id: string;
      label: string;
      check: (meta: Record<string, string | number | boolean>) => void;
    }> = [
      {
        id: '59e690b686f7746c9f75e848', // 5.56x45mm M995
        label: 'Ammo bullet (M995)',
        check: (m) => {
          expect(m['Caliber']).toBeDefined();
          expect(String(m['Ballistics'])).toContain('Pen');
          expect(String(m['Ballistics'])).not.toContain('×');
        },
      },
      {
        id: '5d6e67fba4b9361bc73bc779', // 12/70 6.5mm Express
        label: 'Ammo buckshot (6.5mm Express)',
        check: (m) => {
          expect(String(m['Ballistics'])).toContain('×9');
        },
      },
      {
        id: '5d6e6a53a4b9361bd473feec', // 12/70 Poleva-3 slug (buckshotBullets=8, ProjectileCount=1)
        label: 'Ammo slug (Poleva-3)',
        check: (m) => {
          expect(String(m['Ballistics'])).toContain('Dmg');
          expect(String(m['Ballistics'])).not.toContain('×');
        },
      },
      {
        id: '5447a9cd4bdc2dbd208b4567', // Colt M4A1
        label: 'Weapon (M4A1)',
        check: (m) => {
          expect(m['Caliber']).toBeDefined();
          expect(String(m['Fire'])).toContain('RPM');
          expect(String(m['Handling'])).toContain('Ergo');
        },
      },
      {
        id: '545cdb794bdc2d3a198b456a', // 6B43 Zabralo (mixed hard plates + soft armor)
        label: 'Armor carrier (Zabralo)',
        check: (m) => {
          expect(String(m['Armor'])).toContain('Plates Class');
          expect(String(m['Armor'])).toContain('Soft Class');
        },
      },
      {
        id: '5b40e2bc5acfc40016388216', // ULACH helmet
        label: 'Helmet (ULACH)',
        check: (m) => {
          expect(String(m['Armor'])).toContain('Class');
        },
      },
      {
        id: '64afc71497cf3a403c01ff38', // Granit Br5 plate
        label: 'Armor plate (Granit Br5)',
        check: (m) => {
          expect(String(m['Armor'])).toContain('Class 6');
          expect(String(m['Armor'])).toContain('Dur');
        },
      },
      {
        id: '544fb45d4bdc2dee738b4568', // Salewa
        label: 'MedKit (Salewa)',
        check: (m) => {
          expect(String(m['Med'])).toContain('HP');
          expect(String(m['Treats'])).toContain('Heavy Bleed');
        },
      },
      {
        id: '59fb023c86f7746d0d4b423c', // Weapon case
        label: 'Container (Weapon case)',
        check: (m) => {
          expect(String(m['Capacity'])).toContain('slots');
          expect(String(m['Capacity'])).toContain('filtered:');
        },
      },
      {
        id: '5c0e530286f7747fa1419862', // Propital stimulator
        label: 'Stimulator (Propital)',
        check: (m) => {
          expect(String(m['Buffs'])).toContain('BuffsPropital');
        },
      },
      {
        id: '5710c24ad2720bc3458b45a3', // F-1 frag grenade
        label: 'Grenade (F-1)',
        check: (m) => {
          expect(String(m['Grenade'])).toContain('Frag');
          expect(String(m['Blast'])).toContain('frags');
        },
      },
      {
        id: '57ac965c24597706be5f975c', // ELCAN SpecterDR 1x/4x
        label: 'Optic (SpecterDR)',
        check: (m) => {
          expect(String(m['Optic'])).toContain('1–4x');
        },
      },
      {
        id: '5af056f186f7746da511291f', // IMP mine detector (CanSellOnRagfair=true, banned in ragfair.json custom)
        label: 'Ragfair custom-blacklisted item (IMP mine detector)',
        check: (m) => {
          expect(String(m['Flea'])).toContain('(blacklisted)');
        },
      },
      {
        id: '5c1127d0d174af29be75cf68', // 12/70 RIP ammo pack (CanSellOnRagfair=true, banned in ragfair.json custom)
        label: 'Ragfair custom-blacklisted ammo pack (12/70 RIP)',
        check: (m) => {
          expect(String(m['Flea'])).toContain('(blacklisted)');
        },
      },
      {
        id: '57372e94245977685648d3e1', // 5.45x39mm PS gs damaged ammo pack (CanSellOnRagfair=true, damagedAmmoPacks=true)
        label: 'Ragfair damaged ammo pack (5.45 PS damaged)',
        check: (m) => {
          expect(String(m['Flea'])).toContain('(blacklisted)');
        },
      },
    ];

    for (const spec of hoverParitySpecs) {
      const liveEntity = liveIndex.get(spec.id);
      const snapEntity = snapIndex.get(spec.id);
      expect(liveEntity, `live missing ${spec.label}`).toBeDefined();
      expect(snapEntity, `snapshot missing ${spec.label}`).toBeDefined();
      expect(liveEntity!.meta, `${spec.label} live/snapshot meta drift`).toEqual(snapEntity!.meta);
      expect(liveEntity!.handbookCategoryId, `${spec.label} handbookCategoryId drift`).toBe(
        snapEntity!.handbookCategoryId
      );
      spec.check(liveEntity!.meta!);
    }

    // Full 100% live/snapshot meta parity + visual-density guardrails across all v1.1 enriched kinds
    const countDetailLines = (md: string): number =>
      md
        .split('\n')
        .filter((line) => /^\*\*[^*]+:\*\*/.test(line.trim()))
        .length;

    const sparseKinds = new Set([
      'location',
      'trader',
      'suit',
      'customization',
      'itemPreset',
    ]);
    let checkedQuests = 0;
    let checkedAreas = 0;
    let checkedRecipes = 0;
    let checkedLocations = 0;
    let checkedTraders = 0;
    let checkedSuits = 0;
    let checkedCustomizations = 0;
    let checkedPresets = 0;
    let checkedItems = 0;
    for (const snapEntity of snapIndex.getAllEntities()) {
      const liveEntity = liveIndex.get(snapEntity.id);
      if (!liveEntity || liveEntity.kind !== snapEntity.kind) {
        continue;
      }
      if (snapEntity.kind === 'quest') {
        expect(liveEntity.meta, `quest ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        checkedQuests++;
      } else if (snapEntity.kind === 'hideoutArea') {
        expect(liveEntity.meta, `hideoutArea ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        if (snapEntity.meta?.['Stages'] !== undefined) {
          expect(String(snapEntity.meta['Stages'])).toMatch(/^Max Lv [1-9]\d*$/);
        }
        checkedAreas++;
      } else if (snapEntity.kind === 'hideoutRecipe') {
        expect(liveEntity.meta, `hideoutRecipe ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        checkedRecipes++;
      } else if (snapEntity.kind === 'location') {
        expect(liveEntity.meta, `location ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        checkedLocations++;
      } else if (snapEntity.kind === 'trader') {
        expect(liveEntity.meta, `trader ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        checkedTraders++;
      } else if (snapEntity.kind === 'suit') {
        expect(liveEntity.meta, `suit ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        checkedSuits++;
      } else if (snapEntity.kind === 'customization') {
        expect(liveEntity.meta, `customization ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        checkedCustomizations++;
      } else if (snapEntity.kind === 'itemPreset') {
        expect(liveEntity.meta, `itemPreset ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        checkedPresets++;
      } else if (snapEntity.kind === 'item') {
        expect(liveEntity.meta, `item ${snapEntity.id} live/snapshot meta drift`).toEqual(
          snapEntity.meta
        );
        checkedItems++;
      }

      if (
        sparseKinds.has(liveEntity.kind) ||
        (liveEntity.kind === 'hideoutRecipe' && liveEntity.name === 'Scav Case Recipe')
      ) {
        const lines = countDetailLines(formatHoverMarkdown(liveEntity));
        expect(lines, `sparse ${liveEntity.kind}:${liveEntity.id} exceeded 4 lines`).toBeLessThanOrEqual(4);
      } else if (liveEntity.kind === 'item') {
        const lines = countDetailLines(formatHoverMarkdown(liveEntity));
        expect(lines, `item ${liveEntity.id} exceeded 9 detail lines`).toBeLessThanOrEqual(9);
      }
    }

    // Real ThermalVision & NightVision items must resolve Optic badge identically in live & snapshot
    const thermalItems = liveIndex
      .getAllEntities()
      .filter((e) => e.kind === 'item' && e.parentId === '5d21f59b6dbe99052b54ef83');
    const nvgItems = liveIndex
      .getAllEntities()
      .filter((e) => e.kind === 'item' && e.parentId === '5a2c3a9486f774688b05e574');
    expect(thermalItems.length).toBeGreaterThan(0);
    expect(nvgItems.length).toBeGreaterThan(0);
    for (const t of thermalItems) {
      expect(t.meta?.['Optic']).toBe('Thermal');
      expect(snapIndex.get(t.id)?.meta).toEqual(t.meta);
    }
    for (const n of nvgItems) {
      expect(n.meta?.['Optic']).toBe('NVG');
      expect(snapIndex.get(n.id)?.meta).toEqual(n.meta);
    }
    expect(checkedQuests).toBeGreaterThan(800);
    expect(checkedAreas).toBeGreaterThan(10);
    expect(checkedRecipes).toBeGreaterThan(100);
    expect(checkedLocations).toBeGreaterThan(10);
    expect(checkedTraders).toBeGreaterThan(8);
    expect(checkedSuits).toBeGreaterThan(50);
    expect(checkedCustomizations).toBeGreaterThan(500);
    expect(checkedPresets).toBeGreaterThan(200);
    expect(checkedItems).toBeGreaterThan(4000);

    // Structural kinds must never carry hover-stat bloat
    const structuralKinds = new Set(['itemSlot', 'itemPrototype', 'questCondition', 'questVariable']);
    for (const e of liveIndex.getAllEntities()) {
      if (structuralKinds.has(e.kind)) {
        expect(e.meta, `structural ${e.kind}:${e.id} must not carry hover meta`).toBeUndefined();
      }
    }

    // Phase 6: Kind-routed raw JSON extraction across live SPT 5.0 & v2 snapshot
    const sampleKinds = [
      'item',
      'node',
      'quest',
      'trader',
      'location',
      'handbookCategory',
      'hideoutArea',
      'hideoutRecipe',
      'itemPreset',
      'achievement',
    ] as const;

    for (const kind of sampleKinds) {
      const sample = liveIndex.getAllEntities().find((e) => e.kind === kind);
      expect(sample, `expected sample entity of kind ${kind} in live SPT 5.0`).toBeDefined();
      if (!sample) {
        continue;
      }
      const hint = {
        parentId: sample.parentId,
        mapKey: typeof sample.meta?.['MapKey'] === 'string' ? sample.meta['MapKey'] : undefined,
        configFile: typeof sample.meta?.['Config'] === 'string' ? sample.meta['Config'] : undefined,
      };
      const t0 = performance.now();
      const liveRaw = await extractRawEntity(live.dataRoot, sample.id, sample.kind, hint);
      const elapsed = performance.now() - t0;
      expect(liveRaw.found, `live raw extract failed for ${kind}/${sample.id}`).toBe(true);
      expect(() => JSON.parse(liveRaw.rawJson!)).not.toThrow();

      // Non-giant files (trader, handbookCategory, hideoutArea) must skip 30 MB items.json and stay fast
      if (kind === 'trader' || kind === 'handbookCategory' || kind === 'hideoutArea') {
        expect(elapsed, `kind-routed ${kind} extraction took ${elapsed.toFixed(1)}ms`).toBeLessThan(200);
      }

      const snapRaw = await extractRawEntity(snap50, sample.id, sample.kind, hint);
      if (kind === 'achievement') {
        expect(snapRaw.found).toBe(false);
      } else if (snapIndex.get(sample.id)) {
        expect(snapRaw.found, `snapshot raw extract failed for ${kind}/${sample.id}`).toBe(true);
        expect(() => JSON.parse(snapRaw.rawJson!)).not.toThrow();
      }
    }
  });
});

describe('Layer 2: Differential mod scan parity, game-root skip guard & non-SPT silence (skip-if-absent)', () => {
  it('achieves differential unknown-ID parity against spt-data-diff across owned & OSS SPT mods', async () => {
    const snapDir = findSnapshotsDir();
    if (!snapDir || !isSptDataDiffAvailable()) {
      console.log('[corpus] Skipped differential mod scan: snapshot dir or spt-data-diff CLI absent.');
      return;
    }

    const snap50 = findLatestSpt50Snapshot(snapDir);
    if (!snap50) {
      console.log('[corpus] Skipped differential mod scan: no 5.0.x v2 snapshot found.');
      return;
    }

    const snapIndex = new CompactIndex(await loadFromSnapshot(detectDataSource(snap50), 'en'));

    const ownedMods = [
      'keys-in-loot',
      'easy-start-pockets',
      'easy-start-unlocked',
      'loose-brass',
      'unrestricted-flea',
      'vital-stim',
      'vital-surgery',
      'spt-offraid',
      'spt-uifixes',
    ].map((name) => ({ name, dir: join(PERSONAL_ROOT, name), tier: 'owned' as const }));

    const ossMods = ['WTT-CommonLib', 'fika', 'UIFixes', 'plees-tracker'].map((name) => ({
      name,
      dir: join(OSS_ROOT, name),
      tier: 'oss' as const,
    }));

    const presentRepos = [...ownedMods, ...ossMods].filter((r) => existsSync(r.dir));
    if (presentRepos.length === 0) {
      console.log('[corpus] Skipped differential mod scan: no local SPT mod repos found.');
      return;
    }

    const batchSize = 4;
    for (let i = 0; i < presentRepos.length; i += batchSize) {
      const batch = presentRepos.slice(i, i + batchSize);
      const results = await Promise.all(
        batch.map(async (repo) => {
          const lensScan = scanWorkspaceForDiagnostics(repo.dir, snapIndex);
          const sptIds = loadWorkspaceSptIds([repo.dir]).entities;
          const diffReport = await runSptDataDiffCheck(snap50, repo.dir);
          return { repo, lensScan, sptIds, diffReport };
        })
      );

      for (const { repo, lensScan, sptIds, diffReport } of results) {
        const lensUnknownIds = new Set(
          lensScan.results.flatMap((r) => r.diagnostics.map((d) => d.id))
        );

        // spt-data-diff does not read .sptids* files; filter them so comparison stays apples-to-apples
        const diffBrokenIds = new Set(
          (diffReport.impact?.alerts ?? [])
            .filter((a) => a.kind === 'BrokenId' && typeof a.target === 'string')
            .map((a) => a.target!.toLowerCase())
            .filter((id) => !sptIds.has(id))
        );

        const extraInLens = [...lensUnknownIds].filter((id) => !diffBrokenIds.has(id));
        const extraInDiff = [...diffBrokenIds].filter((id) => !lensUnknownIds.has(id));

        console.log(
          `[corpus] ${repo.tier}/${repo.name}: files=${lensScan.filesScanned}, ` +
            `lensUnknown=${lensUnknownIds.size}, diffBroken=${diffBrokenIds.size}, ` +
            `extraLens=${extraInLens.length}, extraDiff=${extraInDiff.length}`
        );

        expect(
          extraInLens,
          `${repo.tier}/${repo.name} had lens-only unknown IDs not flagged by spt-data-diff: ${extraInLens.join(', ')}`
        ).toEqual([]);
        expect(
          extraInDiff,
          `${repo.tier}/${repo.name} missed BrokenId alerts flagged by spt-data-diff: ${extraInDiff.join(', ')}`
        ).toEqual([]);
        expect(lensScan.filesScanned).toBeGreaterThan(0);
      }
    }
  });

  it('skips D:\\SPT5.0.1 game root runtime directories in < 100 ms', () => {
    const live = findLiveSpt50DataDir();
    if (!live || !existsSync(live.gameRoot)) {
      console.log('[corpus] Skipped game-root skip guard: local SPT 5.0 game root absent.');
      return;
    }

    const t0 = performance.now();
    const discovered = discoverScannableWorkspaceFiles(live.gameRoot);
    const selfIds = collectWorkspaceSelfIds(live.gameRoot);
    const elapsedMs = performance.now() - t0;

    console.log(
      `[corpus] Game root (${live.gameRoot}): files=${discovered.length}, selfIds=${selfIds.size}, elapsed=${elapsedMs.toFixed(1)}ms`
    );

    expect(elapsedMs).toBeLessThan(100);
    for (const file of discovered) {
      const normalized = file.replace(/\\/g, '/').toLowerCase();
      expect(normalized).not.toContain('/spt_data/');
      expect(normalized).not.toContain('/spt_runtime/');
      expect(normalized).not.toContain('/escapefromtarkov_data/');
      expect(normalized).not.toContain('/bepinex/core/');
      expect(normalized).not.toContain('/bepinex/cache/');
      expect(normalized).not.toContain('/bepinex/patchers/');
      expect(normalized).not.toContain('/user/logs/');
      expect(normalized).not.toContain('/user/profiles/');
      expect(normalized).not.toContain('/user/cache/');
    }
  });

  it('produces 0 workspace signals and 0 diagnostics on non-SPT and synthetic Unity BepInEx repos', () => {
    const live = findLiveSpt50DataDir();
    const fixtureRoot = resolve(process.cwd(), 'tests', 'fixtures', 'spt50');
    const resolvedFixture = resolveSptDataPaths(fixtureRoot);
    expect(resolvedFixture).not.toBeNull();
    const index = new CompactIndex(loadFromSptData(detectDataSource(fixtureRoot), resolvedFixture!, 'en'));

    // 1. Real non-SPT repos on disk (skip any that are absent)
    for (const repoName of ['dnddash', 'eve-dash', 'spellcastersdb']) {
      const repoDir = join(PERSONAL_ROOT, repoName);
      if (!existsSync(repoDir)) {
        continue;
      }
      const signal = detectSptWorkspaceSignal({ workspaceFolders: [repoDir] });
      expect(signal.isSptWorkspace, `Non-SPT repo ${repoName} must stay quiet`).toBe(false);
      expect(signal.reasons).toEqual([]);
    }

    // 2. Synthetic Unity BepInEx repo (even when local SPT installs exist on machine)
    const unityDir = makeTempDir('corpus-unity-bepinex-');
    mkdirSync(join(unityDir, 'BepInEx', 'plugins'), { recursive: true });
    writeFileSync(
      join(unityDir, 'ValheimTweaks.csproj'),
      '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="BepInEx.Core" Version="5.4.21" /><Reference Include="UnityEngine" /></ItemGroup></Project>',
      'utf8'
    );
    const unityCode = 'public static class Ids { public const string Token = "deadbeefdeadbeefdeadbeef"; }\n';
    const unityFile = join(unityDir, 'Plugin.cs');
    writeFileSync(unityFile, unityCode, 'utf8');

    const signal = detectSptWorkspaceSignal({ workspaceFolders: [unityDir] });
    expect(signal.isSptWorkspace).toBe(false);
    expect(signal.reasons).toEqual([]);

    const diags = evaluateFileDiagnostics({
      filePath: unityFile,
      workspaceRoot: unityDir,
      text: unityCode,
      isSptWorkspace: signal.isSptWorkspace,
      index,
    });
    expect(diags).toEqual([]);

    // Confirm auto-discovery on this host can find SPT installs without leaking into the Unity repo signal
    if (live) {
      const discovered = discoverSptInstalls({
        workspaceFolders: [unityDir],
        env: { SPT_DATA_DIR: live.dataRoot },
      });
      expect(discovered.length).toBeGreaterThan(0);
      expect(detectSptWorkspaceSignal({ workspaceFolders: [unityDir] }).isSptWorkspace).toBe(false);
    }
  });
});
