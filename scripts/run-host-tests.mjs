import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';
import * as esbuild from 'esbuild';

const repoRoot = resolve(process.cwd());
const fixtureSpt50 = join(repoRoot, 'tests', 'fixtures', 'spt50');
const tempRoot = mkdtempSync(join(tmpdir(), 'spt-id-lens-host-'));
const runnerOut = join(tempRoot, 'smokeRunner.cjs');

function writeSyntheticSnapshot(outPath) {
  const payload = {
    schemaVersion: 2,
    locales: {
      '100000000000000000000002 Name': 'Snap Rifle',
      '100000000000000000000002 ShortName': 'SR',
      '500000000000000000000001 Nickname': 'Snap Trader',
    },
    items: {
      '100000000000000000000002': {
        id: '100000000000000000000002',
        name: 'Snap_Rifle',
        type: 'Item',
        width: 3,
        height: 1,
        grids: [],
        props: {},
      },
    },
    economy: {
      handbookCategories: {},
      handbookItems: {},
      fleaPrices: {},
    },
    configs: {},
    locations: {},
    quests: {},
    traders: {
      '500000000000000000000001': {
        id: '500000000000000000000001',
        base: { nickname: 'Snap Trader', currency: 'RUB' },
        offers: [],
        suits: [],
        services: [],
      },
    },
    hideout: {
      settings: {},
      areas: {},
      recipes: {},
      scavRecipes: {},
      customisationGlobals: {},
      customisationSlots: {},
    },
    globals: {
      config: {},
      mastering: {},
      itemPresets: {},
    },
    bots: { core: {}, types: {} },
  };
  writeFileSync(outPath, gzipSync(Buffer.from(JSON.stringify(payload), 'utf8')));
}

try {
  // 1. Bundle extensionHost.smoke.test.ts -> CJS runner for VS Code host
  await esbuild.build({
    entryPoints: [join(repoRoot, 'tests', 'extensionHost.smoke.test.ts')],
    outfile: runnerOut,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['vscode'],
  });

  const vscodeExecutablePath = await downloadAndUnzipVSCode();
  const snapshotPath = join(tempRoot, 'synthetic.v2.json.gz');
  writeSyntheticSnapshot(snapshotPath);

  // Synthetic external WTT mod directory (used by Scenario A trusted + Scenario C untrusted trust gate)
  const extWttModDir = join(tempRoot, 'ext-wtt-mod');
  mkdirSync(join(extWttModDir, 'db', 'CustomItems'), { recursive: true });
  writeFileSync(
    join(extWttModDir, 'db', 'CustomItems', 'rifles.jsonc'),
    JSON.stringify(
      {
        f11100000000000000000001: {
          itemTplToClone: '100000000000000000000002',
          locales: {
            en: {
              name: 'WTT External Carbine',
              shortName: 'WTT-C',
              description: 'External WTT custom item',
            },
          },
        },
      },
      null,
      2
    ),
    'utf8'
  );

  // --- Scenario A: Isolated SPT mod workspace (built-in vscode.json-language-features enabled) ---
  const sptWs = join(tempRoot, 'ws-spt');
  const sptExtDir = join(tempRoot, 'ext-spt');
  const sptUserDataDir = join(tempRoot, 'user-data-spt');
  mkdirSync(join(sptWs, '.vscode'), { recursive: true });
  mkdirSync(join(sptWs, 'Server'), { recursive: true });
  mkdirSync(join(sptWs, 'src'), { recursive: true });
  mkdirSync(join(sptWs, 'logs'), { recursive: true });
  mkdirSync(join(sptWs, 'user', 'profiles'), { recursive: true });
  mkdirSync(join(sptWs, 'SPT_Data', 'database'), { recursive: true });
  mkdirSync(sptExtDir, { recursive: true });
  mkdirSync(sptUserDataDir, { recursive: true });

  writeFileSync(
    join(sptWs, '.vscode', 'settings.json'),
    JSON.stringify(
      {
        'sptIdLens.dataSource': fixtureSpt50,
        'sptIdLens.autoDetect': false,
      },
      null,
      2
    ),
    'utf8'
  );
  writeFileSync(
    join(sptWs, 'sample.jsonc'),
    [
      '{',
      '  "known": "100000000000000000000002",',
      '  "unknown": "deadbeefdeadbeefdeadbeef",',
      '  "_tpl": ""',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  writeFileSync(
    join(sptWs, 'Server', '.sptids.jsonc'),
    JSON.stringify(
      {
        schemaVersion: 1,
        cccccccccccc000000000001: 'Host Smoke Custom Item',
      },
      null,
      2
    ),
    'utf8'
  );
  writeFileSync(
    join(sptWs, 'Server', 'mod.watch.jsonc'),
    [
      '{',
      '  // keep nested watch comment',
      '  "schemaVersion": 2,',
      '  "scanDirs": ["."]',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  writeFileSync(
    join(sptWs, 'Server', 'mod.ts'),
    [
      'export const first = "aaaa00000000000000000001";',
      'export const second = "aaaa00000000000000000002";',
      '',
    ].join('\n'),
    'utf8'
  );
  writeFileSync(
    join(sptWs, 'src', 'consumer.ts'),
    'export const refId = "bbbb00000000000000000001";\n',
    'utf8'
  );
  writeFileSync(join(sptWs, 'src', 'provider.cs'), 'public class Provider {}\n', 'utf8');
  writeFileSync(
    join(sptWs, 'src', 'unopened.ts'),
    'export const brokenClosedFile = "eeee00000000000000000001";\n',
    'utf8'
  );
  writeFileSync(
    join(sptWs, 'logs', 'server.log'),
    [
      '[2026-12-27] [ERROR] http://127.0.0.1:6969/item/100000000000000000000002 failed',
      '// trace cccccccccccc000000000001 unknown deadbeefdeadbeefdeadbeef',
      '',
    ].join('\n'),
    'utf8'
  );
  writeFileSync(
    join(sptWs, 'user', 'profiles', 'profile.json'),
    JSON.stringify({ _tpl: 'eeee00000000000000000099' }),
    'utf8'
  );
  writeFileSync(
    join(sptWs, 'SPT_Data', 'database', 'fake.json'),
    JSON.stringify({ _tpl: 'eeee00000000000000000098' }),
    'utf8'
  );

  const sptSentinel = join(tempRoot, 'sentinel-spt.json');
  console.log('[test:host] Running Scenario A: SPT workspace E2E matrix...');
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: repoRoot,
    extensionTestsPath: runnerOut,
    extensionTestsEnv: {
      SPT_ID_LENS_HOST_SCENARIO: 'spt-workspace',
      SPT_ID_LENS_TEST_FIXTURE: fixtureSpt50,
      SPT_ID_LENS_TEST_SNAPSHOT: snapshotPath,
      SPT_ID_LENS_TEST_WTT_MOD: extWttModDir,
      SPT_ID_LENS_SENTINEL_FILE: sptSentinel,
    },
    launchArgs: [
      sptWs,
      '--extensions-dir',
      sptExtDir,
      '--user-data-dir',
      sptUserDataDir,
    ],
  });
  if (!existsSync(sptSentinel)) {
    throw new Error('Scenario A exited without running extension host tests (missing sentinel).');
  }
  const sptResult = JSON.parse(readFileSync(sptSentinel, 'utf8'));
  if (!sptResult.ok || sptResult.scenario !== 'spt-workspace') {
    throw new Error(`Unexpected Scenario A sentinel: ${JSON.stringify(sptResult)}`);
  }

  // --- Scenario B: Non-SPT workspace with Global sptIdLens.dataSource set ---
  const nonSptWs = join(tempRoot, 'ws-non-spt');
  const nonSptExtDir = join(tempRoot, 'ext-non-spt');
  const nonSptUserDataDir = join(tempRoot, 'user-data-non-spt');
  mkdirSync(nonSptWs, { recursive: true });
  mkdirSync(nonSptExtDir, { recursive: true });
  mkdirSync(join(nonSptUserDataDir, 'User'), { recursive: true });

  writeFileSync(
    join(nonSptUserDataDir, 'User', 'settings.json'),
    JSON.stringify(
      {
        'sptIdLens.dataSource': fixtureSpt50,
        'sptIdLens.autoDetect': false,
      },
      null,
      2
    ),
    'utf8'
  );
  writeFileSync(
    join(nonSptWs, 'package.json'),
    JSON.stringify({ name: 'shop-api', dependencies: { mongodb: '^6.0.0' } }, null, 2),
    'utf8'
  );
  writeFileSync(
    join(nonSptWs, 'UnityMod.csproj'),
    '<Project><ItemGroup><PackageReference Include="BepInEx.Core" Version="5.4.21" /></ItemGroup></Project>\n',
    'utf8'
  );
  writeFileSync(
    join(nonSptWs, 'app.json'),
    [
      '{',
      '  "known": "100000000000000000000002",',
      '  "unknown": "deadbeefdeadbeefdeadbeef"',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  const nonSptSentinel = join(tempRoot, 'sentinel-non-spt.json');
  console.log('[test:host] Running Scenario B: Non-SPT workspace silence with Global dataSource...');
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: repoRoot,
    extensionTestsPath: runnerOut,
    extensionTestsEnv: {
      SPT_ID_LENS_HOST_SCENARIO: 'non-spt-global',
      SPT_ID_LENS_SENTINEL_FILE: nonSptSentinel,
    },
    launchArgs: [
      nonSptWs,
      '--extensions-dir',
      nonSptExtDir,
      '--user-data-dir',
      nonSptUserDataDir,
    ],
  });
  if (!existsSync(nonSptSentinel)) {
    throw new Error('Scenario B exited without running extension host tests (missing sentinel).');
  }
  const nonSptResult = JSON.parse(readFileSync(nonSptSentinel, 'utf8'));
  if (!nonSptResult.ok || nonSptResult.scenario !== 'non-spt-global') {
    throw new Error(`Unexpected Scenario B sentinel: ${JSON.stringify(nonSptResult)}`);
  }

  // --- Scenario C: Untrusted Workspace / Restricted Mode (spawn directly WITHOUT --disable-workspace-trust) ---
  const untrustedWs = join(tempRoot, 'ws-untrusted');
  const untrustedExtDir = join(tempRoot, 'ext-untrusted');
  const untrustedUserDataDir = join(tempRoot, 'user-data-untrusted');
  mkdirSync(join(untrustedWs, '.vscode'), { recursive: true });
  mkdirSync(untrustedExtDir, { recursive: true });
  mkdirSync(join(untrustedUserDataDir, 'User'), { recursive: true });

  // Global user settings enable trust + point to fixture dataSource AND attempt external/mod indexing
  // (external/mod indexing MUST remain blocked in Restricted Mode even when set globally).
  writeFileSync(
    join(untrustedUserDataDir, 'User', 'settings.json'),
    JSON.stringify(
      {
        'security.workspace.trust.enabled': true,
        'security.workspace.trust.startupPrompt': 'never',
        'sptIdLens.dataSource': fixtureSpt50,
        'sptIdLens.autoDetect': false,
        'sptIdLens.extraIdFiles': [extWttModDir],
        'sptIdLens.indexInstalledMods': true,
      },
      null,
      2
    ),
    'utf8'
  );
  // Untrusted workspace also tries to inject dataSource, extraIdFiles & .env
  writeFileSync(
    join(untrustedWs, '.vscode', 'settings.json'),
    JSON.stringify(
      {
        'sptIdLens.dataSource': fixtureSpt50,
        'sptIdLens.extraIdFiles': [extWttModDir],
        'sptIdLens.indexInstalledMods': true,
      },
      null,
      2
    ),
    'utf8'
  );
  writeFileSync(join(untrustedWs, '.env'), `SPT_DATA_DIR=${fixtureSpt50}\n`, 'utf8');
  writeFileSync(
    join(untrustedWs, '.sptids.jsonc'),
    JSON.stringify({ schemaVersion: 1, cccccccccccc000000000099: 'Local Untrusted Custom' }, null, 2),
    'utf8'
  );

  const untrustedSentinel = join(tempRoot, 'sentinel-untrusted.json');
  console.log('[test:host] Running Scenario C: Untrusted workspace (Restricted Mode) trust gate...');
  const untrustedLaunch = spawnSync(
    vscodeExecutablePath,
    [
      untrustedWs,
      '--no-sandbox',
      '--disable-gpu-sandbox',
      '--disable-updates',
      '--skip-welcome',
      '--skip-release-notes',
      '--extensions-dir',
      untrustedExtDir,
      '--user-data-dir',
      untrustedUserDataDir,
      `--extensionDevelopmentPath=${repoRoot}`,
      `--extensionTestsPath=${runnerOut}`,
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        SPT_ID_LENS_HOST_SCENARIO: 'untrusted-workspace',
        SPT_ID_LENS_TEST_WTT_MOD: extWttModDir,
        SPT_ID_LENS_SENTINEL_FILE: untrustedSentinel,
      },
    }
  );
  if (untrustedLaunch.error) {
    throw untrustedLaunch.error;
  }
  if (untrustedLaunch.status !== 0) {
    throw new Error(`Scenario C exited with code ${untrustedLaunch.status}`);
  }
  if (!existsSync(untrustedSentinel)) {
    throw new Error('Scenario C exited without running extension host tests (missing sentinel).');
  }
  const untrustedResult = JSON.parse(readFileSync(untrustedSentinel, 'utf8'));
  if (!untrustedResult.ok || untrustedResult.scenario !== 'untrusted-workspace') {
    throw new Error(`Unexpected Scenario C sentinel: ${JSON.stringify(untrustedResult)}`);
  }

  // --- Scenario D: Explicit SPT_DATA_DIR auto-detect precedence + Status sidebar install label ---
  const envAutoWs = join(tempRoot, 'ws-env-auto');
  const envAutoExtDir = join(tempRoot, 'ext-env-auto');
  const envAutoUserDataDir = join(tempRoot, 'user-data-env-auto');
  mkdirSync(join(envAutoWs, '.vscode'), { recursive: true });
  mkdirSync(envAutoExtDir, { recursive: true });
  mkdirSync(envAutoUserDataDir, { recursive: true });

  writeFileSync(
    join(envAutoWs, '.vscode', 'settings.json'),
    JSON.stringify(
      {
        'sptIdLens.autoDetect': true,
      },
      null,
      2
    ),
    'utf8'
  );
  writeFileSync(
    join(envAutoWs, '.sptids.jsonc'),
    JSON.stringify({ schemaVersion: 1, cccccccccccc000000000088: 'Env Auto Custom' }, null, 2),
    'utf8'
  );
  writeFileSync(
    join(envAutoWs, 'sample.jsonc'),
    '{\n  "known": "100000000000000000000002"\n}\n',
    'utf8'
  );

  const envAutoSentinel = join(tempRoot, 'sentinel-env-auto.json');
  console.log('[test:host] Running Scenario D: Explicit SPT_DATA_DIR auto-detect precedence...');
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: repoRoot,
    extensionTestsPath: runnerOut,
    extensionTestsEnv: {
      SPT_ID_LENS_HOST_SCENARIO: 'explicit-env-autodetect',
      SPT_DATA_DIR: fixtureSpt50,
      SPT_ID_LENS_SENTINEL_FILE: envAutoSentinel,
    },
    launchArgs: [
      envAutoWs,
      '--extensions-dir',
      envAutoExtDir,
      '--user-data-dir',
      envAutoUserDataDir,
    ],
  });
  if (!existsSync(envAutoSentinel)) {
    throw new Error('Scenario D exited without running extension host tests (missing sentinel).');
  }
  const envAutoResult = JSON.parse(readFileSync(envAutoSentinel, 'utf8'));
  if (!envAutoResult.ok || envAutoResult.scenario !== 'explicit-env-autodetect') {
    throw new Error(`Unexpected Scenario D sentinel: ${JSON.stringify(envAutoResult)}`);
  }

  console.log('[test:host] PASS');
} finally {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}
