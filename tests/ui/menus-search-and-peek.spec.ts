import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import {
  captureScreenshot,
  createSptWorkspace,
  launchVsCode,
  locateEditorToken,
  openEditorSptSubmenu,
  openFileViaQuickOpen,
  saveActiveEditor,
  waitForSptStatusBar,
} from './vscodeFixture.js';

test('Status Bar action menu, Quick Search insert, editor context submenu & Peek Descendants', async () => {
  const ws = createSptWorkspace();
  const session = await launchVsCode({
    workspaceDir: ws.workspaceDir,
    tempRoot: ws.tempRoot,
  });

  try {
    const { page } = session;
    const statusPill = await waitForSptStatusBar(page);
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');

    // 1. Open scratch.jsonc and position cursor inside `"inserted": ""`
    await openFileViaQuickOpen(page, 'scratch.jsonc');
    const insertLine = page
      .locator('.editor-instance .view-line', { hasText: '"inserted": ""' })
      .first();
    await expect(insertLine).toBeVisible();
    await insertLine.click({ force: true });
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowLeft');

    // 2. Click Status Bar pill -> verify action menu items -> launch Quick Search
    await statusPill.click();
    const quickInput = page.locator('.quick-input-widget');
    await expect(quickInput).toBeVisible();
    await expect(quickInput.locator('.quick-input-title')).toContainText('SPT ID Lens');
    for (const expectedAction of [
      'Search & Insert ID',
      'Browse Categories',
      'Select Data Source',
      'Select Locale',
      'Toggle Inline Labels',
      'Toggle Installed Mods Indexing',
      'Scan Workspace for Unknown IDs',
      'Reload Database',
    ]) {
      await expect(
        quickInput.locator('.monaco-list-row', { hasText: expectedAction }).first()
      ).toBeVisible();
    }

    await captureScreenshot(page, '03-statusbar-action-menu.png');

    await quickInput.locator('.monaco-list-row', { hasText: 'Search & Insert ID' }).first().click();

    // 3. Quick Search: filter for "Test Carbines" -> verify hit -> press Enter -> verify file on disk
    await expect(quickInput.locator('.quick-input-title')).toContainText(
      'SPT ID Lens: Search & Insert ID'
    );
    await quickInput.locator('.quick-input-box input').fill('Test Carbines');
    const carbineHit = quickInput
      .locator('.monaco-list-row', { hasText: 'Test Carbines Mk1' })
      .first();
    await expect(carbineHit).toBeVisible();
    await expect(carbineHit).toContainText('100000000000000000000002');

    await captureScreenshot(page, '05-quick-search.png');

    await page.keyboard.press('Enter');
    await expect(quickInput).toBeHidden();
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

    // 4. Right-click editor submenu (no selection -> 4 items; with selection -> 5 items)
    await openFileViaQuickOpen(page, 'sample.jsonc');

    const submenuNoSelection = await openEditorSptSubmenu(page, '100000000000000000000002');
    for (const label of [
      'Open Raw SPT JSON',
      'Peek Descendants',
      'Search & Insert ID',
      'Generate MongoId',
    ]) {
      await expect(submenuNoSelection.getByRole('menuitem', { name: label })).toBeVisible();
    }
    await expect(
      submenuNoSelection.getByRole('menuitem', { name: 'Copy Selection with Resolved Names' })
    ).toHaveCount(0);

    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator('.monaco-submenu')).toHaveCount(0);
    await expect(
      page.locator('.context-view .monaco-menu', { hasText: 'SPT ID Lens' })
    ).toHaveCount(0);

    // Double-click the 24-hex token directly (avoiding triple-click) to select it, then right-click
    const tokenSpan = await locateEditorToken(page, '100000000000000000000002');
    await tokenSpan.dblclick({ force: true });
    await tokenSpan.click({ button: 'right', force: true });

    const ctxMenu = page
      .locator('.context-view .monaco-menu', { hasText: 'SPT ID Lens' })
      .first();
    await expect(ctxMenu).toBeVisible();
    const sptMenuEntry = ctxMenu.getByRole('menuitem', { name: 'SPT ID Lens' }).first();
    await expect(sptMenuEntry).toBeVisible();
    await sptMenuEntry.hover();

    const submenuWithSelection = page.locator('.monaco-submenu').first();
    await expect(submenuWithSelection).toBeVisible();
    await expect(
      submenuWithSelection.getByRole('menuitem', { name: 'Copy Selection with Resolved Names' })
    ).toBeVisible();

    await captureScreenshot(page, '04-editor-context-submenu.png');

    // 5. Click Peek Descendants -> verify QuickPick -> execute "Insert all 1 descendants"
    await submenuWithSelection.getByRole('menuitem', { name: 'Peek Descendants' }).click();
    await expect(quickInput).toBeVisible();
    await expect(quickInput.locator('.quick-input-title')).toContainText(
      'Descendants of Rifle Node (1)'
    );
    const insertAllRow = quickInput
      .locator('.monaco-list-row', { hasText: 'Insert all 1 descendants' })
      .first();
    await expect(insertAllRow).toBeVisible();
    await expect(
      quickInput.locator('.monaco-list-row', { hasText: 'Test Carbines Mk1' }).first()
    ).toBeVisible();

    await captureScreenshot(page, '06-peek-descendants.png');

    await insertAllRow.click();
    await expect(quickInput).toBeHidden();
    await expect(
      page
        .locator('.editor-instance .view-line', {
          hasText: '// Test Carbines Mk1',
        })
        .first()
    ).toBeVisible();
    await saveActiveEditor(page);
    expect(readFileSync(join(ws.workspaceDir, 'sample.jsonc'), 'utf8')).toContain(
      '"100000000000000000000002", // Test Carbines Mk1'
    );
  } finally {
    await session.close();
  }
});
