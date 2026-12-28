import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import {
  captureScreenshot,
  clickEditorToken,
  createSptWorkspace,
  launchVsCode,
  openFileViaQuickOpen,
  waitForRenderedInlineLabel,
  waitForSptStatusBar,
} from './vscodeFixture.js';

async function triggerHoverOnToken(page: Page, tokenText: string): Promise<void> {
  await clickEditorToken(page, tokenText, { button: 'left' });
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.press(`${modifier}+k`);
  await page.keyboard.press(`${modifier}+i`);
  await expect(page.locator('.monaco-hover:visible').first()).toBeVisible();
}

test('Live editor UX: inline labels toggle, hover card + scoped links, F12 Go-to-Definition, and Ctrl+. Quick Fix', async () => {
  const ws = createSptWorkspace();
  const session = await launchVsCode({
    workspaceDir: ws.workspaceDir,
    tempRoot: ws.tempRoot,
  });

  try {
    const { page } = session;
    const statusPill = await waitForSptStatusBar(page);
    await expect(statusPill).toContainText('SPT: 30 IDs (en)');

    await openFileViaQuickOpen(page, 'sample.jsonc');

    // 1. Live rendered inline labels (CSS ::after) + toggle off and back on via Status Bar menu
    await waitForRenderedInlineLabel(page, 'Mk1', true);
    await waitForRenderedInlineLabel(page, 'Rifle Node', true);
    await expect(page.locator('.monaco-editor .squiggly-warning').first()).toBeVisible();

    const quickInput = page.locator('.quick-input-widget');
    await statusPill.click();
    await expect(quickInput).toBeVisible();
    await quickInput.locator('.monaco-list-row', { hasText: 'Toggle Inline Labels' }).first().click();
    await waitForRenderedInlineLabel(page, 'Mk1', false);

    await statusPill.click();
    await expect(quickInput).toBeVisible();
    await quickInput.locator('.monaco-list-row', { hasText: 'Toggle Inline Labels' }).first().click();
    await waitForRenderedInlineLabel(page, 'Mk1', true);

    // 2. Live hover card on item ID + clicking scoped "Inspect Raw JSON" link
    await triggerHoverOnToken(page, '100000000000000000000002');
    const hoverWidget = page.locator('.monaco-hover:visible').first();
    await expect(hoverWidget).toContainText('Test Carbines Mk1');
    await expect(hoverWidget).toContainText('3.4 kg');
    const inspectRawLink = hoverWidget.locator('a', { hasText: 'Inspect Raw JSON' }).first();
    await expect(inspectRawLink).toBeVisible();
    await expect(hoverWidget.locator('a', { hasText: 'Copy ID' }).first()).toBeVisible();

    await captureScreenshot(page, '08-editor-hover-card.png');

    await inspectRawLink.click();
    await expect(
      page
        .locator('.tabs-container .tab.active', { hasText: '100000000000000000000002.jsonc' })
        .first()
    ).toBeVisible();
    await expect(
      page.locator('.editor-instance .view-lines', { hasText: 'Synthetic_Rifle' }).first()
    ).toBeVisible();

    // 3. Live hover card on node ID + clicking scoped "Peek Descendants" link
    await openFileViaQuickOpen(page, 'sample.jsonc');
    await triggerHoverOnToken(page, '100000000000000000000001');
    const nodeHover = page.locator('.monaco-hover:visible').first();
    await expect(nodeHover).toContainText('Rifle Node');
    const peekLink = nodeHover.locator('a', { hasText: 'Peek Descendants' }).first();
    await expect(peekLink).toBeVisible();
    await peekLink.click();

    await expect(quickInput).toBeVisible();
    await expect(quickInput.locator('.quick-input-title')).toContainText(
      'Descendants of Rifle Node (1)'
    );
    await page.keyboard.press('Escape');
    await expect(quickInput).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.locator('.monaco-hover:visible')).toHaveCount(0);

    // 4. F12 Go-to-Definition: vanilla node ID -> new spt-id-lens:// tab; custom ID -> .sptids.jsonc
    await clickEditorToken(page, '100000000000000000000001', { button: 'left' });
    await page.keyboard.press('F12');
    await expect(
      page
        .locator('.tabs-container .tab.active', { hasText: '100000000000000000000001.jsonc' })
        .first()
    ).toBeVisible();

    await openFileViaQuickOpen(page, 'sample.jsonc');
    await clickEditorToken(page, 'cccccccccccc000000000001', { button: 'left' });
    await page.keyboard.press('F12');
    await expect(
      page.locator('.tabs-container .tab.active', { hasText: '.sptids.jsonc' }).first()
    ).toBeVisible();

    // 5. Ctrl+. Quick Fix on unknown ID clears squiggly and updates .sptids.jsonc on disk
    await openFileViaQuickOpen(page, 'sample.jsonc');
    await expect(page.locator('.monaco-editor .squiggly-warning').first()).toBeVisible();
    await clickEditorToken(page, 'deadbeefdeadbeefdeadbeef', { button: 'left' });
    const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
    await page.keyboard.press(`${modifier}+.`);

    const quickFixOption = page
      .locator('.action-widget .action-item, .monaco-list-row', {
        hasText: 'Add "deadbeefdeadbeefdeadbeef" to .sptids.jsonc',
      })
      .first();
    await expect(quickFixOption).toBeVisible();
    await quickFixOption.click();

    await expect(quickInput).toBeVisible();
    await quickInput.locator('.quick-input-box input').fill('Quick Fixed Custom');
    await page.keyboard.press('Enter');
    await expect(quickInput).toBeHidden();

    await expect(page.locator('.monaco-editor .squiggly-warning')).toHaveCount(0);
    await waitForRenderedInlineLabel(page, 'Quick Fixed Custom', true);

    const updatedSptIds = readFileSync(join(ws.workspaceDir, '.sptids.jsonc'), 'utf8');
    expect(updatedSptIds).toContain('deadbeefdeadbeefdeadbeef');
    expect(updatedSptIds).toContain('Quick Fixed Custom');

    await captureScreenshot(page, '09-editor-quickfix-resolved.png');
  } finally {
    await session.close();
  }
});
