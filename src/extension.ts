import { join } from 'node:path';
import * as vscode from 'vscode';
import { registerQuickFixCommands, SptCodeActionProvider } from './vscode/codeActionProvider.js';
import { SptDiagnosticsProvider } from './vscode/diagnosticsProvider.js';
import { SptHoverProvider, type EntityLookup } from './vscode/hoverProvider.js';
import { IndexClient } from './vscode/indexClient.js';
import { InlineLabelsController, runToggleInlineLabels } from './vscode/inlineLabels.js';
import {
  initializeDataSource,
  loadAndReport,
  readSettings,
  runReloadDatabase,
  runSelectDataSource,
  runSelectLocale,
} from './vscode/onboarding.js';
import { WorkspaceContext } from './vscode/workspaceContext.js';

let activeClient: IndexClient | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('SPT ID Lens');
  const cacheDir = join(context.globalStorageUri.fsPath, 'index-cache');
  const client = new IndexClient(context.extensionPath, cacheDir);
  activeClient = client;

  const workspaceContext = new WorkspaceContext(output);
  const diagnosticsProvider = new SptDiagnosticsProvider(client, workspaceContext);
  const inlineLabels = new InlineLabelsController(client, workspaceContext);

  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBarItem.command = 'sptIdLens.selectDataSource';
  statusBarItem.text = '$(database) SPT: Select Data Source';
  statusBarItem.tooltip = 'Click to choose an SPT_Data directory or .json.gz snapshot';
  statusBarItem.show();

  const updateStatusBar = (): void => {
    const status = client.getStatus();
    if (status.state === 'unconfigured') {
      statusBarItem.text = '$(database) SPT: Select Data Source';
      statusBarItem.tooltip = 'Click to choose an SPT_Data directory or .json.gz snapshot';
      return;
    }
    if (status.state === 'loading') {
      statusBarItem.text = '$(sync~spin) SPT: Indexing...';
      statusBarItem.tooltip = `Indexing ${status.sourcePath}`;
      return;
    }
    if (status.state === 'error') {
      statusBarItem.text = '$(error) SPT: Load Error';
      statusBarItem.tooltip = status.message;
      return;
    }
    const s = status.index.summary;
    const badge = s.source.kind === 'snapshot' ? 'Snapshot (en)' : s.locale;
    statusBarItem.text = `$(database) SPT: ${s.entityCount.toLocaleString('en-US')} IDs (${badge})`;
    statusBarItem.tooltip = `${s.source.rootPath}\nLoaded in ${s.elapsedMs} ms (${s.fromCache ? 'cache' : 'cold'})`;
  };

  // Precedence: vanilla DB -> .sptids custom definitions
  const lookup: EntityLookup = (id: string) => {
    const index = client.getIndex();
    if (index) {
      const vanilla = index.get(id);
      if (vanilla) {
        return {
          entity: vanilla,
          isSnapshot: index.summary.source.kind === 'snapshot',
          locale: index.summary.locale,
        };
      }
    }
    const custom = workspaceContext.getCustomEntity(id);
    if (custom) {
      return {
        entity: custom,
        isSnapshot: false,
        locale: 'en',
      };
    }
    return null;
  };

  const hoverProvider = new SptHoverProvider(lookup);
  const codeActionProvider = new SptCodeActionProvider();
  const docSelector: vscode.DocumentSelector = [{ scheme: 'file' }, { scheme: 'untitled' }];

  context.subscriptions.push(
    output,
    client,
    workspaceContext,
    diagnosticsProvider,
    inlineLabels,
    statusBarItem,
    client.onDidChangeStatus(() => updateStatusBar()),
    vscode.languages.registerHoverProvider(docSelector, hoverProvider),
    vscode.languages.registerCodeActionsProvider(docSelector, codeActionProvider, {
      providedCodeActionKinds: SptCodeActionProvider.providedCodeActionKinds,
    }),
    ...registerQuickFixCommands(workspaceContext),
    vscode.commands.registerCommand('sptIdLens.selectDataSource', () =>
      runSelectDataSource(client, output)
    ),
    vscode.commands.registerCommand('sptIdLens.selectLocale', () =>
      runSelectLocale(client, output)
    ),
    vscode.commands.registerCommand('sptIdLens.reloadDatabase', () =>
      runReloadDatabase(client, output)
    ),
    vscode.commands.registerCommand('sptIdLens.toggleInlineLabels', () =>
      runToggleInlineLabels()
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sptIdLens.dataSource') || e.affectsConfiguration('sptIdLens.locale')) {
        const settings = readSettings();
        if (settings.dataSource) {
          void loadAndReport(client, settings.dataSource, settings.locale, output);
        } else {
          void initializeDataSource(context, client, output);
        }
      }
    })
  );

  void initializeDataSource(context, client, output);
}

export function deactivate(): void {
  activeClient?.dispose();
  activeClient = undefined;
}
