import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Locator,
  type Page,
} from '@playwright/test';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';

export const REPO_ROOT = resolve(process.cwd());
export const FIXTURE_SPT50 = join(REPO_ROOT, 'tests', 'fixtures', 'spt50');

export interface VsCodeUiSession {
  readonly app: ElectronApplication;
  readonly page: Page;
  readonly workspaceDir: string;
  readonly tempRoot: string;
  readonly close: () => Promise<void>;
}

export interface LaunchVsCodeOptions {
  readonly workspaceDir: string;
  readonly tempRoot: string;
  readonly userSettings?: Readonly<Record<string, unknown>>;
  readonly extraArgs?: readonly string[];
  readonly disableWorkspaceTrust?: boolean;
}

export interface SptWorkspaceOptions {
  readonly withInstalledMod?: boolean;
  readonly unconfigured?: boolean;
}

export interface TempWorkspace {
  readonly tempRoot: string;
  readonly workspaceDir: string;
  readonly dataSourcePath: string;
}

export function getScreenshotDir(): string {
  const dir = resolve(
    process.env['SPT_ID_LENS_UI_SCREENSHOT_DIR'] ||
      join(REPO_ROOT, 'out', 'ui-screenshots')
  );
  mkdirSync(dir, { recursive: true });
  return dir;
}

export async function captureScreenshot(page: Page, filename: string): Promise<string> {
  const outPath = join(
    getScreenshotDir(),
    filename.endsWith('.png') ? filename : `${filename}.png`
  );
  await page.screenshot({ path: outPath, animations: 'disabled' });
  return outPath;
}

export function createSptWorkspace(options: SptWorkspaceOptions = {}): TempWorkspace {
  const tempRoot = mkdtempSync(join(tmpdir(), 'spt-id-lens-ui-spt-'));
  const workspaceDir = join(tempRoot, 'workspace');
  mkdirSync(join(workspaceDir, '.vscode'), { recursive: true });

  let dataSourcePath = FIXTURE_SPT50;
  if (options.withInstalledMod) {
    const clonedSptRoot = join(tempRoot, 'spt-install');
    cpSync(FIXTURE_SPT50, clonedSptRoot, { recursive: true });
    const modDir = join(clonedSptRoot, 'user', 'mods', 'SyntheticWttMod', 'db', 'CustomItems');
    mkdirSync(modDir, { recursive: true });
    writeFileSync(
      join(modDir, 'rifles.jsonc'),
      JSON.stringify(
        {
          f11100000000000000000001: {
            itemTplToClone: '100000000000000000000002',
            locales: {
              en: {
                name: 'Synthetic WTT Carbine',
                shortName: 'WTT-C',
                description: 'Clean-room synthetic installed mod item',
              },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );
    dataSourcePath = clonedSptRoot;
  }

  writeFileSync(
    join(workspaceDir, '.vscode', 'settings.json'),
    JSON.stringify(
      options.unconfigured
        ? {
            'sptIdLens.dataSource': '',
            'sptIdLens.autoDetect': false,
          }
        : {
            'sptIdLens.dataSource': dataSourcePath,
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
        cccccccccccc000000000001: 'UI Test Custom Item',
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
      '  "node": "100000000000000000000001",',
      '  "custom": "cccccccccccc000000000001",',
      '  "unknown": "deadbeefdeadbeefdeadbeef",',
      '  "insertHere": ""',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  writeFileSync(
    join(workspaceDir, 'scratch.jsonc'),
    ['{', '  "inserted": ""', '}', ''].join('\n'),
    'utf8'
  );

  return { tempRoot, workspaceDir, dataSourcePath };
}

export function createNonSptWorkspace(): TempWorkspace {
  const tempRoot = mkdtempSync(join(tmpdir(), 'spt-id-lens-ui-non-spt-'));
  const workspaceDir = join(tempRoot, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });

  writeFileSync(
    join(workspaceDir, 'package.json'),
    JSON.stringify(
      {
        name: 'shop-api',
        version: '1.0.0',
        dependencies: { mongodb: '^6.0.0' },
      },
      null,
      2
    ),
    'utf8'
  );

  // Generic MongoDB ObjectId (not in SPT catalog) in a non-SPT workspace
  writeFileSync(
    join(workspaceDir, 'app.json'),
    [
      '{',
      '  "service": "shop-api",',
      '  "orderId": "deadbeefdeadbeefdeadbeef"',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  return { tempRoot, workspaceDir, dataSourcePath: FIXTURE_SPT50 };
}

async function resolveVsCodeExecutable(): Promise<string> {
  const fromEnv = process.env['SPT_ID_LENS_VSCODE_EXECUTABLE'];
  if (fromEnv && existsSync(fromEnv)) {
    return fromEnv;
  }
  return downloadAndUnzipVSCode();
}

async function removeDirBestEffort(targetPath: string): Promise<void> {
  try {
    await rm(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // ignore cleanup errors on locked temp files
  }
}

export async function launchVsCode(options: LaunchVsCodeOptions): Promise<VsCodeUiSession> {
  let app: ElectronApplication;
  try {
    const executablePath = await resolveVsCodeExecutable();
    const userDataDir = join(options.tempRoot, 'user-data');
    const extensionsDir = join(options.tempRoot, 'extensions');
    mkdirSync(join(userDataDir, 'User'), { recursive: true });
    mkdirSync(extensionsDir, { recursive: true });

    const baseSettings: Record<string, unknown> = {
      'window.titleBarStyle': 'custom',
      'workbench.colorTheme': 'Default Dark Modern',
      'workbench.secondarySideBar.defaultVisibility': 'hidden',
      'workbench.startupEditor': 'none',
      'workbench.welcomePage.walkthroughs.openOnInstall': false,
      'workbench.tips.enabled': false,
      'workbench.reduceMotion': 'on',
      'editor.cursorBlinking': 'solid',
      'telemetry.telemetryLevel': 'off',
      'update.mode': 'none',
      'extensions.autoUpdate': false,
      'extensions.autoCheckUpdates': false,
      ...(options.userSettings ?? {}),
    };
    writeFileSync(
      join(userDataDir, 'User', 'settings.json'),
      JSON.stringify(baseSettings, null, 2),
      'utf8'
    );

    const disableTrust = options.disableWorkspaceTrust ?? true;
    const launchArgs = [
      options.workspaceDir,
      `--extensionDevelopmentPath=${REPO_ROOT}`,
      '--extensions-dir',
      extensionsDir,
      '--user-data-dir',
      userDataDir,
      ...(disableTrust ? ['--disable-workspace-trust'] : []),
      '--skip-welcome',
      '--skip-release-notes',
      '--disable-updates',
      '--no-sandbox',
      '--disable-gpu-sandbox',
      '--new-window',
      ...(process.platform === 'linux' ? ['--disable-gpu', '--disable-dev-shm-usage'] : []),
      ...(options.extraArgs ?? []),
    ];

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') {
        cleanEnv[k] = v;
      }
    }

    app = await electron.launch({
      executablePath,
      args: launchArgs,
      env: cleanEnv,
      timeout: 30_000,
    });
  } catch (err) {
    await removeDirBestEffort(options.tempRoot);
    throw err;
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        app.close(),
        new Promise<void>((_, reject) => {
          closeTimer = setTimeout(
            () => reject(new Error('Electron app.close() timed out')),
            10_000
          );
        }),
      ]);
    } catch {
      try {
        const proc = app.process();
        if (proc && !proc.killed) {
          proc.kill();
        }
      } catch {
        // ignore fallback kill failure
      }
    } finally {
      if (closeTimer !== undefined) {
        clearTimeout(closeTimer);
      }
      await removeDirBestEffort(options.tempRoot);
    }
  };

  try {
    const page = await app.firstWindow({ timeout: 30_000 });
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (win) {
        win.setPosition(0, 0);
        win.setContentSize(1280, 800);
      }
    });
    await page.locator('.monaco-workbench').waitFor({ state: 'visible', timeout: 30_000 });
    await expect
      .poll(
        async () =>
          app.evaluate(({ BrowserWindow }) => {
            const win = BrowserWindow.getAllWindows()[0];
            if (!win) {
              return false;
            }
            const [w, h] = win.getContentSize();
            return (w ?? 0) >= 1200 && (h ?? 0) >= 760;
          }),
        { timeout: 10_000 }
      )
      .toBe(true);
    return {
      app,
      page,
      workspaceDir: options.workspaceDir,
      tempRoot: options.tempRoot,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export async function waitForSptStatusBar(page: Page): Promise<Locator> {
  const pill = page.locator('.statusbar-item', { hasText: /SPT:\s+\d+\s+IDs/ }).first();
  await expect(pill).toBeVisible({ timeout: 30_000 });
  return pill;
}

export async function openSptSidebar(page: Page): Promise<{
  readonly statusPane: Locator;
  readonly browserPane: Locator;
}> {
  const activityItem = page
    .locator('.activitybar li.action-item', {
      has: page.locator('a.action-label[aria-label*="SPT ID Lens"]'),
    })
    .first();
  await expect(activityItem).toBeVisible({ timeout: 20_000 });
  const isAlreadyOpen = await activityItem.evaluate((el) =>
    el.classList.contains('checked')
  );
  if (!isAlreadyOpen) {
    await activityItem.locator('a.action-label').first().click();
  }

  const statusPane = page.locator('.sidebar .pane', {
    has: page.locator('.pane-header .title', { hasText: /^Status$/ }),
  });
  const browserPane = page.locator('.sidebar .pane', {
    has: page.locator('.pane-header .title', { hasText: /^Browser$/ }),
  });
  await expect(statusPane).toBeVisible();
  await expect(browserPane).toBeVisible();
  return { statusPane, browserPane };
}

export async function openExplorerSidebar(page: Page): Promise<void> {
  const explorerItem = page
    .locator('.activitybar li.action-item', {
      has: page.locator('a.action-label[aria-label*="Explorer"]'),
    })
    .first();
  await expect(explorerItem).toBeVisible({ timeout: 10_000 });
  const isAlreadyOpen = await explorerItem.evaluate((el) =>
    el.classList.contains('checked')
  );
  if (!isAlreadyOpen) {
    await explorerItem.locator('a.action-label').first().click();
  }
}

export async function clickPaneHeaderAction(pane: Locator, ariaLabel: string): Promise<void> {
  const header = pane.locator('.pane-header').first();
  await header.hover();
  const action = header.locator(`a.action-label[aria-label="${ariaLabel}"]`).first();
  await expect(action).toBeVisible();
  await action.click();
}

export async function clickTreeRowInlineAction(row: Locator, ariaLabel: string): Promise<void> {
  await row.hover();
  const action = row.locator(`a.action-label[aria-label="${ariaLabel}"]`).first();
  await expect(action).toBeVisible();
  await action.click();
}

export async function openFileViaQuickOpen(page: Page, filename: string): Promise<void> {
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.press(`${modifier}+p`);
  const qp = page.locator('.quick-input-widget');
  await expect(qp).toBeVisible();
  const input = qp.locator('.quick-input-box input');
  await input.fill(filename);
  const matchRow = qp.locator('.monaco-list-row', { hasText: filename }).first();
  await expect(matchRow).toBeVisible();
  await matchRow.click();
  const tab = page.locator('.tabs-container .tab.active', { hasText: filename }).first();
  await expect(tab).toBeVisible();
  await expect(page.locator('.editor-instance .view-lines').first()).toBeVisible();
}

export async function saveActiveEditor(page: Page): Promise<void> {
  await page.locator('.tabs-container .tab.active').first().click();
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.press(`${modifier}+s`);
  await expect(page.locator('.tabs-container .tab.active.dirty')).toHaveCount(0);
}

export async function locateEditorToken(page: Page, tokenText: string): Promise<Locator> {
  const line = page
    .locator('.editor-instance .view-line', { hasText: tokenText })
    .first();
  await expect(line).toBeVisible();
  const span = line.locator('span', { hasText: tokenText }).last();
  await expect(span).toBeVisible();
  return span;
}

export async function clickEditorToken(
  page: Page,
  tokenText: string,
  options: { readonly button?: 'left' | 'right' } = {}
): Promise<Locator> {
  const span = await locateEditorToken(page, tokenText);
  // Monaco renders its 2px solid caret in .cursors-layer above .view-lines, which can intercept
  // a second pointer hit at the exact same token center. Clicking with force after visibility
  // check dispatches cleanly through Monaco's editor hit-tester on both Windows and Linux.
  await span.click({ button: options.button ?? 'left', force: true });
  return span;
}

export async function openEditorSptSubmenu(page: Page, tokenText: string): Promise<Locator> {
  await clickEditorToken(page, tokenText, { button: 'left' });
  await clickEditorToken(page, tokenText, { button: 'right' });

  const ctxMenu = page
    .locator('.context-view .monaco-menu', { hasText: 'SPT ID Lens' })
    .first();
  await expect(ctxMenu).toBeVisible();

  const sptItem = ctxMenu.getByRole('menuitem', { name: 'SPT ID Lens' }).first();
  await expect(sptItem).toBeVisible();
  await sptItem.hover();

  const subMenu = page.locator('.monaco-submenu').first();
  await expect(subMenu).toBeVisible();
  return subMenu;
}

export async function waitForRenderedInlineLabel(
  page: Page,
  expectedText: string,
  present = true
): Promise<void> {
  const expr = `(() => {
    const needle = ${JSON.stringify(expectedText)};
    const spans = document.querySelectorAll('.editor-instance .view-line span');
    for (const el of spans) {
      const after = window.getComputedStyle(el, '::after').content;
      if (after && after !== 'none' && after.includes(needle)) {
        return true;
      }
    }
    return false;
  })()`;
  await expect
    .poll(async () => (await page.evaluate(expr)) === true, { timeout: 10_000 })
    .toBe(present);
}

export async function readElectronClipboard(app: ElectronApplication): Promise<string> {
  return app.evaluate(({ clipboard }) => clipboard.readText());
}
