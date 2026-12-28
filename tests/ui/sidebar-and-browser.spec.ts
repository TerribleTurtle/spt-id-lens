import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  captureScreenshot,
  clickPaneHeaderAction,
  clickTreeRowInlineAction,
  createSptWorkspace,
  launchVsCode,
  openFileViaQuickOpen,
  openSptSidebar,
  readElectronClipboard,
  saveActiveEditor,
  waitForRenderedInlineLabel,
  waitForSptStatusBar,
} from './vscodeFixture.js';

test('Status sidebar (title icons, Reload, Installed Mods, Locale, Scan, Tools) & Handbook-first Category Browser', async () => {
  const ws = createSptWorkspace({ withInstalledMod: true });
  const session = await launchVsCode({
    workspaceDir: ws.workspaceDir,
    tempRoot: ws.tempRoot,
  });

  try {
    const { app, page } = session;
    const statusPill = await waitForSptStatusBar(page);
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');

    await openFileViaQuickOpen(page, 'sample.jsonc');
    await waitForRenderedInlineLabel(page, 'Mk1', true);
    await expect(page.locator('.monaco-editor .squiggly-warning').first()).toBeVisible();

    const { statusPane, browserPane } = await openSptSidebar(page);

    // 1. Verify Status sidebar core rows and Handbook-first default browser mode
    const localeRow = statusPane.locator('.monaco-list-row', { hasText: 'Locale' }).first();
    const installedModsRow = statusPane
      .locator('.monaco-list-row', { hasText: 'Installed Mods' })
      .first();
    const customIdsRow = statusPane
      .locator('.monaco-list-row', { hasText: 'Custom IDs (.sptids)' })
      .first();
    const scanRow = statusPane
      .locator('.monaco-list-row', { hasText: 'Scan Workspace' })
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

    // 2. Status view/title icons: Search & Insert ID + non-vacuous Reload Database
    await clickPaneHeaderAction(statusPane, 'Search & Insert ID');
    const quickInput = page.locator('.quick-input-widget');
    await expect(quickInput).toBeVisible();
    await expect(quickInput.locator('.quick-input-title')).toContainText(
      'SPT ID Lens: Search & Insert ID'
    );
    await page.keyboard.press('Escape');
    await expect(quickInput).toBeHidden();

    // Mutate temp-cloned en.json (unwatched by any FileSystemWatcher) so only Reload Database picks it up
    const enLocalePath = join(
      ws.dataSourcePath,
      'SPT_Data',
      'database',
      'locales',
      'global',
      'en.json'
    );
    const originalEnLocale = readFileSync(enLocalePath, 'utf8');
    const mutatedEnLocale = originalEnLocale.replace(
      '"100000000000000000000002 ShortName": "Mk1"',
      '"100000000000000000000002 ShortName": "Mk2Reloaded"'
    );
    writeFileSync(enLocalePath, mutatedEnLocale, 'utf8');

    await clickPaneHeaderAction(statusPane, 'Reload Database');
    await waitForRenderedInlineLabel(page, 'Mk2Reloaded', true);

    // Restore original en.json and reload back so downstream assertions see Mk1
    writeFileSync(enLocalePath, originalEnLocale, 'utf8');
    await clickPaneHeaderAction(statusPane, 'Reload Database');
    await waitForRenderedInlineLabel(page, 'Mk1', true);
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');

    // 3. Installed Mods toggle: Disabled -> Enabled (1 external IDs) -> verify WTT item in Browser -> Disabled
    await installedModsRow.click();
    await expect(installedModsRow).toContainText('Enabled (1 external IDs)');
    await expect(customIdsRow).toContainText('2 (1 workspace, 1 external)');

    await clickPaneHeaderAction(browserPane, 'Filter Browser');
    await expect(quickInput).toBeVisible();
    await quickInput.locator('.quick-input-box input').fill('Synthetic WTT Carbine');
    await page.keyboard.press('Enter');
    const wttRow = browserPane
      .locator('.monaco-list-row', { hasText: 'Synthetic WTT Carbine' })
      .first();
    await expect(wttRow).toBeVisible();
    await wttRow.locator('.label-name').first().click();
    await expect(
      page.locator('.tabs-container .tab.active', { hasText: 'rifles.jsonc' }).first()
    ).toBeVisible();
    await clickPaneHeaderAction(browserPane, 'Clear Browser Filter');

    await installedModsRow.click();
    await expect(installedModsRow).toContainText('Disabled');
    await expect(customIdsRow).not.toContainText('external');

    // 4. Interactive Status rows: Locale switch (en -> fr -> en), Custom IDs open, Scan Workspace
    await localeRow.click();
    await expect(quickInput).toBeVisible();
    await quickInput.locator('.monaco-list-row', { hasText: 'French' }).first().click();
    await expect(statusPill).toContainText('SPT: 30 IDs (fr)');
    await expect(localeRow).toContainText('French');

    await localeRow.click();
    await expect(quickInput).toBeVisible();
    await quickInput.locator('.monaco-list-row', { hasText: 'English' }).first().click();
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');

    await customIdsRow.click();
    await expect(
      page.locator('.tabs-container .tab.active', { hasText: '.sptids.jsonc' }).first()
    ).toBeVisible();

    await scanRow.click();
    await expect(scanRow).toContainText('1 unknown');

    // 5. Expand Tools row and verify all 3 grouped secondary actions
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

    // 6. Handbook-first Browser: expand Synthetic Weapons -> click item -> opens virtual raw JSON tab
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
      page
        .locator('.tabs-container .tab.active', { hasText: '100000000000000000000002.jsonc' })
        .first()
    ).toBeVisible();
    await expect(
      page.locator('.editor-instance .view-lines', { hasText: 'Synthetic_Rifle' }).first()
    ).toBeVisible();
    await waitForRenderedInlineLabel(page, 'Rifle Node', true);

    await captureScreenshot(page, '02-browser-raw-json-and-tools.png');

    // 7. Browser hover inline actions: Copy ID, Insert ID, Insert All Descendants
    await clickTreeRowInlineAction(carbineRow, 'Copy ID');
    await expect
      .poll(() => readElectronClipboard(app), { timeout: 5_000 })
      .toBe('100000000000000000000002');

    await openFileViaQuickOpen(page, 'scratch.jsonc');
    const insertLine = page
      .locator('.editor-instance .view-line', { hasText: '"inserted": ""' })
      .first();
    await expect(insertLine).toBeVisible();
    await insertLine.click({ force: true });
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');

    await clickTreeRowInlineAction(carbineRow, 'Insert ID');
    await expect(
      page
        .locator('.editor-instance .view-line', {
          hasText: '"inserted": "100000000000000000000002"',
        })
        .first()
    ).toBeVisible();
    await saveActiveEditor(page);
    expect(readFileSync(join(ws.workspaceDir, 'scratch.jsonc'), 'utf8')).toContain(
      '"inserted": "100000000000000000000002"'
    );

    await clickTreeRowInlineAction(weaponsRow, 'Insert All Descendants');
    await expect(
      page
        .locator('.editor-instance .view-line', {
          hasText: '// Test Carbines Mk1',
        })
        .first()
    ).toBeVisible();
    await saveActiveEditor(page);
    expect(readFileSync(join(ws.workspaceDir, 'scratch.jsonc'), 'utf8')).toContain(
      '"100000000000000000000002", // Test Carbines Mk1'
    );

    // 8. Browser mode switching (Template Nodes -> Entity Kinds -> Handbook Categories)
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

    // 9. Browser filter & clear filter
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
