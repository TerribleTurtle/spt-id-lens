import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as esbuild from 'esbuild';

const MAX_VSIX_BYTES = 500 * 1024; // 500 KB budget

const REQUIRED_VSIX_FILES = [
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

export function assertLinuxDisplay(logPrefix, npmScript) {
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    console.error(
      `${logPrefix} No graphical display detected on Linux. Run with: xvfb-run -a -s "-screen 0 1440x900x24" npm run ${npmScript}`
    );
    process.exit(1);
  }
}

export function assertTestSentinel(sentinelPath, expectedScenario, label) {
  if (!existsSync(sentinelPath)) {
    throw new Error(`${label} exited without running extension host tests (missing sentinel).`);
  }
  const result = JSON.parse(readFileSync(sentinelPath, 'utf8'));
  if (!result.ok || result.scenario !== expectedScenario) {
    throw new Error(`Unexpected ${label} sentinel: ${JSON.stringify(result)}`);
  }
  return result;
}

export function runNodeScript(repoRoot, scriptRelPath) {
  execFileSync(process.execPath, [join(repoRoot, scriptRelPath)], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
}

function resolveVsceBin(repoRoot) {
  const vsceBin = join(
    repoRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vsce.cmd' : 'vsce'
  );
  if (!existsSync(vsceBin)) {
    throw new Error(`Missing vsce binary at ${vsceBin}. Run 'npm ci' first.`);
  }
  return vsceBin;
}

function assertDistBundlesExist(repoRoot) {
  for (const rel of ['dist/extension.js', 'dist/indexer.worker.js', 'dist/mcp-server.js']) {
    if (!existsSync(join(repoRoot, rel))) {
      throw new Error("Missing bundled dist/*.js files. Run 'npm run build' before packaging.");
    }
  }
}

export function runVscePackage(repoRoot, outPath, { checkDist = false } = {}) {
  if (checkDist) {
    assertDistBundlesExist(repoRoot);
  }
  const vsceBin = resolveVsceBin(repoRoot);
  execFileSync(
    process.platform === 'win32' ? 'cmd.exe' : vsceBin,
    process.platform === 'win32'
      ? ['/d', '/c', 'call', vsceBin, 'package', '--no-dependencies', '--out', outPath]
      : ['package', '--no-dependencies', '--out', outPath],
    { cwd: repoRoot, stdio: 'inherit' }
  );
  if (!existsSync(outPath)) {
    throw new Error(`Expected .vsix output at ${outPath}`);
  }
  return statSync(outPath).size;
}

function runVsceLs(repoRoot) {
  const vsceBin = resolveVsceBin(repoRoot);
  const lsOut = execFileSync(
    process.platform === 'win32' ? 'cmd.exe' : vsceBin,
    process.platform === 'win32' ? ['/d', '/c', 'call', vsceBin, 'ls'] : ['ls'],
    { cwd: repoRoot, encoding: 'utf8' }
  );
  return lsOut
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/\\/g, '/'))
    .filter((l) => l.length > 0);
}

export function assertVsixSize(vsixPath) {
  const sizeBytes = statSync(vsixPath).size;
  const sizeKb = (sizeBytes / 1024).toFixed(1);
  if (sizeBytes <= 0 || sizeBytes >= MAX_VSIX_BYTES) {
    throw new Error(
      `VSIX size ${sizeKb} KB is outside valid range (0 < size < ${(MAX_VSIX_BYTES / 1024).toFixed(1)} KB)`
    );
  }
  return { sizeBytes, sizeKb };
}

export async function buildHostTestRunner(repoRoot, outfile) {
  await esbuild.build({
    entryPoints: [join(repoRoot, 'tests', 'extensionHost.smoke.test.ts')],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'cjs',
    external: ['vscode'],
  });
}

export async function smokeTestMcpStdio(
  mcpScriptPath,
  args,
  label = 'Bundled mcp-server.js'
) {
  const mcpResponses = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [mcpScriptPath, ...args], {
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
      finish(new Error(`${label} timed out. stderr=${stderr}`));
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
                `${label} emitted invalid JSON line: ${line} (${parseErr instanceof Error ? parseErr.message : String(parseErr)})`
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
            `${label} exited early (code=${code}, signal=${signal}). stderr=${stderr}`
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
    throw new Error(`${label} lookup failed: ${lookupText}`);
  }
  return mcpResponses;
}

export async function verifyPackagedVsix(
  repoRoot,
  vsixPath,
  { logPrefix = '[package:check]' } = {}
) {
  const { sizeKb } = assertVsixSize(vsixPath);
  console.log(
    `${logPrefix} Built .vsix: ${sizeKb} KB (limit: ${(MAX_VSIX_BYTES / 1024).toFixed(1)} KB)`
  );

  const files = runVsceLs(repoRoot);
  for (const req of REQUIRED_VSIX_FILES) {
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

  const fixtureDir = join(repoRoot, 'tests', 'fixtures', 'spt50');
  if (!existsSync(fixtureDir)) {
    throw new Error(`Clean-room fixture missing: ${fixtureDir}`);
  }

  const cacheDir = mkdtempSync(join(tmpdir(), 'spt-id-lens-worker-smoke-'));
  try {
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
        cacheDir,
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
      `${logPrefix} Bundled worker OK: ${workerResult.payload.summary.entityCount} entities in ${workerResult.payload.summary.elapsedMs} ms.`
    );
  } finally {
    try {
      rmSync(cacheDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
  }

  const mcpServerPath = join(repoRoot, 'dist', 'mcp-server.js');
  await smokeTestMcpStdio(mcpServerPath, ['--data-source', fixtureDir], 'Bundled mcp-server.js');
  console.log(`${logPrefix} Bundled MCP stdio server OK.`);
}
