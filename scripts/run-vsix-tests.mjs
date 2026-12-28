import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  downloadAndUnzipVSCode,
  resolveCliArgsFromVSCodeExecutablePath,
  runTests,
} from '@vscode/test-electron';
import {
  buildHostTestRunner,
  runNodeScript,
  runVscePackage,
  smokeTestMcpStdio,
} from './lib/packaging.mjs';

const repoRoot = resolve(process.cwd());
const fixtureSpt50 = join(repoRoot, 'tests', 'fixtures', 'spt50');
const tempRoot = mkdtempSync(join(tmpdir(), 'spt-id-lens-vsix-'));
const vsixPath = join(tempRoot, 'spt-id-lens-blackbox.vsix');
const extDir = join(tempRoot, 'extensions');
const userDataDir = join(tempRoot, 'user-data');
const workspaceDir = join(tempRoot, 'workspace');
const runnerOut = join(tempRoot, 'vsixRunner.cjs');

try {
  // 1. Ensure dist/ bundles are fresh and package .vsix into temp directory
  runNodeScript(repoRoot, 'esbuild.mjs');
  runVscePackage(repoRoot, vsixPath);

  // 2. Bundle black-box host test runner
  await buildHostTestRunner(repoRoot, runnerOut);

  // 3. Install built .vsix into isolated extensions dir (zero repo src/node_modules)
  mkdirSync(extDir, { recursive: true });
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(join(workspaceDir, '.vscode'), { recursive: true });

  const vscodeExecutablePath = await downloadAndUnzipVSCode();
  const [cliPath] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutablePath);
  if (!cliPath) {
    throw new Error('Failed to resolve VS Code CLI path from downloaded test executable.');
  }

  const cliArgs = [
    '--extensions-dir',
    extDir,
    '--user-data-dir',
    userDataDir,
    '--install-extension',
    vsixPath,
    '--force',
  ];
  const installResult = spawnSync(
    process.platform === 'win32' ? 'cmd.exe' : cliPath,
    process.platform === 'win32' ? ['/d', '/c', 'call', cliPath, ...cliArgs] : cliArgs,
    {
      encoding: 'utf8',
      stdio: 'inherit',
    }
  );
  if (installResult.status !== 0) {
    throw new Error(`Installing .vsix into isolated extensions dir failed (exit ${installResult.status}).`);
  }

  // 4. Prepare clean-room SPT workspace
  writeFileSync(
    join(workspaceDir, '.vscode', 'settings.json'),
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
    join(workspaceDir, 'sample.jsonc'),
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

  // 5. Launch Extension Host strictly against the installed .vsix
  // VS Code only executes --extensionTestsPath when --extensionDevelopmentPath is present,
  // so pass an empty temp folder containing no extension manifest while terribleturtle.spt-id-lens
  // is loaded solely from the isolated --extensions-dir where the .vsix was installed.
  const emptyDevDir = join(tempRoot, 'empty-dev');
  const sentinelFile = join(tempRoot, 'sentinel-vsix.json');
  mkdirSync(emptyDevDir, { recursive: true });

  console.log('[test:vsix] Running black-box smoke against installed .vsix...');
  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: emptyDevDir,
    extensionTestsPath: runnerOut,
    extensionTestsEnv: {
      SPT_ID_LENS_HOST_SCENARIO: 'vsix-blackbox',
      SPT_ID_LENS_EXPECTED_EXT_DIR: extDir,
      SPT_ID_LENS_SENTINEL_FILE: sentinelFile,
    },
    launchArgs: [
      workspaceDir,
      '--extensions-dir',
      extDir,
      '--user-data-dir',
      userDataDir,
    ],
  });

  if (!existsSync(sentinelFile)) {
    throw new Error('VSIX black-box test exited without running extension host tests (missing sentinel).');
  }
  const sentinel = JSON.parse(readFileSync(sentinelFile, 'utf8'));
  if (!sentinel.ok || sentinel.scenario !== 'vsix-blackbox') {
    throw new Error(`Unexpected VSIX sentinel: ${JSON.stringify(sentinel)}`);
  }
  console.log(`[test:vsix] Verified installed extension at: ${sentinel.extensionPath}`);

  // 6. Verify bundled dist/mcp-server.js directly inside the installed .vsix extension directory
  const installedMcpPath = join(sentinel.extensionPath, 'dist', 'mcp-server.js');
  if (!existsSync(installedMcpPath)) {
    throw new Error(`Missing bundled dist/mcp-server.js in installed .vsix at ${installedMcpPath}`);
  }
  await smokeTestMcpStdio(
    installedMcpPath,
    ['--data-source', fixtureSpt50, '--workspace', workspaceDir],
    'Installed VSIX mcp-server.js'
  );

  console.log('[test:vsix] Installed VSIX MCP stdio server OK.');
  console.log('[test:vsix] PASS');
} finally {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}
