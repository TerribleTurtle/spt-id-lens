import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';
import { CompactIndex } from '../src/core/compactIndex.js';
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
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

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
    .sort((a, b) => a.localeCompare(b));
  const picked = files[files.length - 1];
  return picked ? join(dir, picked) : null;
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
  it('validates v1 snapshot rejection and loads 4.1.6, 4.1.7, and 5.0.0 v2 snapshots cleanly', async () => {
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

  it('verifies 16-domain parity between 5.0.0 v2 snapshot and live SPT 5.0 SPT_Data plus live-only achievements and mainQuestNotes', async () => {
    const snapDir = findSnapshotsDir();
    const live = findLiveSpt50DataDir();
    if (!snapDir || !live) {
      console.log('[corpus] Skipped snapshot-vs-live parity: local snapshot or SPT 5.0 SPT_Data absent.');
      return;
    }

    const snap50 = findSnapshotFile(snapDir, /^spt-5\.0\.0-release.*\.v2\.json\.gz$/i) ??
      findSnapshotFile(snapDir, /^spt-5\.0\.0.*\.v2\.json\.gz$/i);
    if (!snap50) {
      console.log('[corpus] Skipped snapshot-vs-live parity: no 5.0.0 v2 snapshot found.');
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
      `[corpus] 5.0.0 parity OK: snap=${snapIndex.getEntityCount()}, live=${liveIndex.getEntityCount()}, ` +
        `liveAchievements=${liveAchievements} (snap=${snapAchievements})`
    );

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

    const snap50 =
      findSnapshotFile(snapDir, /^spt-5\.0\.0-release.*\.v2\.json\.gz$/i) ??
      findSnapshotFile(snapDir, /^spt-5\.0\.0.*\.v2\.json\.gz$/i);
    if (!snap50) {
      console.log('[corpus] Skipped differential mod scan: no 5.0.0 v2 snapshot found.');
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

  it('skips D:\\real5 game root runtime directories in < 100 ms', () => {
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
