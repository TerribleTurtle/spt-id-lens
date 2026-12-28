import { expect, test } from '@playwright/test';
import {
  captureScreenshot,
  createSptWorkspace,
  launchVsCode,
  openSptSidebar,
  waitForSptStatusBar,
} from './vscodeFixture.js';

test('Unconfigured workspace renders viewsWelcome panels and Select SPT Folder opens data source picker', async () => {
  const ws = createSptWorkspace({ unconfigured: true });
  const session = await launchVsCode({
    workspaceDir: ws.workspaceDir,
    tempRoot: ws.tempRoot,
    userSettings: {
      'sptIdLens.dataSource': '',
      'sptIdLens.autoDetect': false,
    },
  });

  try {
    const { page } = session;
    const { statusPane, browserPane } = await openSptSidebar(page);

    const statusWelcome = statusPane.locator('.welcome-view-content').first();
    const browserWelcome = browserPane.locator('.welcome-view-content').first();
    await expect(statusWelcome).toBeVisible();
    await expect(browserWelcome).toBeVisible();
    await expect(statusWelcome).toContainText('zero bundled game data');
    await expect(browserWelcome).toContainText('No SPT folder is selected yet');

    const selectFolderBtn = statusWelcome.locator('a.monaco-button', {
      hasText: 'Select SPT Folder',
    });
    await expect(selectFolderBtn).toBeVisible();

    await captureScreenshot(page, '10-onboarding-welcome.png');

    await selectFolderBtn.click();
    const quickInput = page.locator('.quick-input-widget');
    await expect(quickInput).toBeVisible();
    await expect(quickInput.locator('.quick-input-title')).toContainText(
      'SPT ID Lens: Select Data Source'
    );
    await expect(
      quickInput.locator('.monaco-list-row', { hasText: 'Browse for SPT folder...' }).first()
    ).toBeVisible();
    await expect(
      quickInput.locator('.monaco-list-row', { hasText: 'Browse for .json.gz snapshot...' }).first()
    ).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(quickInput).toBeHidden();
  } finally {
    await session.close();
  }
});

test('Restricted Mode (untrusted workspace) shows Workspace Trust lock row and blocks Installed Mods indexing', async () => {
  const ws = createSptWorkspace({ withInstalledMod: true });
  const session = await launchVsCode({
    workspaceDir: ws.workspaceDir,
    tempRoot: ws.tempRoot,
    disableWorkspaceTrust: false,
    userSettings: {
      'security.workspace.trust.enabled': true,
      'security.workspace.trust.startupPrompt': 'never',
      'sptIdLens.dataSource': ws.dataSourcePath,
      'sptIdLens.autoDetect': false,
      'sptIdLens.indexInstalledMods': true,
    },
  });

  try {
    const { page } = session;
    const { statusPane } = await openSptSidebar(page);
    const statusPill = await waitForSptStatusBar(page);
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');

    const installedModsRow = statusPane
      .locator('.monaco-list-row', { hasText: 'Installed Mods' })
      .first();
    const trustRow = statusPane
      .locator('.monaco-list-row', { hasText: 'Workspace Trust' })
      .first();

    await expect(installedModsRow).toContainText('Disabled (Restricted Mode)');
    await expect(trustRow).toBeVisible();
    await expect(trustRow).toContainText('Restricted Mode');

    await captureScreenshot(page, '11-restricted-mode.png');

    // Status Bar action menu also surfaces Restricted Mode for Installed Mods indexing
    await statusPill.click();
    const quickInput = page.locator('.quick-input-widget');
    await expect(quickInput).toBeVisible();
    await expect(
      quickInput
        .locator('.monaco-list-row', { hasText: 'Toggle Installed Mods Indexing' })
        .first()
    ).toContainText('Restricted Mode');

    await page.keyboard.press('Escape');
    await expect(quickInput).toBeHidden();
  } finally {
    await session.close();
  }
});
