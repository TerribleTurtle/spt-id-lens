import * as assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import * as vscode from 'vscode';
import type { SptIdLensApi } from '../src/extension.js';

const CMD_ADD_SPTID = 'sptIdLens._addCustomIdToSptIds';
const CMD_IGNORE_WATCH = 'sptIdLens._addIgnoredIdToWatchProfile';
const CMD_ADD_WATCHED_ID = 'sptIdLens._addWatchedIdToWatchProfile';
const CMD_ADD_WATCHED_PARENT = 'sptIdLens._addWatchedParentToWatchProfile';
const CMD_OPEN_RAW_JSON = 'sptIdLens.openRawJson';
const CMD_COPY_ID = 'sptIdLens._copyId';

async function waitFor<T>(
  fn: () => Promise<T | null | undefined> | T | null | undefined,
  timeoutMs = 15_000,
  intervalMs = 150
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

async function getHoverText(uri: vscode.Uri, pos: vscode.Position): Promise<string> {
  const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
    'vscode.executeHoverProvider',
    uri,
    pos
  );
  if (!hovers || hovers.length === 0) {
    return '';
  }
  return hovers
    .flatMap((h) => h.contents)
    .map((c) => (typeof c === 'string' ? c : c.value))
    .join('\n');
}

async function getHoverMarkdowns(
  uri: vscode.Uri,
  pos: vscode.Position
): Promise<vscode.MarkdownString[]> {
  const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
    'vscode.executeHoverProvider',
    uri,
    pos
  );
  if (!hovers || hovers.length === 0) {
    return [];
  }
  const result: vscode.MarkdownString[] = [];
  for (const h of hovers) {
    for (const c of h.contents) {
      if (c instanceof vscode.MarkdownString) {
        result.push(c);
      }
    }
  }
  return result;
}

async function assertCoreSmoke(
  ext: vscode.Extension<SptIdLensApi>,
  api: SptIdLensApi,
  wsRoot: string
): Promise<vscode.TextDocument> {
  // 1. Verify all 20 contributed commands from package.json are registered
  const commands = await vscode.commands.getCommands(true);
  const rawPkg: unknown = ext.packageJSON;
  const rawContributes =
    typeof rawPkg === 'object' && rawPkg !== null && 'contributes' in rawPkg
      ? rawPkg.contributes
      : undefined;
  const rawCommands =
    typeof rawContributes === 'object' &&
    rawContributes !== null &&
    'commands' in rawContributes &&
    Array.isArray(rawContributes.commands)
      ? rawContributes.commands
      : [];
  const expectedCommands: string[] = [];
  for (const entry of rawCommands) {
    if (typeof entry === 'object' && entry !== null && 'command' in entry && typeof entry.command === 'string') {
      expectedCommands.push(entry.command);
    }
  }
  assert.equal(expectedCommands.length, 20, `Expected 20 contributed commands, got ${expectedCommands.length}`);
  for (const cmd of expectedCommands) {
    assert.ok(commands.includes(cmd), `Command not registered: ${cmd}`);
  }
  assert.equal(ext.isActive, true, 'Extension must activate cleanly');

  // 2. Open sample.jsonc and verify hover
  const samplePath = join(wsRoot, 'sample.jsonc');
  const doc = await vscode.workspace.openTextDocument(samplePath);
  await vscode.window.showTextDocument(doc);

  const hoverText = await waitFor(async () => {
    const text = await getHoverText(doc.uri, new vscode.Position(1, 16));
    return text.includes('Test Carbines Mk1') ? text : null;
  });
  assert.ok(
    hoverText.includes('Test Carbines Mk1'),
    `Expected hover to resolve fixture item "Test Carbines Mk1", got:\n${hoverText}`
  );
  assert.ok(
    hoverText.includes('[Inspect Raw JSON](command:sptIdLens.openRawJson?'),
    `Expected Inspect Raw JSON hover link, got:\n${hoverText}`
  );
  assert.ok(
    hoverText.includes('[Copy ID](command:sptIdLens._copyId?'),
    `Expected Copy ID hover link, got:\n${hoverText}`
  );
  assert.ok(
    hoverText.includes('[Inspect Parent](command:sptIdLens.openRawJson?'),
    `Expected Inspect Parent hover link, got:\n${hoverText}`
  );

  // Scoped hover trust: NEVER boolean true — strictly enabledCommands allowlist
  const hoverMds = await getHoverMarkdowns(doc.uri, new vscode.Position(1, 16));
  assert.ok(hoverMds.length > 0, 'Expected MarkdownString hover content');
  for (const md of hoverMds) {
    assert.notEqual(md.isTrusted, true, 'MarkdownString.isTrusted must NEVER be true');
    if (md.value.includes('Test Carbines Mk1')) {
      assert.ok(
        typeof md.isTrusted === 'object' && md.isTrusted !== null,
        'Hover with links must use scoped isTrusted object'
      );
      assert.deepEqual(md.isTrusted.enabledCommands, [CMD_OPEN_RAW_JSON, CMD_COPY_ID]);
    }
  }

  // 3. Wait for diagnostics on the unknown 24-hex ID on line 2
  const diags = await waitFor(() => {
    const ours = vscode.languages
      .getDiagnostics(doc.uri)
      .filter((d) => d.source === 'SPT ID Lens');
    return ours.length > 0 ? ours : null;
  });
  assert.equal(diags.length, 1, `Expected exactly 1 unknown-ID warning, got ${diags.length}`);
  assert.equal(diags[0]?.code, 'sptIdLens.unknownId');

  // 4. Verify Quick Fix code actions are provided for the unknown ID diagnostic
  const actions = await waitFor(async () => {
    const list = await vscode.commands.executeCommand<vscode.CodeAction[]>(
      'vscode.executeCodeActionProvider',
      doc.uri,
      diags[0]!.range
    );
    return list?.some((a) => a.title.includes('.sptids.jsonc')) ? list : null;
  });
  const titles = actions.map((a) => a.title);
  assert.ok(
    titles.some((t) => t.includes('.sptids.jsonc')),
    `Expected .sptids Quick Fix, got: ${titles.join(', ')}`
  );
  const hasLoadedWatchProfile = api.getWorkspaceState().loadedWatchProfileFiles.length > 0;
  assert.equal(
    titles.some((t) => t.includes('mod.watch.jsonc')),
    hasLoadedWatchProfile,
    hasLoadedWatchProfile
      ? `Expected mod.watch.jsonc Quick Fix when a watch profile is loaded, got: ${titles.join(', ')}`
      : `Expected no mod.watch.jsonc Quick Fix when no watch profile is loaded, got: ${titles.join(', ')}`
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

  // 6. Verify inline labels applied on sample.jsonc
  const labels = await waitFor(() => {
    const applied = api.getInlineLabels(doc.uri);
    return applied.length > 0 ? applied : null;
  });
  assert.ok(
    labels.some((l) => l.id === '100000000000000000000002' && l.label === 'Mk1'),
    `Expected inline label Mk1 for 100000000000000000000002, got: ${JSON.stringify(labels)}`
  );

  // 7. Verify generateMongoId inserts a valid 24-hex MongoId
  const scratchDoc = await vscode.workspace.openTextDocument({
    language: 'jsonc',
    content: '',
  });
  await vscode.window.showTextDocument(scratchDoc);
  await vscode.commands.executeCommand('sptIdLens.generateMongoId');
  const generated = scratchDoc.getText().trim();
  assert.match(generated, /^[0-9a-f]{24}$/, `Expected valid 24-hex MongoId, got "${generated}"`);

  // 8. Verify virtual spt-id-lens:// raw JSON viewer works (in both dev host and packaged .vsix)
  const vsixRawUri = await vscode.commands.executeCommand<vscode.Uri | undefined>(
    CMD_OPEN_RAW_JSON,
    { id: '100000000000000000000002', kind: 'item' }
  );
  assert.equal(vsixRawUri?.toString(), 'spt-id-lens://entity/item/100000000000000000000002.jsonc');
  const vsixRawDoc = await vscode.workspace.openTextDocument(vsixRawUri!);
  assert.ok(vsixRawDoc.getText().includes('"Synthetic_Rifle"'));

  // Restore focus to sample.jsonc
  await vscode.window.showTextDocument(doc);
  return doc;
}

async function runSptWorkspaceMatrix(
  ext: vscode.Extension<SptIdLensApi>,
  api: SptIdLensApi,
  wsRoot: string
): Promise<void> {
  const sampleDoc = await assertCoreSmoke(ext, api, wsRoot);

  // Built-in vscode.json-language-features must be available (proves isolated extensions-dir, not --disable-extensions)
  const jsonLangExt = vscode.extensions.getExtension('vscode.json-language-features');
  assert.ok(
    jsonLangExt,
    'Built-in vscode.json-language-features must be available in isolated host test'
  );

  // 1. Toggle inline labels off and back on via command + verify read-only API
  await vscode.commands.executeCommand('sptIdLens.toggleInlineLabels');
  await waitFor(() => (api.getInlineLabels(sampleDoc.uri).length === 0 ? true : null));
  await vscode.commands.executeCommand('sptIdLens.toggleInlineLabels');
  await waitFor(() =>
    api.getInlineLabels(sampleDoc.uri).some((l) => l.id === '100000000000000000000002')
      ? true
      : null
  );

  // 2. Verify Status Sidebar tree items & Status Bar ready state
  assert.equal(api.isStatusBarVisible(), true, 'Status Bar must be visible in SPT workspace');
  assert.equal(
    api.getStatusBarCommand(),
    'sptIdLens._statusBarMenu',
    'Ready-state Status Bar must open the internal QuickPick action menu'
  );
  const statusItems = api.getStatusViewItems();
  const byId = new Map(statusItems.map((item) => [item.id, item]));
  assert.ok(byId.get('source'), 'Status view must include source node');
  assert.ok(byId.get('locale')?.description?.includes('en'), 'Status view locale must show en');
  assert.ok(
    byId.get('diagnostics')?.description?.startsWith('Active'),
    `Expected active diagnostics in SPT workspace, got: ${byId.get('diagnostics')?.description}`
  );
  assert.equal(byId.get('inline-labels')?.description, 'Enabled');
  assert.equal(byId.get('installed-mods')?.description, 'Disabled');
  assert.ok(byId.get('action-scan-workspace'), 'Status view must include Scan Workspace row');
  assert.equal(
    byId.has('action-search'),
    false,
    'Search & Insert ID should live in Status view/title instead of a bottom tree row'
  );
  assert.equal(
    byId.has('action-reload'),
    false,
    'Reload Database should live in Status view/title instead of a bottom tree row'
  );
  const toolsNode = byId.get('tools');
  assert.ok(toolsNode, 'Status view must group secondary actions under Tools node');
  assert.deepEqual(
    toolsNode.children?.map((c) => c.id),
    ['action-mongoid', 'action-export-sptids', 'action-copy-mcp-config']
  );

  // Clicking Custom IDs when 1 .sptids.jsonc is loaded opens it directly
  const openedCustomUri = await vscode.commands.executeCommand<vscode.Uri | undefined>(
    'sptIdLens._openCustomIds'
  );
  assert.ok(
    openedCustomUri?.fsPath.toLowerCase().endsWith('.sptids.jsonc'),
    `Expected _openCustomIds to open loaded .sptids.jsonc, got: ${openedCustomUri?.toString()}`
  );
  await vscode.window.showTextDocument(sampleDoc);

  // Toggle Installed Mods indexing on and back off via command + verify Status sidebar updates
  const modsEnabled = await vscode.commands.executeCommand<boolean | null>(
    'sptIdLens.toggleIndexInstalledMods'
  );
  assert.equal(modsEnabled, true);
  await waitFor(() => {
    const desc = new Map(api.getStatusViewItems().map((i) => [i.id, i])).get('installed-mods')
      ?.description;
    return desc?.startsWith('Enabled') ? desc : null;
  });
  const modsDisabled = await vscode.commands.executeCommand<boolean | null>(
    'sptIdLens.toggleIndexInstalledMods'
  );
  assert.equal(modsDisabled, false);
  await waitFor(() => {
    const desc = new Map(api.getStatusViewItems().map((i) => [i.id, i])).get('installed-mods')
      ?.description;
    return desc === 'Disabled' ? desc : null;
  });

  // 3. Nested + dirty buffer Quick Fixes + JSON schema validation (0 schema warnings)
  const nestedSptIdsPath = join(wsRoot, 'Server', '.sptids.jsonc');
  const nestedWatchPath = join(wsRoot, 'Server', 'mod.watch.jsonc');
  const nestedModPath = join(wsRoot, 'Server', 'mod.ts');

  const nestedModDoc = await vscode.workspace.openTextDocument(nestedModPath);
  await vscode.window.showTextDocument(nestedModDoc);

  await waitFor(() => {
    const ours = vscode.languages
      .getDiagnostics(nestedModDoc.uri)
      .filter((d) => d.source === 'SPT ID Lens');
    return ours.length === 2 ? ours : null;
  });

  // Open nested .sptids.jsonc and dirty it in-memory WITHOUT saving
  const nestedSptIdsDoc = await vscode.workspace.openTextDocument(nestedSptIdsPath);
  const dirtyEdit = new vscode.WorkspaceEdit();
  dirtyEdit.insert(
    nestedSptIdsDoc.uri,
    new vscode.Position(0, 0),
    '// dirty-buffer-sentinel\n'
  );
  await vscode.workspace.applyEdit(dirtyEdit);
  assert.equal(nestedSptIdsDoc.isDirty, true, 'Nested .sptids.jsonc should be dirty before Quick Fix');

  // Run programmatic .sptids Quick Fix on nested Server/mod.ts
  await vscode.commands.executeCommand(
    CMD_ADD_SPTID,
    nestedModDoc.uri,
    'aaaa00000000000000000001',
    { label: 'Nested Dirty Custom' }
  );

  assert.equal(
    nestedSptIdsDoc.isDirty,
    true,
    'Dirty .sptids.jsonc must remain dirty rather than being silently overwritten on disk'
  );
  const dirtyText = nestedSptIdsDoc.getText();
  assert.ok(dirtyText.includes('// dirty-buffer-sentinel'), 'Dirty comment must be preserved');
  assert.ok(
    dirtyText.includes('aaaa00000000000000000001'),
    'Nested Server/.sptids.jsonc must receive the new custom ID'
  );
  assert.equal(api.hasCustomEntity('aaaa00000000000000000001'), true);

  // Save nested .sptids.jsonc and verify built-in JSON language server emits 0 schema warnings
  await nestedSptIdsDoc.save();
  await vscode.window.showTextDocument(nestedSptIdsDoc);
  await waitFor(() => (jsonLangExt.isActive ? true : null));
  await new Promise((r) => setTimeout(r, 600));
  const nestedSchemaDiags = vscode.languages
    .getDiagnostics(nestedSptIdsDoc.uri)
    .filter((d) => d.source !== 'SPT ID Lens');
  assert.deepEqual(
    nestedSchemaDiags.map((d) => d.message),
    [],
    `Expected 0 JSON schema warnings on Server/.sptids.jsonc, got: ${nestedSchemaDiags
      .map((d) => d.message)
      .join('; ')}`
  );

  // Run nested mod.watch.jsonc Quick Fix on Server/mod.ts
  await vscode.window.showTextDocument(nestedModDoc);
  await vscode.commands.executeCommand(
    CMD_IGNORE_WATCH,
    nestedModDoc.uri,
    'aaaa00000000000000000002'
  );
  const nestedWatchText = readFileSync(nestedWatchPath, 'utf8');
  assert.ok(
    nestedWatchText.includes('// keep nested watch comment'),
    'Nested mod.watch.jsonc comment must be preserved'
  );
  assert.ok(
    nestedWatchText.includes('aaaa00000000000000000002'),
    'Nested Server/mod.watch.jsonc must receive ignoredId'
  );
  assert.equal(
    existsSync(join(wsRoot, 'mod.watch.jsonc')),
    false,
    'Quick Fix must route to nested Server/mod.watch.jsonc instead of creating a root file'
  );

  // Both diagnostics in Server/mod.ts must now clear
  await waitFor(() => {
    const ours = vscode.languages
      .getDiagnostics(nestedModDoc.uri)
      .filter((d) => d.source === 'SPT ID Lens');
    return ours.length === 0 ? true : null;
  });

  // Root sample.jsonc routes to the sole-loaded Server/.sptids.jsonc (Phase 2 fallback) with 0 schema warnings
  await vscode.window.showTextDocument(sampleDoc);
  await vscode.commands.executeCommand(
    CMD_ADD_SPTID,
    sampleDoc.uri,
    'deadbeefdeadbeefdeadbeef',
    { label: 'Sole Loaded Fallback Custom' }
  );
  assert.equal(
    existsSync(join(wsRoot, '.sptids.jsonc')),
    false,
    'Sole-loaded Server/.sptids.jsonc should be reused instead of creating a duplicate root file'
  );
  const updatedNestedSptIds = readFileSync(nestedSptIdsPath, 'utf8');
  assert.ok(
    updatedNestedSptIds.includes('deadbeefdeadbeefdeadbeef'),
    'Sole-loaded Server/.sptids.jsonc must receive root sample.jsonc custom ID'
  );
  assert.ok(!updatedNestedSptIds.includes('$schema'), '.sptids.jsonc must omit remote $schema URL');
  await vscode.window.showTextDocument(nestedSptIdsDoc);
  await new Promise((r) => setTimeout(r, 600));
  const afterFallbackSchemaDiags = vscode.languages
    .getDiagnostics(nestedSptIdsDoc.uri)
    .filter((d) => d.source !== 'SPT ID Lens');
  assert.deepEqual(
    afterFallbackSchemaDiags.map((d) => d.message),
    [],
    `Expected 0 JSON schema warnings after fallback update, got: ${afterFallbackSchemaDiags
      .map((d) => d.message)
      .join('; ')}`
  );

  // 4. Live save-triggered cross-file workspace self-ID refresh
  const consumerDoc = await vscode.workspace.openTextDocument(join(wsRoot, 'src', 'consumer.ts'));
  await vscode.window.showTextDocument(consumerDoc);
  await waitFor(() => {
    const ours = vscode.languages
      .getDiagnostics(consumerDoc.uri)
      .filter((d) => d.source === 'SPT ID Lens');
    return ours.some((d) => d.message.includes('bbbb00000000000000000001')) ? ours : null;
  });

  const providerDoc = await vscode.workspace.openTextDocument(join(wsRoot, 'src', 'provider.cs'));
  const selfIdEdit = new vscode.WorkspaceEdit();
  selfIdEdit.replace(
    providerDoc.uri,
    new vscode.Range(0, 0, providerDoc.lineCount, 0),
    'public class Provider { public MongoId CustomId = new("bbbb00000000000000000001"); }\n'
  );
  await vscode.workspace.applyEdit(selfIdEdit);
  await providerDoc.save();

  await waitFor(() => (api.hasWorkspaceSelfId('bbbb00000000000000000001') ? true : null));
  await waitFor(() => {
    const ours = vscode.languages
      .getDiagnostics(consumerDoc.uri)
      .filter((d) => d.source === 'SPT ID Lens');
    return ours.length === 0 ? true : null;
  });

  // 5. Programmatic quickSearch insert (bare, @parent: commented, and node descendants bulk insert)
  const qsDoc = await vscode.workspace.openTextDocument({ language: 'jsonc', content: '' });
  await vscode.window.showTextDocument(qsDoc);
  const insertedId = await vscode.commands.executeCommand<string | undefined>(
    'sptIdLens.quickSearch',
    { query: 'Test Carbines', selectFirst: true }
  );
  assert.equal(insertedId, '100000000000000000000002');
  assert.equal(qsDoc.getText().trim(), '100000000000000000000002');

  const qsCommentedDoc = await vscode.workspace.openTextDocument({ language: 'jsonc', content: '' });
  await vscode.window.showTextDocument(qsCommentedDoc);
  const insertedCommented = await vscode.commands.executeCommand<string | undefined>(
    'sptIdLens.quickSearch',
    { query: '@parent:Rifle', selectFirst: true, mode: 'commented' }
  );
  assert.equal(insertedCommented, '"100000000000000000000002", // Test Carbines Mk1');
  assert.equal(
    qsCommentedDoc.getText().trim(),
    '"100000000000000000000002", // Test Carbines Mk1'
  );

  const qsBulkDoc = await vscode.workspace.openTextDocument({ language: 'jsonc', content: '' });
  await vscode.window.showTextDocument(qsBulkDoc);
  const insertedBulk = await vscode.commands.executeCommand<string | undefined>(
    'sptIdLens.quickSearch',
    {
      query: 'Rifle Node',
      selectId: '100000000000000000000001',
      mode: 'descendants',
    }
  );
  assert.equal(insertedBulk, '"100000000000000000000002", // Test Carbines Mk1');
  assert.equal(qsBulkDoc.getText().trim(), '"100000000000000000000002", // Test Carbines Mk1');

  // 5a. .sptids vanilla shadow warning (sptIdLens.vanillaShadow)
  const originalSptIdsText = nestedSptIdsDoc.getText();
  const shadowEdit = new vscode.WorkspaceEdit();
  shadowEdit.replace(
    nestedSptIdsDoc.uri,
    new vscode.Range(0, 0, nestedSptIdsDoc.lineCount, 0),
    JSON.stringify(
      {
        schemaVersion: 1,
        '100000000000000000000002': 'Accidental Vanilla Shadow',
        cccccccccccc000000000001: 'Host Smoke Custom Item',
        aaaa00000000000000000001: 'Nested Dirty Custom',
        deadbeefdeadbeefdeadbeef: 'Sole Loaded Fallback Custom',
      },
      null,
      2
    ) + '\n'
  );
  await vscode.workspace.applyEdit(shadowEdit);
  await vscode.window.showTextDocument(nestedSptIdsDoc);
  const shadowDiags = await waitFor(() => {
    const ours = vscode.languages
      .getDiagnostics(nestedSptIdsDoc.uri)
      .filter((d) => d.source === 'SPT ID Lens' && d.code === 'sptIdLens.vanillaShadow');
    return ours.length === 1 ? ours : null;
  });
  assert.ok(
    shadowDiags[0]?.message.includes('Test Carbines Mk1'),
    `Expected vanilla shadow message to cite Test Carbines Mk1, got: ${shadowDiags[0]?.message}`
  );
  // Restore clean Server/.sptids.jsonc and confirm shadow warning clears
  const restoreSptIdsEdit = new vscode.WorkspaceEdit();
  restoreSptIdsEdit.replace(
    nestedSptIdsDoc.uri,
    new vscode.Range(0, 0, nestedSptIdsDoc.lineCount, 0),
    originalSptIdsText
  );
  await vscode.workspace.applyEdit(restoreSptIdsEdit);
  await nestedSptIdsDoc.save();
  await waitFor(() => {
    const ours = vscode.languages
      .getDiagnostics(nestedSptIdsDoc.uri)
      .filter((d) => d.source === 'SPT ID Lens');
    return ours.length === 0 ? true : null;
  });

  // 5a2. SPT 4/5 C# autocomplete & Refactor Code Actions (inline comment + watchedIds/watchedParents)
  const csScratchDoc = await vscode.workspace.openTextDocument({
    language: 'csharp',
    content: [
      'public class Demo {',
      '  public void Test() {',
      '    var item = tables.Templates.Items[""];',
      '    var nodeId = "100000000000000000000001";',
      '    var itemId = "100000000000000000000002";',
      '  }',
      '}',
      '',
    ].join('\n'),
  });
  await vscode.window.showTextDocument(csScratchDoc);

  const csCompletions = await vscode.commands.executeCommand<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    csScratchDoc.uri,
    new vscode.Position(2, 39),
    '"'
  );
  assert.ok(
    csCompletions && csCompletions.items.length > 0,
    'Expected C# Templates.Items[""] completions'
  );

  // Refactor actions on a node ID: inline comment + watchedIds + watchedParents
  const nodeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    csScratchDoc.uri,
    new vscode.Range(3, 20, 3, 20)
  );
  const nodeTitles = (nodeActions ?? []).map((a) => a.title);
  assert.ok(
    nodeTitles.some((t) => t.includes('Annotate ID with inline comment')),
    `Expected inline comment Refactor action in C#, got: ${nodeTitles.join(', ')}`
  );
  assert.ok(
    nodeTitles.some((t) => t.includes('watchedIds in mod.watch.jsonc')),
    `Expected watchedIds Refactor action, got: ${nodeTitles.join(', ')}`
  );
  assert.ok(
    nodeTitles.some((t) => t.includes('watchedParents in mod.watch.jsonc')),
    `Expected watchedParents Refactor action on node ID, got: ${nodeTitles.join(', ')}`
  );

  // Apply inline comment WorkspaceEdit directly and confirm idempotency
  const inlineAction = (nodeActions ?? []).find((a) =>
    a.title.includes('Annotate ID with inline comment')
  );
  assert.ok(inlineAction?.edit, 'Inline comment Refactor action must provide a WorkspaceEdit');
  await vscode.workspace.applyEdit(inlineAction.edit);
  assert.ok(
    csScratchDoc.lineAt(3).text.includes('// Rifle Node'),
    `Expected inline comment appended to line 3, got: ${csScratchDoc.lineAt(3).text}`
  );
  const afterCommentActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    csScratchDoc.uri,
    new vscode.Range(3, 20, 3, 20)
  );
  assert.equal(
    (afterCommentActions ?? []).some((a) => a.title.includes('Annotate ID with inline comment')),
    false,
    'Inline comment Refactor action must not offer duplicate // comments'
  );

  // Refactor actions on an item ID: watchedIds yes, watchedParents no
  const itemActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    csScratchDoc.uri,
    new vscode.Range(4, 20, 4, 20)
  );
  const itemTitles = (itemActions ?? []).map((a) => a.title);
  assert.ok(
    itemTitles.some((t) => t.includes('watchedIds in mod.watch.jsonc')),
    `Expected watchedIds Refactor action on item ID, got: ${itemTitles.join(', ')}`
  );
  assert.equal(
    itemTitles.some((t) => t.includes('watchedParents in mod.watch.jsonc')),
    false,
    'Item ID must not offer watchedParents Refactor action'
  );

  // Execute watchedIds & watchedParents commands and verify nested Server/mod.watch.jsonc updates cleanly
  await vscode.commands.executeCommand(
    CMD_ADD_WATCHED_ID,
    nestedModDoc.uri,
    '100000000000000000000002'
  );
  await vscode.commands.executeCommand(
    CMD_ADD_WATCHED_PARENT,
    nestedModDoc.uri,
    '100000000000000000000001'
  );
  const updatedWatchText = readFileSync(nestedWatchPath, 'utf8');
  assert.ok(updatedWatchText.includes('// keep nested watch comment'));
  assert.ok(updatedWatchText.includes('"watchedIds"'));
  assert.ok(updatedWatchText.includes('100000000000000000000002'));
  assert.ok(updatedWatchText.includes('"watchedParents"'));
  assert.ok(updatedWatchText.includes('100000000000000000000001'));
  assert.ok(api.getWorkspaceState().watchedIdCount >= 1);
  assert.ok(api.getWorkspaceState().watchedParentCount >= 1);

  // Once watched, the Refactor actions MUST hide
  const afterWatchNodeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    csScratchDoc.uri,
    new vscode.Range(3, 20, 3, 20)
  );
  assert.equal(
    (afterWatchNodeActions ?? []).some((a) => a.title.includes('watchedParents in mod.watch.jsonc')),
    false,
    'watchedParents Refactor action must hide once already watched'
  );

  // Strict .json document MUST NEVER offer inline // comment Refactor action
  const strictJsonDoc = await vscode.workspace.openTextDocument({
    language: 'json',
    content: '{\n  "_tpl": "100000000000000000000002"\n}\n',
  });
  await vscode.window.showTextDocument(strictJsonDoc);
  const strictJsonActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    strictJsonDoc.uri,
    new vscode.Range(1, 14, 1, 14)
  );
  assert.equal(
    (strictJsonActions ?? []).some((a) => a.title.includes('Annotate ID with inline comment')),
    false,
    'Strict .json must NEVER offer // inline comment Refactor action'
  );

  // 5b. Plain-text .log inline labels (stripComments: false) + Copy Selection with Resolved Names
  const logPath = join(wsRoot, 'logs', 'server.log');
  const logDoc = await vscode.workspace.openTextDocument(logPath);
  const logEditor = await vscode.window.showTextDocument(logDoc);
  const logLabels = await waitFor(() => {
    const applied = api.getInlineLabels(logDoc.uri);
    return applied.length >= 2 ? applied : null;
  });
  assert.ok(
    logLabels.some((l) => l.id === '100000000000000000000002' && l.label === 'Mk1'),
    `Expected .log inline label for URL ID, got: ${JSON.stringify(logLabels)}`
  );
  assert.ok(
    logLabels.some((l) => l.id === 'cccccccccccc000000000001' && l.label === 'Host Smoke Custom Item'),
    `Expected .log inline label after // prefix, got: ${JSON.stringify(logLabels)}`
  );
  const logDiags = vscode.languages
    .getDiagnostics(logDoc.uri)
    .filter((d) => d.source === 'SPT ID Lens');
  assert.deepEqual(logDiags, [], 'Log files must never emit diagnostics');

  // Copy selection from .log -> [Name] format
  logEditor.selection = new vscode.Selection(0, 0, 1, logDoc.lineAt(1).text.length);
  const copiedLog = await vscode.commands.executeCommand<string | undefined>(
    'sptIdLens.copySelectionWithNames'
  );
  assert.ok(
    copiedLog?.includes('100000000000000000000002 [Test Carbines Mk1]'),
    `Expected [Name] annotation in log copy, got:\n${copiedLog}`
  );
  assert.ok(
    copiedLog?.includes('cccccccccccc000000000001 [Host Smoke Custom Item]'),
    `Expected custom [Name] annotation in log copy, got:\n${copiedLog}`
  );
  assert.equal(await vscode.env.clipboard.readText(), copiedLog);

  // Copy selection from sample.jsonc -> /* Name */ format
  const sampleEditor = await vscode.window.showTextDocument(sampleDoc);
  sampleEditor.selection = new vscode.Selection(1, 0, 1, sampleDoc.lineAt(1).text.length);
  const copiedCode = await vscode.commands.executeCommand<string | undefined>(
    'sptIdLens.copySelectionWithNames'
  );
  assert.ok(
    copiedCode?.includes('"100000000000000000000002" /* Test Carbines Mk1 */'),
    `Expected /* Name */ annotation in JSONC copy, got:\n${copiedCode}`
  );
  assert.equal(await vscode.env.clipboard.readText(), copiedCode);

  // Untitled plaintext log paste also labels after // without comment stripping and emits 0 diagnostics
  const untitledLogDoc = await vscode.workspace.openTextDocument({
    language: 'plaintext',
    content: '// error on 100000000000000000000002\n[ERROR] unknown deadbeefdeadbeefdeadbeef\n',
  });
  await vscode.window.showTextDocument(untitledLogDoc);
  const untitledLogLabels = await waitFor(() => {
    const applied = api.getInlineLabels(untitledLogDoc.uri);
    return applied.length > 0 ? applied : null;
  });
  assert.equal(untitledLogLabels[0]?.id, '100000000000000000000002');
  await new Promise((r) => setTimeout(r, 350));
  const untitledLogDiags = vscode.languages
    .getDiagnostics(untitledLogDoc.uri)
    .filter((d) => d.source === 'SPT ID Lens');
  assert.deepEqual(
    untitledLogDiags,
    [],
    'Untitled plaintext log paste must never emit unknown-ID diagnostics'
  );

  // 5c. Worker-backed Scan Workspace + persistent Problems diagnostics across tab close
  const unopenedUri = vscode.Uri.file(join(wsRoot, 'src', 'unopened.ts'));
  const profileUri = vscode.Uri.file(join(wsRoot, 'user', 'profiles', 'profile.json'));
  const sptDataUri = vscode.Uri.file(join(wsRoot, 'SPT_Data', 'database', 'fake.json'));
  assert.deepEqual(
    vscode.languages.getDiagnostics(unopenedUri).filter((d) => d.source === 'SPT ID Lens'),
    [],
    'Unopened file should have 0 diagnostics before Scan Workspace'
  );

  const scanSummary = await vscode.commands.executeCommand<{
    filesScanned: number;
    totalDiagnostics: number;
    filesWithDiagnostics: number;
  } | null>('sptIdLens.scanWorkspace');
  assert.ok(scanSummary, 'Scan Workspace must return a summary in SPT workspace');
  assert.ok(scanSummary.filesScanned >= 4, `Expected >= 4 scanned files, got ${scanSummary.filesScanned}`);
  assert.equal(scanSummary.totalDiagnostics, 1, `Expected 1 unknown ID (unopened.ts), got ${scanSummary.totalDiagnostics}`);
  assert.equal(api.getLastWorkspaceScan()?.totalDiagnostics, 1);

  const scanStatusRow = new Map(api.getStatusViewItems().map((i) => [i.id, i])).get(
    'action-scan-workspace'
  );
  assert.ok(
    scanStatusRow?.description?.includes('1 unknown'),
    `Expected Scan Workspace sidebar row to show 1 unknown, got: ${scanStatusRow?.description}`
  );

  // Runtime/profile dirs must remain completely skipped
  assert.deepEqual(
    vscode.languages.getDiagnostics(profileUri).filter((d) => d.source === 'SPT ID Lens'),
    []
  );
  assert.deepEqual(
    vscode.languages.getDiagnostics(sptDataUri).filter((d) => d.source === 'SPT ID Lens'),
    []
  );

  // Unopened file diagnostic must exist in Problems and PERSIST after opening & closing its tab
  const unopenedDiags = vscode.languages
    .getDiagnostics(unopenedUri)
    .filter((d) => d.source === 'SPT ID Lens');
  assert.equal(unopenedDiags.length, 1);
  assert.ok(unopenedDiags[0]?.message.includes('eeee00000000000000000001'));

  const unopenedDoc = await vscode.workspace.openTextDocument(unopenedUri);
  await vscode.window.showTextDocument(unopenedDoc);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await new Promise((r) => setTimeout(r, 300));
  const persistedAfterClose = vscode.languages
    .getDiagnostics(unopenedUri)
    .filter((d) => d.source === 'SPT ID Lens');
  assert.equal(
    persistedAfterClose.length,
    1,
    'Workspace-scan diagnostics must persist in Problems after closing the tab'
  );

  // Editing the file to fix the unknown ID clears the diagnostic live and after re-scan
  const reopenedDoc = await vscode.workspace.openTextDocument(unopenedUri);
  await vscode.window.showTextDocument(reopenedDoc);
  const fixEdit = new vscode.WorkspaceEdit();
  fixEdit.replace(
    reopenedDoc.uri,
    new vscode.Range(0, 0, reopenedDoc.lineCount, 0),
    'export const fixedClosedFile = "100000000000000000000002";\n'
  );
  await vscode.workspace.applyEdit(fixEdit);
  await reopenedDoc.save();
  await waitFor(() => {
    const ours = vscode.languages
      .getDiagnostics(unopenedUri)
      .filter((d) => d.source === 'SPT ID Lens');
    return ours.length === 0 ? true : null;
  });

  const cleanScan = await vscode.commands.executeCommand<{
    filesScanned: number;
    totalDiagnostics: number;
  } | null>('sptIdLens.scanWorkspace');
  assert.equal(cleanScan?.totalDiagnostics, 0);
  const cleanRow = new Map(api.getStatusViewItems().map((i) => [i.id, i])).get(
    'action-scan-workspace'
  );
  assert.ok(
    cleanRow?.description?.startsWith('Clean'),
    `Expected Clean status in sidebar after re-scan, got: ${cleanRow?.description}`
  );

  // 6. Locale switching (en -> fr -> en)
  await vscode.window.showTextDocument(sampleDoc);
  await vscode.commands.executeCommand('sptIdLens.selectLocale', { locale: 'fr' });
  await waitFor(() => {
    const st = api.getIndexStatus();
    return st.state === 'ready' && st.summary.locale === 'fr' ? st : null;
  });
  const frHover = await waitFor(async () => {
    const text = await getHoverText(sampleDoc.uri, new vscode.Position(1, 16));
    return text.includes('Carabine de Test Mk1') ? text : null;
  });
  assert.ok(frHover.includes('Carabine de Test Mk1'));

  await vscode.commands.executeCommand('sptIdLens.selectLocale', { locale: 'en' });
  await waitFor(() => {
    const st = api.getIndexStatus();
    return st.state === 'ready' && st.summary.locale === 'en' ? st : null;
  });

  // 6b. Phase 6: Virtual spt-id-lens:// raw JSON viewer, hover/labels inside virtual tab, and hover actions
  // Rich hover card check on live SPT_Data item, hideoutArea, and hideoutRecipe (with scoped isTrusted)
  const richHoverDoc = await vscode.workspace.openTextDocument({
    language: 'jsonc',
    content: [
      '{',
      '  "item": "100000000000000000000002",',
      '  "area": "700000000000000000000001",',
      '  "recipe": "710000000000000000000001"',
      '}',
      '',
    ].join('\n'),
  });
  await vscode.window.showTextDocument(richHoverDoc);
  const richItemMds = await waitFor(async () => {
    const mds = await getHoverMarkdowns(richHoverDoc.uri, new vscode.Position(1, 14));
    return mds.some((m) => m.value.includes('**Size:**') && m.value.includes('3\\.4 kg')) ? mds : null;
  });
  const richItemMd = richItemMds.find((m) => m.value.includes('**Size:**') && m.value.includes('3\\.4 kg'))!;
  assert.ok(
    richItemMd.value.indexOf('[Inspect Raw JSON](') < richItemMd.value.indexOf('**Parent:**'),
    `Expected Inspect Raw JSON link above stats in hover card, got:\n${richItemMd.value}`
  );
  assert.notEqual(richItemMd.isTrusted, true);
  assert.ok(typeof richItemMd.isTrusted === 'object' && richItemMd.isTrusted !== null);
  assert.deepEqual(richItemMd.isTrusted.enabledCommands, [CMD_OPEN_RAW_JSON, CMD_COPY_ID]);

  const richAreaHover = await waitFor(async () => {
    const text = await getHoverText(richHoverDoc.uri, new vscode.Position(2, 14));
    return text.includes('Max Lv 2') && text.includes('Required') ? text : null;
  });
  assert.ok(richAreaHover.includes('Max Lv 2'));

  const richRecipeHover = await waitFor(async () => {
    const text = await getHoverText(richHoverDoc.uri, new vscode.Position(3, 16));
    return text.includes('1h 30m') && text.includes('Lv 1') ? text : null;
  });
  assert.ok(richRecipeHover.includes('1h 30m'));

  // Copy ID command copies validated 24-hex ID to clipboard
  await vscode.commands.executeCommand(CMD_COPY_ID, '100000000000000000000002');
  assert.equal(await vscode.env.clipboard.readText(), '100000000000000000000002');

  // Custom .sptids hover offers Go to Declaration + Copy ID (never Inspect Raw JSON) with scoped enabledCommands
  const customHoverDoc = await vscode.workspace.openTextDocument({
    language: 'jsonc',
    content: '{ "custom": "cccccccccccc000000000001" }\n',
  });
  await vscode.window.showTextDocument(customHoverDoc);
  const customHoverMds = await waitFor(async () => {
    const mds = await getHoverMarkdowns(customHoverDoc.uri, new vscode.Position(0, 16));
    return mds.some((m) => m.value.includes('Host Smoke Custom Item')) ? mds : null;
  });
  const customMd = customHoverMds.find((m) => m.value.includes('Host Smoke Custom Item'))!;
  assert.ok(customMd.value.includes('[Go to Declaration](command:sptIdLens.openRawJson?'));
  assert.ok(customMd.value.includes('[Copy ID](command:sptIdLens._copyId?'));
  assert.equal(customMd.value.includes('Inspect Raw JSON'), false);
  assert.notEqual(customMd.isTrusted, true);
  assert.ok(
    typeof customMd.isTrusted === 'object' && customMd.isTrusted !== null,
    'Custom hover with links must use scoped isTrusted object'
  );
  assert.deepEqual(customMd.isTrusted.enabledCommands, [CMD_OPEN_RAW_JSON, CMD_COPY_ID]);

  // Open Raw SPT JSON from active cursor on sample.jsonc (no args AND editor/context vscode.Uri arg)
  const sampleEditorForRaw = await vscode.window.showTextDocument(sampleDoc);
  sampleEditorForRaw.selection = new vscode.Selection(1, 16, 1, 16);
  const rawItemUri = await vscode.commands.executeCommand<vscode.Uri | undefined>(
    CMD_OPEN_RAW_JSON
  );
  assert.ok(rawItemUri, 'openRawJson must open a virtual URI for the ID at cursor');

  // Re-focus sampleDoc to simulate right-click editor/context passing sampleDoc.uri
  const sampleEditorForCtx = await vscode.window.showTextDocument(sampleDoc);
  sampleEditorForCtx.selection = new vscode.Selection(1, 16, 1, 16);
  const rawFromContextUri = await vscode.commands.executeCommand<vscode.Uri | undefined>(
    CMD_OPEN_RAW_JSON,
    sampleDoc.uri
  );
  assert.equal(
    rawFromContextUri?.toString(),
    rawItemUri?.toString(),
    'openRawJson invoked from editor/context with vscode.Uri arg must still read ID at cursor'
  );
  assert.equal(rawItemUri.scheme, 'spt-id-lens');
  assert.equal(rawItemUri.authority, 'entity');
  assert.equal(rawItemUri.path, '/item/100000000000000000000002.jsonc');

  const rawItemDoc = await vscode.workspace.openTextDocument(rawItemUri);
  assert.equal(rawItemDoc.languageId, 'jsonc');
  const rawItemText = rawItemDoc.getText();
  assert.ok(rawItemText.includes('// SPT_Data: database/templates/items.json'));
  assert.ok(rawItemText.includes('"Synthetic_Rifle"'));
  assert.ok(rawItemText.includes('"100000000000000000000001"'));

  // Inline labels and hover MUST work inside the read-only spt-id-lens:// tab
  const rawLabels = await waitFor(() => {
    const applied = api.getInlineLabels(rawItemDoc.uri);
    return applied.some((l) => l.id === '100000000000000000000001') ? applied : null;
  });
  assert.ok(
    rawLabels.some((l) => l.id === '100000000000000000000001' && l.label === 'Rifle Node'),
    `Expected inline label for _parent inside virtual raw JSON tab, got: ${JSON.stringify(rawLabels)}`
  );

  const parentLineIdx = rawItemText
    .split(/\r?\n/)
    .findIndex((line) => line.includes('100000000000000000000001'));
  assert.ok(parentLineIdx >= 0, 'Virtual item JSON must contain _parent ID line');
  const parentCol = rawItemDoc.lineAt(parentLineIdx).text.indexOf('100000000000000000000001') + 4;
  const virtualHover = await waitFor(async () => {
    const text = await getHoverText(rawItemDoc.uri, new vscode.Position(parentLineIdx, parentCol));
    return text.includes('Rifle Node') ? text : null;
  });
  assert.ok(virtualHover.includes('Rifle Node'));

  // Read-only virtual tab must emit 0 SPT diagnostics and must NOT offer inline // comment edit
  assert.deepEqual(
    vscode.languages.getDiagnostics(rawItemDoc.uri).filter((d) => d.source === 'SPT ID Lens'),
    []
  );
  const virtualActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    rawItemDoc.uri,
    new vscode.Range(parentLineIdx, parentCol, parentLineIdx, parentCol)
  );
  assert.equal(
    (virtualActions ?? []).some((a) => a.title.includes('Annotate ID with inline comment')),
    false,
    'Read-only virtual tab must not offer inline comment edit action'
  );

  // Inspect Parent via openRawJson({ id, kind })
  const rawParentUri = await vscode.commands.executeCommand<vscode.Uri | undefined>(
    CMD_OPEN_RAW_JSON,
    { id: '100000000000000000000001', kind: 'node' }
  );
  assert.equal(rawParentUri?.toString(), 'spt-id-lens://entity/node/100000000000000000000001.jsonc');
  const rawParentDoc = await vscode.workspace.openTextDocument(rawParentUri!);
  assert.ok(rawParentDoc.getText().includes('"Node_Category_Root"'));

  // 6b2. Phase 4: Sidebar Browser TreeView modes (Nodes / Handbook / Kinds), filter, and Peek Descendants hover/command
  const nodeBrowserSnap = api.getBrowserTreeSnapshot({ mode: 'nodes' });
  assert.ok(
    nodeBrowserSnap.roots.some((r) => r.id === '100000000000000000000001'),
    `Expected Rifle Node root in nodes browser, got: ${JSON.stringify(nodeBrowserSnap.roots)}`
  );
  const hbBrowserSnap = api.getBrowserTreeSnapshot({ mode: 'handbook' });
  assert.ok(
    hbBrowserSnap.roots.some((r) => r.id === '200000000000000000000001'),
    `Expected handbook category root in handbook browser, got: ${JSON.stringify(hbBrowserSnap.roots)}`
  );
  const kindsBrowserDefault = api.getBrowserTreeSnapshot({ mode: 'kinds' });
  assert.equal(
    kindsBrowserDefault.roots.some((r) => r.id === 'kind:itemSlot'),
    false,
    'Structural itemSlot kind must be hidden by default in kinds browser'
  );
  const filteredBrowser = api.getBrowserTreeSnapshot({ mode: 'nodes', filter: 'Carbines' });
  assert.ok(
    filteredBrowser.roots.some((r) => r.id === '100000000000000000000002'),
    'Browser filter must find Test Carbines Mk1'
  );

  // Node hover must include Peek Descendants link with strictly scoped enabledCommands
  const nodeHoverMds = await waitFor(async () => {
    const mds = await getHoverMarkdowns(rawItemDoc.uri, new vscode.Position(parentLineIdx, parentCol));
    return mds.some((m) => m.value.includes('Peek Descendants')) ? mds : null;
  });
  const nodeMd = nodeHoverMds.find((m) => m.value.includes('Peek Descendants'))!;
  assert.notEqual(nodeMd.isTrusted, true);
  assert.ok(typeof nodeMd.isTrusted === 'object' && nodeMd.isTrusted !== null);
  assert.ok(nodeMd.isTrusted.enabledCommands.includes('sptIdLens.peekDescendants'));

  // Programmatic Peek Descendants on both Node and Handbook Category resolves leaf item
  const nodePeek = await vscode.commands.executeCommand<{ count: number; ids: string[] } | undefined>(
    'sptIdLens.peekDescendants',
    { id: '100000000000000000000001', mode: 'list' }
  );
  assert.deepEqual(nodePeek?.ids, ['100000000000000000000002']);
  const hbPeek = await vscode.commands.executeCommand<{ count: number; ids: string[] } | undefined>(
    'sptIdLens.peekDescendants',
    { id: '200000000000000000000001', mode: 'list' }
  );
  assert.deepEqual(hbPeek?.ids, ['100000000000000000000002']);

  // Peek Descendants on a leaf item resolves its parent Node automatically
  const sampleEditorForPeek = await vscode.window.showTextDocument(sampleDoc);
  sampleEditorForPeek.selection = new vscode.Selection(1, 16, 1, 16);
  const leafCursorPeek = await vscode.commands.executeCommand<
    { parentId: string; count: number; ids: string[] } | undefined
  >('sptIdLens.peekDescendants', { mode: 'list' });
  assert.equal(leafCursorPeek?.parentId, '100000000000000000000001');
  assert.deepEqual(leafCursorPeek?.ids, ['100000000000000000000002']);

  // Default Browser mode is Handbook Categories; exercise mode/filter/clear commands
  assert.equal(api.getBrowserTreeSnapshot().mode, 'handbook');
  assert.equal(
    await vscode.commands.executeCommand<string>('sptIdLens.browserSwitchMode', 'nodes'),
    'nodes'
  );
  assert.equal(api.getBrowserTreeSnapshot().mode, 'nodes');
  assert.equal(
    await vscode.commands.executeCommand<string>('sptIdLens.browserFilter', 'Carbines'),
    'Carbines'
  );
  assert.equal(api.getBrowserTreeSnapshot().filter, 'Carbines');
  await vscode.commands.executeCommand('sptIdLens.browserClearFilter');
  assert.equal(api.getBrowserTreeSnapshot().filter, '');
  assert.equal(
    await vscode.commands.executeCommand<string>('sptIdLens.browserSwitchMode', 'handbook'),
    'handbook'
  );
  assert.equal(api.getBrowserTreeSnapshot().mode, 'handbook');

  // Phase 5: Copy MCP Server Config produces valid JSON pointing to bundled dist/mcp-server.js
  const mcpCfgJson = await vscode.commands.executeCommand<string>('sptIdLens.copyMcpConfig');
  assert.ok(mcpCfgJson, 'copyMcpConfig must return config JSON');
  const parsedMcpCfg = JSON.parse(mcpCfgJson) as {
    mcpServers: { 'spt-id-lens': { command: string; args: string[] } };
  };
  assert.equal(parsedMcpCfg.mcpServers['spt-id-lens'].command, 'node');
  assert.ok(
    parsedMcpCfg.mcpServers['spt-id-lens'].args[0]?.replace(/\\/g, '/').endsWith('/dist/mcp-server.js')
  );
  assert.equal(await vscode.env.clipboard.readText(), mcpCfgJson);

  // VS Code native .vscode/mcp.json format ("servers" + type: "stdio")
  const vsMcpCfgJson = await vscode.commands.executeCommand<string>('sptIdLens.copyMcpConfig', {
    format: 'vscode',
  });
  assert.ok(vsMcpCfgJson, 'copyMcpConfig({ format: "vscode" }) must return config JSON');
  const parsedVsMcp = JSON.parse(vsMcpCfgJson) as {
    servers: { 'spt-id-lens': { type: string; command: string; args: string[] } };
  };
  assert.equal(parsedVsMcp.servers['spt-id-lens'].type, 'stdio');
  assert.equal(parsedVsMcp.servers['spt-id-lens'].command, 'node');

  // 6c. Go-to-Definition & Inline Peek (vanilla -> spt-id-lens://, recursive virtual -> virtual, .sptids -> file://, self-ID -> file://)
  const extractDefUri = (
    item: vscode.Location | vscode.LocationLink
  ): { uri: vscode.Uri; range: vscode.Range; origin?: vscode.Range } =>
    'targetUri' in item
      ? {
          uri: item.targetUri,
          range: item.targetSelectionRange ?? item.targetRange,
          origin: item.originSelectionRange,
        }
      : { uri: item.uri, range: item.range };

  // Vanilla ID in workspace file -> virtual spt-id-lens:// URI with exact origin range
  const vanillaDefs = await vscode.commands.executeCommand<
    Array<vscode.Location | vscode.LocationLink>
  >('vscode.executeDefinitionProvider', sampleDoc.uri, new vscode.Position(1, 16));
  assert.ok(vanillaDefs && vanillaDefs.length >= 1, 'Expected DefinitionProvider target for vanilla item');
  const vanillaDef0 = extractDefUri(vanillaDefs[0]!);
  assert.equal(
    vanillaDef0.uri.toString(),
    'spt-id-lens://entity/item/100000000000000000000002.jsonc'
  );
  assert.ok(vanillaDef0.origin, 'Expected LocationLink originSelectionRange on vanilla definition');
  assert.equal(sampleDoc.getText(vanillaDef0.origin), '100000000000000000000002');

  // Recursive Go-to-Definition inside virtual spt-id-lens:// tab -> parent node virtual URI
  const virtualDefs = await vscode.commands.executeCommand<
    Array<vscode.Location | vscode.LocationLink>
  >('vscode.executeDefinitionProvider', rawItemDoc.uri, new vscode.Position(parentLineIdx, parentCol));
  assert.ok(virtualDefs && virtualDefs.length >= 1, 'Expected recursive definition inside virtual tab');
  assert.equal(
    extractDefUri(virtualDefs[0]!).uri.toString(),
    'spt-id-lens://entity/node/100000000000000000000001.jsonc'
  );

  // Custom .sptids ID -> exact Server/.sptids.jsonc key line & column
  const customDefs = await vscode.commands.executeCommand<
    Array<vscode.Location | vscode.LocationLink>
  >('vscode.executeDefinitionProvider', customHoverDoc.uri, new vscode.Position(0, 16));
  assert.ok(customDefs && customDefs.length >= 1, 'Expected definition target for .sptids custom ID');
  const customDef0 = extractDefUri(customDefs[0]!);
  assert.equal(customDef0.uri.scheme, 'file');
  assert.equal(customDef0.uri.fsPath.toLowerCase(), nestedSptIdsPath.toLowerCase());
  const nestedDocForDef = await vscode.workspace.openTextDocument(customDef0.uri);
  assert.equal(
    nestedDocForDef.getText(customDef0.range).toLowerCase(),
    'cccccccccccc000000000001'
  );

  // Workspace C# self-ID reference in src/consumer.ts -> exact declaration in src/provider.cs
  const consumerLines = consumerDoc.getText().split(/\r?\n/);
  const selfRefLine = consumerLines.findIndex((l) => l.includes('bbbb00000000000000000001'));
  assert.ok(selfRefLine >= 0, 'consumer.ts must contain self-ID reference');
  const selfRefCol = consumerLines[selfRefLine]!.indexOf('bbbb00000000000000000001') + 4;
  const selfDefs = await vscode.commands.executeCommand<
    Array<vscode.Location | vscode.LocationLink>
  >('vscode.executeDefinitionProvider', consumerDoc.uri, new vscode.Position(selfRefLine, selfRefCol));
  assert.ok(selfDefs && selfDefs.length >= 1, 'Expected definition target for C# self-ID');
  const selfDef0 = extractDefUri(selfDefs[0]!);
  assert.equal(selfDef0.uri.scheme, 'file');
  assert.equal(
    selfDef0.uri.fsPath.toLowerCase(),
    join(wsRoot, 'src', 'provider.cs').toLowerCase()
  );
  const providerDocForDef = await vscode.workspace.openTextDocument(selfDef0.uri);
  assert.equal(
    providerDocForDef.getText(selfDef0.range).toLowerCase(),
    'bbbb00000000000000000001'
  );

  // Hover & Go to Declaration for workspace self-ID in src/consumer.ts
  await vscode.window.showTextDocument(consumerDoc);
  const selfHoverMds = await waitFor(async () => {
    const mds = await getHoverMarkdowns(
      consumerDoc.uri,
      new vscode.Position(selfRefLine, selfRefCol)
    );
    return mds.some((m) => m.value.includes('Workspace Self-ID')) ? mds : null;
  });
  const selfHoverMd = selfHoverMds.find((m) => m.value.includes('Workspace Self-ID'))!;
  assert.ok(selfHoverMd.value.includes('provider.cs:1'));
  assert.ok(selfHoverMd.value.includes('[Go to Declaration](command:sptIdLens.openRawJson?'));
  assert.ok(selfHoverMd.value.includes('[Copy ID](command:sptIdLens._copyId?'));
  assert.equal(selfHoverMd.value.includes('Inspect Raw JSON'), false);
  assert.notEqual(selfHoverMd.isTrusted, true);
  assert.ok(typeof selfHoverMd.isTrusted === 'object' && selfHoverMd.isTrusted !== null);
  assert.deepEqual(selfHoverMd.isTrusted.enabledCommands, [CMD_OPEN_RAW_JSON, CMD_COPY_ID]);

  const jumpedSelfUri = await vscode.commands.executeCommand<vscode.Uri | undefined>(
    CMD_OPEN_RAW_JSON,
    { id: 'bbbb00000000000000000001', kind: 'custom' }
  );
  assert.equal(
    jumpedSelfUri?.fsPath.toLowerCase(),
    join(wsRoot, 'src', 'provider.cs').toLowerCase()
  );

  // Re-focus rawItemDoc so we can verify live refresh when switching to snapshot mode below
  await vscode.window.showTextDocument(rawItemDoc);

  // 7. Snapshot switching (live SPT_Data -> .json.gz snapshot -> back)
  const snapshotPath = process.env['SPT_ID_LENS_TEST_SNAPSHOT'];
  assert.ok(snapshotPath, 'SPT_ID_LENS_TEST_SNAPSHOT must be provided for Scenario A snapshot test');
  {
    await vscode.commands.executeCommand('sptIdLens.selectDataSource', {
      sourcePath: snapshotPath,
    });
    await waitFor(() => {
      const st = api.getIndexStatus();
      return st.state === 'ready' && st.summary.source.kind === 'snapshot' ? st : null;
    });

    // Already-open spt-id-lens:// tab must automatically refresh with the snapshot banner
    await waitFor(() => {
      const txt = rawItemDoc.getText();
      return txt.includes('// Pruned snapshot entry — switch to live SPT_Data for full raw JSON') &&
        txt.includes('"Snap_Rifle"')
        ? txt
        : null;
    });

    await vscode.window.showTextDocument(sampleDoc);
    const snapHover = await waitFor(async () => {
      const text = await getHoverText(sampleDoc.uri, new vscode.Position(1, 16));
      return text.includes('Snap Rifle') && text.includes('Snapshot (English display names)')
        ? text
        : null;
    });
    assert.ok(snapHover.includes('Snap Rifle'));

    const snapStatus = new Map(api.getStatusViewItems().map((item) => [item.id, item]));
    assert.equal(snapStatus.get('source')?.description, 'Snapshot (English display names)');
    assert.equal(snapStatus.get('locale')?.description, 'en (snapshot)');
    assert.equal(snapStatus.get('installed-mods')?.description, 'Unavailable (snapshot)');

    // Enabling installed mod indexing on a snapshot must return null and must not hang
    const snapToggleRes = await vscode.commands.executeCommand<boolean | null>(
      'sptIdLens.toggleIndexInstalledMods'
    );
    assert.equal(snapToggleRes, null);

    // Programmatic locale change on snapshot must not hang and must remain English
    await vscode.commands.executeCommand('sptIdLens.selectLocale', { locale: 'fr' });
    const afterSnapLocale = api.getIndexStatus();
    assert.equal(afterSnapLocale.state, 'ready');
    if (afterSnapLocale.state === 'ready') {
      assert.equal(afterSnapLocale.summary.locale, 'en');
    }
  }

  // 8. Phase 3: Trusted extraIdFiles (WTT mod) indexing, Go-to-Definition, scanWorkspace parity & Export .sptids.jsonc
  const wttModDir = process.env['SPT_ID_LENS_TEST_WTT_MOD'];
  if (wttModDir) {
    assert.equal(api.getWorkspaceState().isWorkspaceTrusted, true);
    const cfg = vscode.workspace.getConfiguration('sptIdLens', vscode.Uri.file(wsRoot));
    await cfg.update('extraIdFiles', [wttModDir], vscode.ConfigurationTarget.Workspace);

    await waitFor(() =>
      api.hasCustomEntity('f11100000000000000000001') &&
      api.getWorkspaceState().externalCustomEntityCount >= 1
        ? true
        : null
    );

    // Hover & Go-to-Definition resolve the WTT mod item to its exact rifles.jsonc declaration
    const extRefDoc = await vscode.workspace.openTextDocument({
      language: 'jsonc',
      content: '{ "wtt": "f11100000000000000000001" }\n',
    });
    await vscode.window.showTextDocument(extRefDoc);
    const extHover = await waitFor(async () => {
      const text = await getHoverText(extRefDoc.uri, new vscode.Position(0, 14));
      return text.includes('WTT External Carbine') ? text : null;
    });
    assert.ok(extHover.includes('WTT External Carbine'));
    assert.ok(
      extHover.includes('[Go to Declaration](command:sptIdLens.openRawJson?'),
      `Expected Go to Declaration link in external WTT hover, got:\n${extHover}`
    );

    // Open Raw SPT JSON on a custom/WTT ID jumps straight to its declaration file
    const jumpedCustomUri = await vscode.commands.executeCommand<vscode.Uri | undefined>(
      CMD_OPEN_RAW_JSON,
      { id: 'f11100000000000000000001', kind: 'item' }
    );
    assert.ok(
      jumpedCustomUri?.fsPath.toLowerCase().endsWith('rifles.jsonc'),
      `Expected openRawJson on WTT item to jump to rifles.jsonc, got: ${jumpedCustomUri?.toString()}`
    );

    const extDefs = await vscode.commands.executeCommand<
      Array<vscode.Location | vscode.LocationLink>
    >('vscode.executeDefinitionProvider', extRefDoc.uri, new vscode.Position(0, 14));
    assert.ok(extDefs && extDefs.length >= 1, 'Expected definition target for external WTT mod ID');
    const extDefUri = 'targetUri' in extDefs[0]! ? extDefs[0]!.targetUri : extDefs[0]!.uri;
    assert.ok(
      extDefUri.fsPath.toLowerCase().endsWith('rifles.jsonc'),
      `Expected WTT Go-to-Definition target rifles.jsonc, got: ${extDefUri.fsPath}`
    );

    // Export .sptids.jsonc from Mod creates schema-valid .sptids.jsonc inside the WTT mod dir
    const exportSummary = await vscode.commands.executeCommand<{
      targetPath: string;
      addedCount: number;
      skippedVanillaCount: number;
    } | null>('sptIdLens.exportSptIdsFromMod', { modDir: wttModDir });
    assert.ok(exportSummary, 'exportSptIdsFromMod must return a summary');
    assert.equal(exportSummary.addedCount, 1);
    const exportedDoc = await vscode.workspace.openTextDocument(exportSummary.targetPath);
    assert.ok(exportedDoc.getText().includes('f11100000000000000000001'));
    assert.ok(exportedDoc.getText().includes('WTT External Carbine'));
    await vscode.window.showTextDocument(exportedDoc);
    await new Promise((r) => setTimeout(r, 500));
    const exportSchemaDiags = vscode.languages
      .getDiagnostics(exportedDoc.uri)
      .filter((d) => d.source !== 'SPT ID Lens');
    assert.deepEqual(
      exportSchemaDiags.map((d) => d.message),
      [],
      `Exported .sptids.jsonc must have 0 JSON schema warnings, got: ${exportSchemaDiags
        .map((d) => d.message)
        .join('; ')}`
    );

    // Dirty .sptids.jsonc buffer must stay dirty (not force-saved) across exportSptIdsFromMod
    const dirtyMarker = '// keep-unsaved-export-edit';
    const dirtyEdit = new vscode.WorkspaceEdit();
    dirtyEdit.insert(exportedDoc.uri, new vscode.Position(0, 0), `${dirtyMarker}\n`);
    await vscode.workspace.applyEdit(dirtyEdit);
    assert.equal(exportedDoc.isDirty, true, 'Expected .sptids.jsonc buffer to be dirty before re-export');
    const reExportSummary = await vscode.commands.executeCommand<{
      updatedCount: number;
    } | null>('sptIdLens.exportSptIdsFromMod', { modDir: wttModDir, overwriteExisting: true });
    assert.equal(reExportSummary?.updatedCount, 1);
    assert.equal(
      exportedDoc.isDirty,
      true,
      'exportSptIdsFromMod must preserve !wasDirty and avoid force-saving an already-dirty buffer'
    );
    assert.ok(exportedDoc.getText().includes(dirtyMarker));
    await exportedDoc.save();

    // Reset extraIdFiles
    await cfg.update('extraIdFiles', [], vscode.ConfigurationTarget.Workspace);
  }

  // 9. Wave 2: Legacy .sptids hover/Go-to-Def/0 schema warnings/non-destructive Quick Fix + spt-id-highlighter.language fallback
  const liveFixturePath = process.env['SPT_ID_LENS_TEST_FIXTURE'];
  assert.ok(liveFixturePath, 'SPT_ID_LENS_TEST_FIXTURE must be provided for Wave 2 host E2E');
  {
    const wsCfg = vscode.workspace.getConfiguration('sptIdLens', vscode.Uri.file(wsRoot));
    // Clear any explicit sptIdLens.locale set by earlier locale-switch step so fallback is exercised cleanly
    await wsCfg.update('locale', undefined, vscode.ConfigurationTarget.Global);
    await wsCfg.update('locale', undefined, vscode.ConfigurationTarget.Workspace);
    await vscode.commands.executeCommand('sptIdLens.selectDataSource', {
      sourcePath: liveFixturePath,
    });
    await waitFor(() => {
      const st = api.getIndexStatus();
      return st.state === 'ready' && st.summary.source.kind === 'spt-data' ? st : null;
    });

    const legacyDir = join(wsRoot, 'LegacyMod');
    mkdirSync(legacyDir, { recursive: true });
    const legacyId = '69a000000000000000000001';
    const legacyUnknownId = '69a000000000000000000099';
    const legacySptIdsPath = join(legacyDir, '.sptids');
    const legacySptIdsText = [
      '{',
      `  "${legacyId}": {`,
      '    "en": {',
      '      "Name": "Legacy EN Carbine",',
      '      "ShortName": "LEC",',
      '      "Type": "Item"',
      '    },',
      '    "fr": {',
      '      "Name": "Carabine FR Legacy",',
      '      "ShortName": "CFL"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n');
    writeFileSync(legacySptIdsPath, legacySptIdsText, 'utf8');

    const legacyModPath = join(legacyDir, 'mod.ts');
    writeFileSync(
      legacyModPath,
      [
        `export const knownLegacy = "${legacyId}";`,
        `export const unknownLegacy = "${legacyUnknownId}";`,
        '',
      ].join('\n'),
      'utf8'
    );

    await vscode.commands.executeCommand('sptIdLens.reloadDatabase');
    await waitFor(() => (api.hasCustomEntity(legacyId) ? true : null));

    const legacyModDoc = await vscode.workspace.openTextDocument(legacyModPath);
    await vscode.window.showTextDocument(legacyModDoc);

    // Hover resolves legacy English entry
    const legacyHoverEn = await waitFor(async () => {
      const text = await getHoverText(legacyModDoc.uri, new vscode.Position(0, 32));
      return text.includes('Legacy EN Carbine') ? text : null;
    });
    assert.ok(legacyHoverEn.includes('Legacy EN Carbine'));

    // Go-to-Definition jumps directly to LegacyMod/.sptids at the 24-hex key
    const legacyDefs = await vscode.commands.executeCommand<
      Array<vscode.Location | vscode.LocationLink>
    >('vscode.executeDefinitionProvider', legacyModDoc.uri, new vscode.Position(0, 32));
    assert.ok(legacyDefs && legacyDefs.length >= 1, 'Expected definition for legacy .sptids ID');
    const legacyDef0 = extractDefUri(legacyDefs[0]!);
    assert.equal(legacyDef0.uri.fsPath.toLowerCase(), legacySptIdsPath.toLowerCase());
    const legacySptIdsDoc = await vscode.workspace.openTextDocument(legacySptIdsPath);
    assert.equal(legacySptIdsDoc.getText(legacyDef0.range).toLowerCase(), legacyId);

    // Legacy .sptids must have 0 JSON schema warnings under widened sptids.v1.schema.json
    await vscode.window.showTextDocument(legacySptIdsDoc);
    await new Promise((r) => setTimeout(r, 500));
    const legacySchemaDiags = vscode.languages
      .getDiagnostics(legacySptIdsDoc.uri)
      .filter((d) => d.source !== 'SPT ID Lens');
    assert.deepEqual(
      legacySchemaDiags.map((d) => d.message),
      [],
      `Expected 0 JSON schema warnings on legacy .sptids, got: ${legacySchemaDiags
        .map((d) => d.message)
        .join('; ')}`
    );

    // Read-only fallback to spt-id-highlighter.language = "fr" switches both vanilla & legacy .sptids locale
    // Write directly to .vscode/settings.json (simulating a user who uninstalled refringe.spt-id-highlighter)
    const wsSettingsPath = join(wsRoot, '.vscode', 'settings.json');
    const prevSettingsRaw = readFileSync(wsSettingsPath, 'utf8');
    const parsedSettings = JSON.parse(prevSettingsRaw) as Record<string, unknown>;
    delete parsedSettings['sptIdLens.locale'];
    parsedSettings['spt-id-highlighter.language'] = 'fr';
    writeFileSync(wsSettingsPath, `${JSON.stringify(parsedSettings, null, 2)}\n`, 'utf8');

    await waitFor(() => {
      const st = api.getIndexStatus();
      return api.getEffectiveLocale() === 'fr' &&
        st.state === 'ready' &&
        st.summary.locale === 'fr'
        ? st
        : null;
    });

    await vscode.window.showTextDocument(legacyModDoc);
    const legacyHoverFr = await waitFor(async () => {
      const text = await getHoverText(legacyModDoc.uri, new vscode.Position(0, 32));
      return text.includes('Carabine FR Legacy') ? text : null;
    });
    assert.ok(legacyHoverFr.includes('Carabine FR Legacy'));

    // Non-destructive Quick Fix on unknown ID inside LegacyMod/mod.ts routes to sibling .sptids.jsonc
    await vscode.commands.executeCommand(CMD_ADD_SPTID, legacyModDoc.uri, legacyUnknownId, {
      label: 'Added Beside Legacy',
    });
    const siblingJsoncPath = join(legacyDir, '.sptids.jsonc');
    assert.equal(
      existsSync(siblingJsoncPath),
      true,
      'Quick Fix next to legacy .sptids must create sibling .sptids.jsonc'
    );
    assert.equal(
      readFileSync(legacySptIdsPath, 'utf8'),
      legacySptIdsText,
      'Legacy .sptids file MUST remain untouched after Quick Fix'
    );
    const siblingDoc = await vscode.workspace.openTextDocument(siblingJsoncPath);
    assert.ok(siblingDoc.getText().includes(legacyUnknownId));
    await vscode.window.showTextDocument(siblingDoc);
    await new Promise((r) => setTimeout(r, 500));
    const siblingSchemaDiags = vscode.languages
      .getDiagnostics(siblingDoc.uri)
      .filter((d) => d.source !== 'SPT ID Lens');
    assert.deepEqual(
      siblingSchemaDiags.map((d) => d.message),
      [],
      `Expected 0 JSON schema warnings on sibling .sptids.jsonc, got: ${siblingSchemaDiags
        .map((d) => d.message)
        .join('; ')}`
    );

    // Restore workspace settings.json
    writeFileSync(wsSettingsPath, prevSettingsRaw, 'utf8');
  }

  // 10. Portable parentId export from installed user/mods/ into workspace .sptids.jsonc + live schema & hover verification
  {
    const installedModsDir = join(dirname(wsRoot), 'installed-mods-fixture', 'user', 'mods');
    const installedModItemId = 'f22200000000000000000001';
    const expectedVanillaNodeId = '100000000000000000000001';
    mkdirSync(join(installedModsDir, 'ModAlpha', 'db', 'CustomItems'), { recursive: true });
    writeFileSync(
      join(installedModsDir, 'ModAlpha', 'db', 'CustomItems', 'rifles.json'),
      JSON.stringify(
        {
          [installedModItemId]: {
            itemTplToClone: '100000000000000000000002',
            locales: {
              en: {
                name: 'Portable Installed Carbine',
                shortName: 'PIC',
              },
            },
          },
        },
        null,
        2
      ),
      'utf8'
    );

    const workspaceTarget = join(wsRoot, '.sptids.jsonc');
    const installedExport = await vscode.commands.executeCommand<{
      targetPath: string;
      addedCount: number;
      warnings?: readonly string[];
    } | null>('sptIdLens.exportSptIdsFromMod', {
      installedModsDir,
      targetPath: workspaceTarget,
    });
    assert.ok(installedExport, 'exportSptIdsFromMod with installedModsDir must return a summary');
    assert.equal(installedExport.targetPath.toLowerCase(), workspaceTarget.toLowerCase());
    assert.equal(installedExport.addedCount, 1);
    assert.deepEqual(installedExport.warnings ?? [], []);

    const portableDoc = await vscode.workspace.openTextDocument(workspaceTarget);
    const portableText = portableDoc.getText();
    assert.ok(portableText.includes(installedModItemId), 'Exported .sptids.jsonc must include custom ID');
    assert.ok(
      portableText.includes(`"parentId": "${expectedVanillaNodeId}"`),
      `Exported .sptids.jsonc must resolve itemTplToClone parentId ${expectedVanillaNodeId}, got:\n${portableText}`
    );

    await vscode.window.showTextDocument(portableDoc);
    await new Promise((r) => setTimeout(r, 500));
    const portableSchemaDiags = vscode.languages
      .getDiagnostics(portableDoc.uri)
      .filter((d) => d.source !== 'SPT ID Lens');
    assert.deepEqual(
      portableSchemaDiags.map((d) => d.message),
      [],
      `Portable .sptids.jsonc with parentId must have 0 JSON schema warnings, got: ${portableSchemaDiags
        .map((d) => d.message)
        .join('; ')}`
    );

    // Pure portable hover (extraIdFiles=[], indexInstalledMods=false) must display Parent + Inspect Parent link
    await waitFor(() => (api.hasCustomEntity(installedModItemId) ? true : null));
    const portableRefDoc = await vscode.workspace.openTextDocument({
      language: 'jsonc',
      content: `{ "custom": "${installedModItemId}" }\n`,
    });
    await vscode.window.showTextDocument(portableRefDoc);
    const portableHover = await waitFor(async () => {
      const text = await getHoverText(portableRefDoc.uri, new vscode.Position(0, 18));
      return text.includes('Portable Installed Carbine') && text.includes('Inspect Parent')
        ? text
        : null;
    });
    assert.ok(
      portableHover.includes(expectedVanillaNodeId),
      `Expected portable hover to show parentId ${expectedVanillaNodeId}, got:\n${portableHover}`
    );
    assert.ok(
      portableHover.includes('[Inspect Parent](command:sptIdLens.openRawJson?'),
      `Expected portable hover to include Inspect Parent action link, got:\n${portableHover}`
    );
  }
}

async function runNonSptGlobalScenario(
  ext: vscode.Extension<SptIdLensApi>,
  api: SptIdLensApi,
  wsRoot: string
): Promise<void> {
  assert.equal(ext.isActive, true, 'Extension must activate cleanly');

  // Wait for Global sptIdLens.dataSource index to load
  await waitFor(() => {
    const st = api.getIndexStatus();
    return st.state === 'ready' ? st : null;
  });

  // Workspace signal MUST stay quiet despite Global dataSource + bare BepInEx .csproj + package.json
  const wsState = api.getWorkspaceState();
  assert.equal(
    wsState.isSptWorkspace,
    false,
    `Non-SPT workspace must remain quiet even with Global dataSource set; reasons=${wsState.reasons.join(', ')}`
  );
  assert.equal(
    api.isStatusBarVisible(),
    false,
    'Status Bar must stay hidden in non-SPT workspace before any editor with SPT IDs is opened'
  );

  const appDoc = await vscode.workspace.openTextDocument(join(wsRoot, 'app.json'));
  await vscode.window.showTextDocument(appDoc);

  // Opening an editor with a recognized SPT ID shows the Status Bar even outside an SPT workspace
  await waitFor(() => (api.isStatusBarVisible() ? true : null));

  // Hover still works via Global dataSource
  const hoverText = await waitFor(async () => {
    const text = await getHoverText(appDoc.uri, new vscode.Position(1, 16));
    return text.includes('Test Carbines Mk1') ? text : null;
  });
  assert.ok(hoverText.includes('Test Carbines Mk1'));

  // Switching to an unrelated file with no recognized SPT IDs hides the Status Bar again
  const plainDoc = await vscode.workspace.openTextDocument({
    language: 'plaintext',
    content: 'hello world without any ids\n',
  });
  await vscode.window.showTextDocument(plainDoc);
  await waitFor(() => (!api.isStatusBarVisible() ? true : null));
  await vscode.window.showTextDocument(appDoc);
  await waitFor(() => (api.isStatusBarVisible() ? true : null));

  // Wait briefly and verify ZERO SPT ID Lens diagnostics are emitted
  await new Promise((r) => setTimeout(r, 800));
  const ours = vscode.languages
    .getDiagnostics(appDoc.uri)
    .filter((d) => d.source === 'SPT ID Lens');
  assert.deepEqual(
    ours,
    [],
    `Expected 0 diagnostics in non-SPT workspace with Global dataSource, got ${ours.length}`
  );

  const statusItems = new Map(api.getStatusViewItems().map((i) => [i.id, i]));
  assert.equal(statusItems.get('diagnostics')?.description, 'Quiet (non-SPT workspace)');

  // Scan Workspace in a non-SPT workspace stays quiet and returns null
  const nonSptScan = await vscode.commands.executeCommand('sptIdLens.scanWorkspace');
  assert.equal(nonSptScan, null);
  assert.deepEqual(
    vscode.languages.getDiagnostics(appDoc.uri).filter((d) => d.source === 'SPT ID Lens'),
    []
  );

  // Strict .json + absent mod.watch.jsonc must never offer inline // comments or watchedIds actions
  const nonSptActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
    'vscode.executeCodeActionProvider',
    appDoc.uri,
    new vscode.Range(1, 16, 1, 16)
  );
  assert.equal(
    (nonSptActions ?? []).some((a) => a.title.includes('Annotate ID with inline comment')),
    false,
    'Strict .json must never offer inline // comment action'
  );
  assert.equal(
    (nonSptActions ?? []).some((a) => a.title.includes('mod.watch.jsonc')),
    false,
    'Workspaces without a loaded mod.watch.jsonc must never offer watchedIds/watchedParents actions'
  );

  // Quiet-outside-SPT zero-popup invariant (including stale Global dataSource and autoDetect)
  assert.deepEqual(
    api.getShownOnboardingNotices(),
    [],
    'Non-SPT workspace must emit zero onboarding popups'
  );
  const nonSptCfg = vscode.workspace.getConfiguration('sptIdLens');
  const staleGlobalPath = join(wsRoot, 'does-not-exist-spt-data');
  await nonSptCfg.update('dataSource', staleGlobalPath, vscode.ConfigurationTarget.Global);
  await waitFor(() => {
    const st = api.getIndexStatus();
    return st.state === 'error' && st.sourcePath === staleGlobalPath ? st : null;
  });
  await vscode.window.showTextDocument(plainDoc);
  await waitFor(() => (!api.isStatusBarVisible() ? true : null));
  assert.equal(
    api.getWorkspaceState().isSptWorkspace,
    false,
    'Stale Global dataSource must never turn a non-SPT workspace into an SPT workspace'
  );
  assert.deepEqual(
    vscode.languages.getDiagnostics(appDoc.uri).filter((d) => d.source === 'SPT ID Lens'),
    [],
    'Stale Global dataSource in non-SPT workspace must emit 0 diagnostics'
  );
  assert.deepEqual(
    api.getShownOnboardingNotices(),
    [],
    'Stale Global dataSource in non-SPT workspace must emit zero onboarding popups'
  );

  await nonSptCfg.update('autoDetect', true, vscode.ConfigurationTarget.Global);
  await nonSptCfg.update('dataSource', '', vscode.ConfigurationTarget.Global);
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(
    api.getShownOnboardingNotices(),
    [],
    'Non-SPT workspace must emit zero onboarding popups even with autoDetect enabled'
  );

  // Also verify initializeDataSource suppresses load-error toasts in a non-SPT workspace
  const corruptAutoDir = mkdtempSync(join(tmpdir(), 'spt-id-lens-nonspt-err-'));
  const prevSptDataDir = process.env['SPT_DATA_DIR'];
  try {
    mkdirSync(join(corruptAutoDir, 'SPT_Data', 'database', 'templates'), { recursive: true });
    writeFileSync(
      join(corruptAutoDir, 'SPT_Data', 'database', 'templates', 'items.json'),
      '{ CORRUPT_NON_SPT',
      'utf8'
    );
    process.env['SPT_DATA_DIR'] = corruptAutoDir;
    await nonSptCfg.update('autoDetect', false, vscode.ConfigurationTarget.Global);
    await waitFor(() => (api.getIndexStatus().state === 'unconfigured' ? true : null));
    await nonSptCfg.update('autoDetect', true, vscode.ConfigurationTarget.Global);
    await waitFor(() => (api.getIndexStatus().state === 'error' ? true : null));
    assert.deepEqual(
      api.getShownOnboardingNotices(),
      [],
      'Automatic startup load error in non-SPT workspace must suppress error toasts'
    );

    // Explicit user Select Data Source in a non-SPT workspace must still surface load errors
    await vscode.commands.executeCommand('sptIdLens.selectDataSource', {
      sourcePath: corruptAutoDir,
      scope: 'global',
    });
    await waitFor(() =>
      api.getShownOnboardingNotices().includes('load-error') ? true : null
    );
    await nonSptCfg.update('dataSource', '', vscode.ConfigurationTarget.Global);
  } finally {
    if (prevSptDataDir === undefined) {
      delete process.env['SPT_DATA_DIR'];
    } else {
      process.env['SPT_DATA_DIR'] = prevSptDataDir;
    }
    try {
      rmSync(corruptAutoDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

async function runVsixBlackboxScenario(
  ext: vscode.Extension<SptIdLensApi>,
  api: SptIdLensApi,
  wsRoot: string
): Promise<void> {
  const expectedExtDir = process.env['SPT_ID_LENS_EXPECTED_EXT_DIR'];
  assert.ok(expectedExtDir, 'SPT_ID_LENS_EXPECTED_EXT_DIR must be provided for VSIX black-box test');
  const normExtPath = normalize(ext.extensionPath).toLowerCase();
  const normExpectedDir = normalize(expectedExtDir).toLowerCase();
  assert.ok(
    normExtPath.startsWith(normExpectedDir),
    `Expected extension to load from installed .vsix dir "${expectedExtDir}", got "${ext.extensionPath}"`
  );

  const sampleDoc = await assertCoreSmoke(ext, api, wsRoot);

  // Verify copyMcpConfig resolves an existing bundled dist/mcp-server.js inside the installed .vsix
  const vsixMcpJson = await vscode.commands.executeCommand<string>('sptIdLens.copyMcpConfig');
  assert.ok(vsixMcpJson, 'copyMcpConfig must return config JSON in installed VSIX');
  const parsedVsixMcp: unknown = JSON.parse(vsixMcpJson);
  const mcpServers =
    typeof parsedVsixMcp === 'object' && parsedVsixMcp !== null && 'mcpServers' in parsedVsixMcp
      ? parsedVsixMcp.mcpServers
      : undefined;
  const sptEntry =
    typeof mcpServers === 'object' && mcpServers !== null && 'spt-id-lens' in mcpServers
      ? mcpServers['spt-id-lens']
      : undefined;
  const sptArgs =
    typeof sptEntry === 'object' && sptEntry !== null && 'args' in sptEntry && Array.isArray(sptEntry.args)
      ? sptEntry.args
      : [];
  const mcpServerArg = typeof sptArgs[0] === 'string' ? sptArgs[0] : undefined;
  assert.ok(mcpServerArg, 'copyMcpConfig must include dist/mcp-server.js path');
  assert.equal(existsSync(mcpServerArg), true, `Installed VSIX mcp-server.js missing: ${mcpServerArg}`);
  assert.ok(
    normalize(mcpServerArg).toLowerCase().startsWith(normExpectedDir),
    `Expected copyMcpConfig server path under "${expectedExtDir}", got "${mcpServerArg}"`
  );
  await vscode.window.showTextDocument(sampleDoc);

  // Execute Quick Fix in black-box VSIX and verify 0 JSON schema warnings via bundled schema
  await vscode.commands.executeCommand(
    CMD_ADD_SPTID,
    sampleDoc.uri,
    'deadbeefdeadbeefdeadbeef',
    { label: 'VSIX Smoke Custom' }
  );
  const sptIdsPath = join(wsRoot, '.sptids.jsonc');
  assert.equal(existsSync(sptIdsPath), true, 'VSIX Quick Fix must create .sptids.jsonc');
  const sptIdsDoc = await vscode.workspace.openTextDocument(sptIdsPath);
  await vscode.window.showTextDocument(sptIdsDoc);

  const jsonLangExt = vscode.extensions.getExtension('vscode.json-language-features');
  assert.ok(jsonLangExt, 'Built-in vscode.json-language-features must be present in VSIX smoke');
  await waitFor(() => (jsonLangExt.isActive ? true : null));
  await new Promise((r) => setTimeout(r, 600));

  const schemaDiags = vscode.languages
    .getDiagnostics(sptIdsDoc.uri)
    .filter((d) => d.source !== 'SPT ID Lens');
  assert.deepEqual(
    schemaDiags.map((d) => d.message),
    [],
    `Expected 0 schema warnings in installed VSIX, got: ${schemaDiags.map((d) => d.message).join('; ')}`
  );
}

async function runUntrustedWorkspaceScenario(
  ext: vscode.Extension<SptIdLensApi>,
  api: SptIdLensApi,
  wsRoot: string
): Promise<void> {
  assert.equal(ext.isActive, true, 'Extension must activate in limited Restricted Mode');
  assert.equal(
    vscode.workspace.isTrusted,
    false,
    'Scenario C MUST run with vscode.workspace.isTrusted === false'
  );

  // Vanilla dataSource from Global user settings still loads cleanly
  await waitFor(() => {
    const st = api.getIndexStatus();
    return st.state === 'ready' ? st : null;
  });

  // External IDs & user/mods MUST stay completely blocked in Restricted Mode
  await new Promise((r) => setTimeout(r, 500));
  const wsState = api.getWorkspaceState();
  assert.equal(wsState.isWorkspaceTrusted, false);
  assert.equal(wsState.externalCustomEntityCount, 0);
  assert.equal(api.hasCustomEntity('f11100000000000000000001'), false);

  // Status Sidebar must show the Restricted Mode notice and disabled Installed Mods row
  const statusItems = new Map(api.getStatusViewItems().map((i) => [i.id, i]));
  const trustItem = statusItems.get('workspace-trust');
  assert.ok(trustItem, 'Expected workspace-trust Restricted Mode row in Status Sidebar');
  assert.ok(trustItem.description?.includes('Restricted Mode'));
  assert.equal(
    statusItems.get('installed-mods')?.description,
    'Disabled (Restricted Mode)'
  );

  // Toggle Installed Mods Indexing must refuse in Restricted Mode
  const untrustedToggleRes = await vscode.commands.executeCommand<boolean | null>(
    'sptIdLens.toggleIndexInstalledMods'
  );
  assert.equal(untrustedToggleRes, null);

  // Export .sptids.jsonc from Mod must refuse in Restricted Mode
  const wttModDir = process.env['SPT_ID_LENS_TEST_WTT_MOD'];
  const exportRes = await vscode.commands.executeCommand('sptIdLens.exportSptIdsFromMod', {
    modDir: wttModDir,
  });
  assert.equal(exportRes, null);

  // Restricted Mode scanWorkspace without an SPT signal must stay quiet and not prompt workspace dataSource
  const untrustedSptIdsPath = join(wsRoot, '.sptids.jsonc');
  const savedUntrustedSptIds = existsSync(untrustedSptIdsPath)
    ? readFileSync(untrustedSptIdsPath, 'utf8')
    : null;
  try {
    if (savedUntrustedSptIds !== null) {
      rmSync(untrustedSptIdsPath, { force: true });
      await waitFor(() => (!api.getWorkspaceState().isSptWorkspace ? true : null));
    }
    const restrictedScan = await vscode.commands.executeCommand('sptIdLens.scanWorkspace');
    assert.equal(
      restrictedScan,
      null,
      'scanWorkspace must return null in Restricted Mode without an SPT workspace signal'
    );
    assert.equal(api.getLastWorkspaceScan(), null);
  } finally {
    if (savedUntrustedSptIds !== null) {
      writeFileSync(untrustedSptIdsPath, savedUntrustedSptIds, 'utf8');
    }
  }

  // Restricted Mode zero-popup invariant (including when workspace dataSource is trust-gated & autoDetect is on)
  assert.deepEqual(
    api.getShownOnboardingNotices(),
    [],
    'Restricted Mode must emit zero startup popups'
  );
  const untrustedCfg = vscode.workspace.getConfiguration('sptIdLens');
  await untrustedCfg.update('autoDetect', true, vscode.ConfigurationTarget.Global);
  await untrustedCfg.update('dataSource', '', vscode.ConfigurationTarget.Global);
  await new Promise((r) => setTimeout(r, 600));
  assert.deepEqual(
    api.getShownOnboardingNotices(),
    [],
    'Restricted Mode with trust-gated workspace dataSource must emit zero popups'
  );
}

async function runExplicitEnvAutoDetectScenario(
  ext: vscode.Extension<SptIdLensApi>,
  api: SptIdLensApi,
  wsRoot: string
): Promise<void> {
  assert.equal(ext.isActive, true, 'Extension must activate cleanly');

  // Explicit SPT_DATA_DIR env var must win over any other local drive installs with zero popups
  const ready = await waitFor(() => {
    const st = api.getIndexStatus();
    return st.state === 'ready' ? st : null;
  });
  assert.equal(ready.summary.source.kind, 'spt-data');

  const statusItems = new Map(api.getStatusViewItems().map((i) => [i.id, i]));
  assert.equal(
    statusItems.get('source')?.description,
    'spt50 (auto-detected: SPT_DATA_DIR)',
    `Expected parent install label with SPT_DATA_DIR origin hint, got: ${statusItems.get('source')?.description}`
  );
  assert.deepEqual(
    api.getShownOnboardingNotices(),
    [],
    'Valid explicit SPT_DATA_DIR must emit zero onboarding popups'
  );

  const sampleDoc = await vscode.workspace.openTextDocument(join(wsRoot, 'sample.jsonc'));
  await vscode.window.showTextDocument(sampleDoc);
  const hoverText = await waitFor(async () => {
    const text = await getHoverText(sampleDoc.uri, new vscode.Position(1, 16));
    return text.includes('Test Carbines Mk1') ? text : null;
  });
  assert.ok(hoverText.includes('Test Carbines Mk1'));

  // Auto-detected load-error retry: reloadDatabase must retry status.sourcePath when dataSource is unset
  const origSptDataDir = process.env['SPT_DATA_DIR'];
  assert.ok(origSptDataDir, 'SPT_DATA_DIR must be set in explicit-env-autodetect scenario');
  const retryTempRoot = mkdtempSync(join(tmpdir(), 'spt-id-lens-retry-'));
  const origItemsPath = join(origSptDataDir, 'SPT_Data', 'database', 'templates', 'items.json');
  const retryItemsPath = join(retryTempRoot, 'SPT_Data', 'database', 'templates', 'items.json');
  const retryDataRoot = join(retryTempRoot, 'SPT_Data');
  const envCfg = vscode.workspace.getConfiguration('sptIdLens', vscode.Uri.file(wsRoot));
  try {
    cpSync(origSptDataDir, retryTempRoot, { recursive: true });
    writeFileSync(retryItemsPath, '{ CORRUPT_FOR_RETRY_TEST', 'utf8');
    process.env['SPT_DATA_DIR'] = retryTempRoot;

    await envCfg.update('autoDetect', false, vscode.ConfigurationTarget.Workspace);
    await waitFor(() => (api.getIndexStatus().state === 'unconfigured' ? true : null));
    await envCfg.update('autoDetect', true, vscode.ConfigurationTarget.Workspace);

    const errStatus = await waitFor(() => {
      const st = api.getIndexStatus();
      return st.state === 'error' ? st : null;
    });
    assert.equal(
      normalize(errStatus.sourcePath).toLowerCase(),
      normalize(retryDataRoot).toLowerCase(),
      `Expected auto-detected error sourcePath "${retryDataRoot}", got "${errStatus.sourcePath}"`
    );
    assert.ok(
      api.getShownOnboardingNotices().includes('load-error'),
      'Trusted SPT workspace must emit a load-error toast on auto-detected load failure'
    );

    // Repair items.json and verify reloadDatabase retries status.sourcePath directly without prompting
    writeFileSync(retryItemsPath, readFileSync(origItemsPath, 'utf8'), 'utf8');
    await vscode.commands.executeCommand('sptIdLens.reloadDatabase');
    const recovered = await waitFor(() => {
      const st = api.getIndexStatus();
      return st.state === 'ready' &&
        normalize(st.summary.source.rootPath).toLowerCase() ===
          normalize(retryDataRoot).toLowerCase()
        ? st
        : null;
    });
    assert.equal(recovered.summary.source.kind, 'spt-data');
  } finally {
    process.env['SPT_DATA_DIR'] = origSptDataDir;
    try {
      rmSync(retryTempRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension<SptIdLensApi>('terribleturtle.spt-id-lens');
  assert.ok(ext, 'Extension terribleturtle.spt-id-lens must be discovered by VS Code host');
  const api = await ext.activate();
  assert.ok(api, 'Extension activate() must return read-only SptIdLensApi');

  const wsFolder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(wsFolder, 'Test workspace folder must be open');

  const scenario = process.env['SPT_ID_LENS_HOST_SCENARIO'] ?? 'spt-workspace';
  if (scenario === 'non-spt-global') {
    await runNonSptGlobalScenario(ext, api, wsFolder.uri.fsPath);
  } else if (scenario === 'untrusted-workspace') {
    await runUntrustedWorkspaceScenario(ext, api, wsFolder.uri.fsPath);
  } else if (scenario === 'explicit-env-autodetect') {
    await runExplicitEnvAutoDetectScenario(ext, api, wsFolder.uri.fsPath);
  } else if (scenario === 'vsix-blackbox') {
    await runVsixBlackboxScenario(ext, api, wsFolder.uri.fsPath);
  } else {
    await runSptWorkspaceMatrix(ext, api, wsFolder.uri.fsPath);
  }

  const sentinelFile = process.env['SPT_ID_LENS_SENTINEL_FILE'];
  if (sentinelFile) {
    writeFileSync(
      sentinelFile,
      JSON.stringify({
        scenario,
        extensionPath: ext.extensionPath,
        ok: true,
      }),
      'utf8'
    );
  }
}
