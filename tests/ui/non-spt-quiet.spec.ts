import { expect, test } from '@playwright/test';
import {
  captureScreenshot,
  clickEditorToken,
  createNonSptWorkspace,
  launchVsCode,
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

    // Open app.json (contains a generic 24-hex MongoDB ObjectId)
    await openFileViaQuickOpen(page, 'app.json');
    await clickEditorToken(page, 'deadbeefdeadbeefdeadbeef', { button: 'left' });

    // Right-click inside app.json and verify editor context menu opens WITHOUT SPT ID Lens submenu
    await clickEditorToken(page, 'deadbeefdeadbeefdeadbeef', { button: 'right' });
    const editorCtxMenu = page
      .locator('.context-view .monaco-menu', { hasText: 'Command Palette' })
      .first();
    await expect(editorCtxMenu).toBeVisible();
    await expect(
      editorCtxMenu.getByRole('menuitem', { name: 'SPT ID Lens' })
    ).toHaveCount(0);

    // Confirm extension remains quiet: no Status Bar pill, no toasts, no diagnostics
    await expect(page.locator('.statusbar-item', { hasText: /SPT:/ })).toHaveCount(0);
    await expect(
      page.locator('.notifications-toasts', { hasText: 'SPT ID Lens' })
    ).toHaveCount(0);
    await expect(page.locator('.monaco-editor .squiggly-warning')).toHaveCount(0);
    await expect(page.locator('.monaco-editor .squiggly-error')).toHaveCount(0);

    await captureScreenshot(page, '07-non-spt-quiet-mode.png');

    await page.keyboard.press('Escape');
    await expect(editorCtxMenu).toHaveCount(0);

    // Non-vacuous proof: opening the SPT sidebar intentionally enters SPT context and proves
    // the extension actually activated and indexed the Global dataSource while staying quiet above.
    const { statusPane } = await openSptSidebar(page);
    const statusPill = await waitForSptStatusBar(page);
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');
    await expect(
      statusPane.locator('.monaco-list-row', { hasText: 'Diagnostics' }).first()
    ).toContainText('Quiet (non-SPT workspace)');
    await expect(page.locator('.monaco-editor .squiggly-warning')).toHaveCount(0);
  } finally {
    await session.close();
  }
});
