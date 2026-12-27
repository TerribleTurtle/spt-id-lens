import * as assert from 'node:assert/strict';
import { join } from 'node:path';
import * as vscode from 'vscode';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined>,
  timeoutMs = 15_000,
  intervalMs = 200
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== null && val !== undefined) {
      return val;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs} ms waiting for condition.`);
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension('terribleturtle.spt-id-lens');
  assert.ok(ext, 'Extension terribleturtle.spt-id-lens must be discovered by VS Code host');
  await ext.activate();
  assert.equal(ext.isActive, true, 'Extension must activate cleanly');

  // 1. Verify all 6 frozen commands are registered
  const commands = await vscode.commands.getCommands(true);
  const expectedCommands = [
    'sptIdLens.selectDataSource',
    'sptIdLens.selectLocale',
    'sptIdLens.reloadDatabase',
    'sptIdLens.toggleInlineLabels',
    'sptIdLens.quickSearch',
    'sptIdLens.generateMongoId',
  ];
  for (const cmd of expectedCommands) {
    assert.ok(commands.includes(cmd), `Command not registered: ${cmd}`);
  }

  // 2. Open sample workspace file and verify hover + diagnostics + completion + MongoId generator
  const wsFolder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(wsFolder, 'Test workspace folder must be open');

  const samplePath = join(wsFolder.uri.fsPath, 'sample.jsonc');
  const doc = await vscode.workspace.openTextDocument(samplePath);
  const editor = await vscode.window.showTextDocument(doc);

  // Wait for worker indexer to finish loading clean-room fixture and respond to hover
  const hoverResult = await waitFor(async () => {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider',
      doc.uri,
      new vscode.Position(1, 16)
    );
    if (hovers && hovers.length > 0) {
      return hovers;
    }
    return null;
  });

  const hoverText = hoverResult
    .flatMap((h) => h.contents)
    .map((c) => (typeof c === 'string' ? c : c.value))
    .join('\n');
  assert.ok(
    hoverText.includes('Test Carbines Mk1'),
    `Expected hover to resolve fixture item "Test Carbines Mk1", got:\n${hoverText}`
  );

  // 3. Wait for diagnostics on the unknown 24-hex ID on line 2
  const diags = await waitFor(async () => {
    const list = vscode.languages.getDiagnostics(doc.uri);
    const ours = list.filter((d) => d.source === 'SPT ID Lens');
    return ours.length > 0 ? ours : null;
  });
  assert.equal(diags.length, 1, `Expected exactly 1 unknown-ID warning, got ${diags.length}`);
  assert.equal(diags[0]?.code, 'sptIdLens.unknownId');

  // 4. Verify Quick Fix code actions are provided for the unknown ID diagnostic
  const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    doc.uri,
    diags[0]!.range
  );
  const titles = (actions ?? []).map((a) => a.title);
  assert.ok(
    titles.some((t) => t.includes('.sptids.jsonc')),
    `Expected .sptids Quick Fix, got: ${titles.join(', ')}`
  );
  assert.ok(
    titles.some((t) => t.includes('mod.watch.jsonc')),
    `Expected mod.watch.jsonc Quick Fix, got: ${titles.join(', ')}`
  );

  // 5. Verify completion inside `"_tpl": ""` on line 3
  const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    doc.uri,
    new vscode.Position(3, 12),
    '"'
  );
  assert.ok(
    completions && completions.items.length > 0,
    'Expected SPT completion items inside "_tpl": ""'
  );

  // 6. Verify generateMongoId inserts a valid 24-hex MongoId
  const scratchDoc = await vscode.workspace.openTextDocument({
    language: 'jsonc',
    content: '',
  });
  const scratchEditor = await vscode.window.showTextDocument(scratchDoc);
  assert.ok(editor && scratchEditor);
  await vscode.commands.executeCommand('sptIdLens.generateMongoId');
  const generated = scratchDoc.getText().trim();
  assert.match(generated, /^[0-9a-f]{24}$/, `Expected valid 24-hex MongoId, got "${generated}"`);
}
