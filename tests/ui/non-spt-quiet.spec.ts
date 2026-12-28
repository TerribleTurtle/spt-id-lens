import { expect, test } from '@playwright/test';
import {
  captureScreenshot,
  clickEditorToken,
  createNonSptWorkspace,
  launchVsCode,
  openExplorerSidebar,
  openFileViaQuickOpen,
  openSptSidebar,
  waitForSptStatusBar,
} from './vscodeFixture.js';

test('Non-SPT quiet mode hides Status Bar, editor submenu, diagnostics, and toasts even with Global dataSource', async () => {
  const ws = createNonSptWorkspace();
  const session = await launchVsCode({
    workspaceDir: ws.workspaceDir,
    tempRoot: ws.tempRoot,
    userSettings: {
      'sptIdLens.dataSource': ws.dataSourcePath,
      'sptIdLens.autoDetect': false,
    },
  });

  try {
    const { page } = session;

    // 1. Open app.json (contains a generic 24-hex MongoDB ObjectId)
    await openFileViaQuickOpen(page, 'app.json');

    // 2. Non-vacuous proof first: open SPT sidebar to confirm the extension actually activated
    // and loaded the Global dataSource while reporting Diagnostics: Quiet (non-SPT workspace)
    const { statusPane } = await openSptSidebar(page);
    const statusPill = await waitForSptStatusBar(page);
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');
    await expect(
      statusPane.locator('.monaco-list-row', { hasText: 'Diagnostics' }).first()
    ).toContainText('Quiet (non-SPT workspace)');

    // 3. Switch back to Explorer sidebar so SPT sidebar is closed (leaving SPT context)
    await openExplorerSidebar(page);
    await expect(page.locator('.statusbar-item', { hasText: /SPT:/ })).toHaveCount(0);

    // 4. Right-click inside app.json AFTER indexing is proven ready and verify complete quiet mode
    await clickEditorToken(page, 'deadbeefdeadbeefdeadbeef', { button: 'left' });
    await clickEditorToken(page, 'deadbeefdeadbeefdeadbeef', { button: 'right' });
    const editorCtxMenu = page
      .locator('.context-view .monaco-menu', { hasText: 'Command Palette' })
      .first();
    await expect(editorCtxMenu).toBeVisible();
    await expect(
      editorCtxMenu.getByRole('menuitem', { name: 'SPT ID Lens' })
    ).toHaveCount(0);

    await expect(page.locator('.statusbar-item', { hasText: /SPT:/ })).toHaveCount(0);
    await expect(
      page.locator('.notifications-toasts', { hasText: 'SPT ID Lens' })
    ).toHaveCount(0);
    await expect(page.locator('.monaco-editor .squiggly-warning')).toHaveCount(0);
    await expect(page.locator('.monaco-editor .squiggly-error')).toHaveCount(0);

    await captureScreenshot(page, '07-non-spt-quiet-mode.png');

    await page.keyboard.press('Escape');
    await expect(editorCtxMenu).toHaveCount(0);
  } finally {
    await session.close();
  }
});
