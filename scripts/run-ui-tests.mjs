import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import { runNodeScript } from './lib/packaging.mjs';

const repoRoot = resolve(process.cwd());
const defaultScreenshotDir = join(repoRoot, 'out', 'ui-screenshots');
const customScreenshotDir = process.env.SPT_ID_LENS_UI_SCREENSHOT_DIR?.trim();
const screenshotDir = resolve(customScreenshotDir || defaultScreenshotDir);

if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  console.error(
    '[test:ui] No graphical display detected on Linux. Run with: xvfb-run -a -s "-screen 0 1440x900x24" npm run test:ui'
  );
  process.exit(1);
}

// 1. Keep dist/ bundles fresh before launching Electron (matches run-vsix-tests.mjs)
runNodeScript(repoRoot, 'esbuild.mjs');

// 2. Resolve cached VS Code Electron binary via @vscode/test-electron
const vscodeExecutablePath = await downloadAndUnzipVSCode();

// 3. Prepare screenshot directory (only wipe the managed default folder, never a custom path)
if (!customScreenshotDir) {
  rmSync(screenshotDir, { recursive: true, force: true });
}
mkdirSync(screenshotDir, { recursive: true });

// 4. Invoke @playwright/test CLI via Node directly (no cmd.exe metacharacter quoting hazards)
const require = createRequire(import.meta.url);
const playwrightCliPath = require.resolve('@playwright/test/cli');
const forwardedArgs = process.argv.slice(2);
const pwArgs = [playwrightCliPath, 'test', '-c', 'playwright.config.ts', ...forwardedArgs];

const childEnv = {
  ...process.env,
  SPT_ID_LENS_VSCODE_EXECUTABLE: vscodeExecutablePath,
  SPT_ID_LENS_UI_SCREENSHOT_DIR: screenshotDir,
};
delete childEnv.ELECTRON_RUN_AS_NODE;

console.log(`[test:ui] VS Code binary: ${vscodeExecutablePath}`);
console.log(`[test:ui] Screenshots:    ${screenshotDir}`);

const result = spawnSync(process.execPath, pwArgs, {
  cwd: repoRoot,
  env: childEnv,
  stdio: 'inherit',
});

if (result.error) {
  throw result.error;
}

console.log(`[test:ui] Screenshots saved to: ${screenshotDir}`);
process.exit(result.status ?? 1);
