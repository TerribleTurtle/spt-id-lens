import { execFileSync, spawn } from 'node:child_process';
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
    'dist/mcp-server.js',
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
      f.startsWith('.') ||
      f.includes('/.') ||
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

  // 4. Smoke-test bundled dist/mcp-server.js over live NDJSON stdio
  const mcpServerPath = join(repoRoot, 'dist', 'mcp-server.js');
  const mcpResponses = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [mcpServerPath, '--data-source', fixtureDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outLines = [];
    let buf = '';
    let stderr = '';
    let settled = false;
    const finish = (err, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (err) {
        rejectPromise(err);
      } else {
        resolvePromise(value);
      }
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(new Error(`Bundled mcp-server.js timed out. stderr=${stderr}`));
    }, 10_000);

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.length > 0) {
          try {
            outLines.push(JSON.parse(line));
          } catch (parseErr) {
            child.kill();
            finish(
              new Error(
                `Bundled mcp-server.js emitted invalid JSON line: ${line} (${parseErr instanceof Error ? parseErr.message : String(parseErr)})`
              )
            );
            return;
          }
        }
        if (outLines.length >= 2) {
          child.stdin.end();
          child.kill();
          finish(null, outLines);
          return;
        }
      }
    });
    child.on('error', (err) => {
      finish(err);
    });
    child.on('exit', (code, signal) => {
      if (!settled && outLines.length < 2) {
        finish(
          new Error(
            `Bundled mcp-server.js exited early (code=${code}, signal=${signal}). stderr=${stderr}`
          )
        );
      }
    });

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`
    );
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'spt_lookup_id', arguments: { id: '100000000000000000000002' } },
      })}\n`
    );
  });

  const lookupText = mcpResponses[1]?.result?.content?.[0]?.text ?? '';
  if (!lookupText.includes('Test Carbines Mk1')) {
    throw new Error(`Bundled mcp-server.js lookup failed: ${lookupText}`);
  }
  console.log('[package:check] Bundled MCP stdio server OK.');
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
