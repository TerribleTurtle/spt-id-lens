import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runTests } from '@vscode/test-electron';
import * as esbuild from 'esbuild';

const repoRoot = resolve(process.cwd());
const fixtureSpt50 = join(repoRoot, 'tests', 'fixtures', 'spt50');
const tempRoot = mkdtempSync(join(tmpdir(), 'spt-id-lens-host-'));
const workspaceDir = join(tempRoot, 'workspace');
const runnerOut = join(tempRoot, 'smokeRunner.cjs');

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

  // 2. Prepare clean-room SPT workspace with workspace settings pointing to synthetic fixture
  mkdirSync(join(workspaceDir, '.vscode'), { recursive: true });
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
    join(workspaceDir, '.sptids.jsonc'),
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

  // 3. Launch VS Code Extension Host smoke test
  await runTests({
    extensionDevelopmentPath: repoRoot,
    extensionTestsPath: runnerOut,
    launchArgs: [workspaceDir, '--disable-extensions'],
  });
  console.log('[test:host] PASS');
} finally {
  try {
    rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // ignore cleanup error
  }
}
