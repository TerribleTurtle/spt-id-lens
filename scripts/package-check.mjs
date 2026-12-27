import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';

const MAX_VSIX_BYTES = 500 * 1024; // 500 KB budget
const repoRoot = resolve(process.cwd());
const tempDir = mkdtempSync(join(tmpdir(), 'spt-id-lens-pkg-'));
const vsixPath = join(tempDir, 'spt-id-lens-check.vsix');

function fail(msg) {
  console.error(`[package:check] FAIL: ${msg}`);
  process.exitCode = 1;
}

try {
  // 1. Package .vsix with vsce (--no-dependencies because esbuild bundles runtime deps)
  const vsceBin = join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vsce.cmd' : 'vsce'
  );
  execFileSync(
    process.platform === 'win32' ? 'cmd.exe' : vsceBin,
    process.platform === 'win32'
      ? ['/c', vsceBin, 'package', '--no-dependencies', '--out', vsixPath]
      : ['package', '--no-dependencies', '--out', vsixPath],
    { cwd: repoRoot, stdio: 'inherit' }
  );

  if (!existsSync(vsixPath)) {
    throw new Error(`Expected .vsix output at ${vsixPath}`);
  }

  const sizeBytes = statSync(vsixPath).size;
  const sizeKb = (sizeBytes / 1024).toFixed(1);
  console.log(`[package:check] Built .vsix: ${sizeKb} KB (limit: 500.0 KB)`);
  if (sizeBytes >= MAX_VSIX_BYTES) {
    throw new Error(`.vsix size ${sizeKb} KB exceeded 500 KB budget.`);
  }

  // 2. Inspect .vsix zip entries via vsce ls
  const lsOut = execFileSync(
    process.platform === 'win32' ? 'cmd.exe' : vsceBin,
    process.platform === 'win32' ? ['/c', vsceBin, 'ls'] : ['ls'],
    { cwd: repoRoot, encoding: 'utf8' }
  );
  const files = lsOut
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\\/g, '/'))
    .filter((l) => l.length > 0);

  const required = [
    'dist/extension.js',
    'dist/indexer.worker.js',
    'schemas/sptids.v1.schema.json',
    'assets/icon.png',
    'assets/sidebar-icon.svg',
    'package.json',
    'LICENSE',
    'README.md',
  ];
  for (const req of required) {
    if (!files.includes(req)) {
      throw new Error(`Missing required file in .vsix: ${req}`);
    }
  }

  const forbidden = files.filter(
    (f) =>
      f.endsWith('.json.gz') ||
      f.includes('SPT_Data') ||
      f.endsWith('items.json') ||
      f.endsWith('quests.json') ||
      f.startsWith('tests/') ||
      f.startsWith('src/')
  );
  if (forbidden.length > 0) {
    throw new Error(`Forbidden files found in .vsix: ${forbidden.join(', ')}`);
  }

  // 3. Smoke-test bundled dist/indexer.worker.js inside a real Node worker_threads Worker
  const fixtureDir = join(repoRoot, 'tests', 'fixtures', 'spt50');
  if (!existsSync(fixtureDir)) {
    throw new Error(`Clean-room fixture missing: ${fixtureDir}`);
  }

  const workerPath = join(repoRoot, 'dist', 'indexer.worker.js');
  const workerResult = await new Promise((resolvePromise, rejectPromise) => {
    const worker = new Worker(workerPath);
    const timer = setTimeout(() => {
      void worker.terminate();
      rejectPromise(new Error('Bundled indexer.worker.js timed out after 10s'));
    }, 10_000);

    worker.on('message', (msg) => {
      clearTimeout(timer);
      void worker.terminate();
      resolvePromise(msg);
    });
    worker.on('error', (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });
    worker.postMessage({
      type: 'load',
      requestId: 1,
      sourcePath: fixtureDir,
      locale: 'en',
      cacheDir: join(tempDir, 'cache'),
    });
  });

  if (workerResult.type !== 'loaded') {
    throw new Error(`Bundled worker returned error: ${workerResult.message}`);
  }
  if (workerResult.payload.summary.entityCount < 10) {
    throw new Error(
      `Expected >= 10 entities from synthetic fixture, got ${workerResult.payload.summary.entityCount}`
    );
  }
  console.log(
    `[package:check] Bundled worker OK: ${workerResult.payload.summary.entityCount} entities in ${workerResult.payload.summary.elapsedMs} ms.`
  );
  console.log('[package:check] PASS');
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}
