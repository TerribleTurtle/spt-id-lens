import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runVscePackage, verifyPackagedVsix } from './lib/packaging.mjs';

const repoRoot = resolve(process.cwd());
const tempDir = mkdtempSync(join(tmpdir(), 'spt-id-lens-pkg-'));
const vsixPath = join(tempDir, 'spt-id-lens-check.vsix');

try {
  runVscePackage(repoRoot, vsixPath);
  await verifyPackagedVsix(repoRoot, vsixPath, { logPrefix: '[package:check]' });
  console.log('[package:check] PASS');
} catch (err) {
  console.error(`[package:check] FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  try {
    rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore cleanup failure
  }
}
