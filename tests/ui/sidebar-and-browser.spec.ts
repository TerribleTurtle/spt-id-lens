import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  captureScreenshot,
  clickPaneHeaderAction,
  createSptWorkspace,
  launchVsCode,
  openFileViaQuickOpen,
  openSptSidebar,
  waitForSptStatusBar,
} from './vscodeFixture.js';

test('Status sidebar (title icons, Installed Mods toggle, Tools) & Handbook-first Category Browser', async () => {
  const ws = createSptWorkspace({ withInstalledMod: true });
  const session = await launchVsCode({
    workspaceDir: ws.workspaceDir,
    tempRoot: ws.tempRoot,
  });

  try {
    const { page } = session;
    const statusPill = await waitForSptStatusBar(page);
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');

    await openFileViaQuickOpen(page, 'sample.jsonc');
    const { statusPane, browserPane } = await openSptSidebar(page);

    // 1. Verify Status sidebar core rows and Handbook-first default browser mode
    const installedModsRow = statusPane
      .locator('.monaco-list-row', { hasText: 'Installed Mods' })
      .first();
    const customIdsRow = statusPane
      .locator('.monaco-list-row', { hasText: 'Custom IDs (.sptids)' })
      .first();
    const toolsRow = statusPane.locator('.monaco-list-row', { hasText: 'Tools' }).first();

    await expect(installedModsRow).toContainText('Disabled');
    await expect(customIdsRow).toContainText('1');
    await expect(toolsRow).toContainText('3 actions');
    await expect(browserPane.locator('.pane-header')).toContainText('Handbook Categories');
    await expect(
      browserPane.locator('.monaco-list-row', { hasText: 'Synthetic Weapons' }).first()
    ).toBeVisible();

    await captureScreenshot(page, '01-sidebar-status-and-browser.png');

    // 2. Status view/title icons: Search & Insert ID + Reload Database
    await clickPaneHeaderAction(statusPane, 'Search & Insert ID');
    const quickInput = page.locator('.quick-input-widget');
    await expect(quickInput).toBeVisible();
    await expect(quickInput.locator('.quick-input-title')).toContainText(
      'SPT ID Lens: Search & Insert ID'
    );
    await page.keyboard.press('Escape');
    await expect(quickInput).toBeHidden();

    // Add a second custom ID to .sptids.jsonc on disk so Reload Database has an observable effect
    writeFileSync(
      join(ws.workspaceDir, '.sptids.jsonc'),
      JSON.stringify(
        {
          schemaVersion: 1,
          cccccccccccc000000000001: 'UI Test Custom Item',
          cccccccccccc000000000002: 'Reloaded Custom Item',
        },
        null,
        2
      ),
      'utf8'
    );
    await clickPaneHeaderAction(statusPane, 'Reload Database');
    await expect(customIdsRow).toContainText('2');
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');
    await expect(
      statusPane.locator('.monaco-list-row', { hasText: 'Indexed IDs' }).first()
    ).toBeVisible();

    // 3. Installed Mods toggle: Disabled -> Enabled (1 external IDs) -> Disabled
    await installedModsRow.click();
    await expect(installedModsRow).toContainText('Enabled (1 external IDs)');
    await expect(customIdsRow).toContainText('3 (2 workspace, 1 external)');

    await installedModsRow.click();
    await expect(installedModsRow).toContainText('Disabled');
    await expect(customIdsRow).not.toContainText('external');
    await expect(customIdsRow).toContainText('2');

    // 4. Expand Tools row and verify all 3 grouped secondary actions
    await toolsRow.click();
    await expect(
      statusPane.locator('.monaco-list-row', { hasText: 'Generate MongoId' }).first()
    ).toBeVisible();
    await expect(
      statusPane
        .locator('.monaco-list-row', { hasText: 'Export .sptids.jsonc from Mod' })
        .first()
    ).toBeVisible();
    await expect(
      statusPane.locator('.monaco-list-row', { hasText: 'Copy MCP Server Config' }).first()
    ).toBeVisible();

    // 5. Handbook-first Browser: expand Synthetic Weapons -> click item -> opens virtual raw JSON tab
    const weaponsRow = browserPane
      .locator('.monaco-list-row', { hasText: 'Synthetic Weapons' })
      .first();
    await weaponsRow.locator('.label-name').first().click();
    const carbineRow = browserPane
      .locator('.monaco-list-row', { hasText: 'Test Carbines Mk1' })
      .first();
    await expect(carbineRow).toBeVisible();
    await carbineRow.locator('.label-name').first().click();

    await expect(
      page.locator('.tabs-container .tab', { hasText: '100000000000000000000002.jsonc' }).first()
    ).toBeVisible();
    await expect(
      page.locator('.editor-instance .view-lines', { hasText: 'Synthetic_Rifle' }).first()
    ).toBeVisible();

    await captureScreenshot(page, '02-browser-raw-json-and-tools.png');

    // 6. Browser mode switching (Template Nodes -> Entity Kinds -> Handbook Categories)
    await clickPaneHeaderAction(browserPane, 'Switch Browser Mode');
    await expect(quickInput).toBeVisible();
    await quickInput.locator('.monaco-list-row', { hasText: 'Template Nodes' }).first().click();
    await expect(browserPane.locator('.pane-header')).toContainText('Template Nodes');
    await expect(
      browserPane.locator('.monaco-list-row', { hasText: 'Rifle Node' }).first()
    ).toBeVisible();

    await clickPaneHeaderAction(browserPane, 'Switch Browser Mode');
    await expect(quickInput).toBeVisible();
    await quickInput.locator('.monaco-list-row', { hasText: 'Entity Kinds' }).first().click();
    await expect(browserPane.locator('.pane-header')).toContainText('Entity Kinds');
    await expect(
      browserPane.locator('.monaco-list-row', { hasText: 'Items' }).first()
    ).toBeVisible();

    await clickPaneHeaderAction(browserPane, 'Switch Browser Mode');
    await expect(quickInput).toBeVisible();
    await quickInput
      .locator('.monaco-list-row', { hasText: 'Handbook Categories' })
      .first()
      .click();
    await expect(browserPane.locator('.pane-header')).toContainText('Handbook Categories');

    // 7. Browser filter & clear filter
    await clickPaneHeaderAction(browserPane, 'Filter Browser');
    await expect(quickInput).toBeVisible();
    await quickInput.locator('.quick-input-box input').fill('Carbines');
    await page.keyboard.press('Enter');
    await expect(browserPane.locator('.pane-header')).toContainText('Filter: Carbines');
    await expect(
      browserPane.locator('.monaco-list-row', { hasText: 'Test Carbines Mk1' }).first()
    ).toBeVisible();

    await clickPaneHeaderAction(browserPane, 'Clear Browser Filter');
    await expect(browserPane.locator('.pane-header')).not.toContainText('Filter:');
    await expect(
      browserPane.locator('.monaco-list-row', { hasText: 'Synthetic Weapons' }).first()
    ).toBeVisible();
  } finally {
    await session.close();
  }
});
