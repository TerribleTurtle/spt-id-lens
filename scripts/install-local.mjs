import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runNodeScript, runVscePackage, verifyPackagedVsix } from './lib/packaging.mjs';

const repoRoot = resolve(process.cwd());
const dryRun = process.argv.includes('--dry-run');
const cliArgIdx = process.argv.indexOf('--cli');
const explicitCli = cliArgIdx >= 0 ? process.argv[cliArgIdx + 1] : undefined;

function findCodeCli() {
  if (explicitCli && explicitCli.trim().length > 0) {
    return explicitCli.trim();
  }

  const pathCandidates =
    process.platform === 'win32'
      ? ['code.cmd', 'code-insiders.cmd', 'codium.cmd', 'cursor.cmd', 'antigravity.cmd']
      : ['code', 'code-insiders', 'codium', 'cursor', 'antigravity'];

  for (const cmd of pathCandidates) {
    const res = spawnSync(
      process.platform === 'win32' ? 'cmd.exe' : cmd,
      process.platform === 'win32' ? ['/d', '/c', 'call', cmd, '--version'] : ['--version'],
      { stdio: 'pipe' }
    );
    if (res.status === 0) {
      return cmd;
    }
  }

  if (process.platform === 'win32') {
    const localAppData = process.env['LOCALAPPDATA'] ?? '';
    const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const knownPaths = [
      join(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'code.cmd'),
      join(programFiles, 'Microsoft VS Code', 'bin', 'code.cmd'),
      join(localAppData, 'Programs', 'Microsoft VS Code Insiders', 'bin', 'code-insiders.cmd'),
      join(localAppData, 'Programs', 'VSCodium', 'bin', 'codium.cmd'),
      join(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin', 'cursor.cmd'),
      join(localAppData, 'Programs', 'Antigravity', 'bin', 'antigravity.cmd'),
    ];
    for (const candidate of knownPaths) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const version = typeof pkg.version === 'string' ? pkg.version : '0.0.0';
const outDir = join(repoRoot, 'out');
const vsixPath = join(outDir, `spt-id-lens-${version}.vsix`);

// 1. Build bundles, package a single .vsix into out/, and run the package hygiene gate on it
console.log('[install:local] Building extension bundles...');
runNodeScript(repoRoot, 'esbuild.mjs');
mkdirSync(outDir, { recursive: true });
console.log('[install:local] Packaging and verifying .vsix...');
runVscePackage(repoRoot, vsixPath);
await verifyPackagedVsix(repoRoot, vsixPath, { logPrefix: '[install:local]' });
console.log(`[install:local] Ready: ${vsixPath}`);

const codeCli = findCodeCli();
if (dryRun) {
  console.log(
    `[install:local] Dry run complete (VS Code CLI: ${codeCli ?? 'not detected on PATH'}).`
  );
  process.exit(0);
}

if (!codeCli) {
  console.error(
    `[install:local] Could not locate VS Code CLI (code / code-insiders). Install manually via Extensions -> "Install from VSIX..." using:\n  ${vsixPath}`
  );
  process.exit(1);
}

console.log(`[install:local] Installing ${vsixPath} via ${codeCli}...`);
const installArgs = ['--install-extension', vsixPath, '--force'];
const installRes = spawnSync(
  process.platform === 'win32' ? 'cmd.exe' : codeCli,
  process.platform === 'win32' ? ['/d', '/c', 'call', codeCli, ...installArgs] : installArgs,
  {
    stdio: 'inherit',
  }
);
if (installRes.status !== 0) {
  process.exit(installRes.status ?? 1);
}

console.log(
  '[install:local] Installed successfully. Run "Developer: Reload Window" in VS Code to load the updated extension.'
);
