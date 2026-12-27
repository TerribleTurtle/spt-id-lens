import { join } from 'node:path';
import * as vscode from 'vscode';
import { createDefaultLookup, SptHoverProvider } from './vscode/hoverProvider.js';
import { IndexClient } from './vscode/indexClient.js';
import {
  initializeDataSource,
  loadAndReport,
  readSettings,
  runReloadDatabase,
  runSelectDataSource,
  runSelectLocale,
} from './vscode/onboarding.js';

let activeClient: IndexClient | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('SPT ID Lens');
  const cacheDir = join(context.globalStorageUri.fsPath, 'index-cache');
  const client = new IndexClient(context.extensionPath, cacheDir);
  activeClient = client;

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

  const hoverProvider = new SptHoverProvider(createDefaultLookup(client));

  context.subscriptions.push(
    output,
    client,
    statusBarItem,
    client.onDidChangeStatus(() => updateStatusBar()),
    vscode.languages.registerHoverProvider([{ scheme: 'file' }, { scheme: 'untitled' }], hoverProvider),
    vscode.commands.registerCommand('sptIdLens.selectDataSource', () =>
      runSelectDataSource(client, output)
    ),
    vscode.commands.registerCommand('sptIdLens.selectLocale', () =>
      runSelectLocale(client, output)
    ),
    vscode.commands.registerCommand('sptIdLens.reloadDatabase', () =>
      runReloadDatabase(client, output)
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
