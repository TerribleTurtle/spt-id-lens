import { join } from 'node:path';
import * as vscode from 'vscode';
import { generateMongoId } from './core/mongoId.js';
import { registerQuickFixCommands, SptCodeActionProvider } from './vscode/codeActionProvider.js';
import { SptCompletionProvider } from './vscode/completionProvider.js';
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
import { runQuickSearch } from './vscode/quickSearch.js';
import { SptStatusBar } from './vscode/statusBar.js';
import { SptStatusViewProvider } from './vscode/statusView.js';
import { WorkspaceContext } from './vscode/workspaceContext.js';

let activeClient: IndexClient | undefined;

async function runGenerateMongoId(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    await editor.edit((editBuilder) => {
      for (const sel of editor.selections) {
        const id = generateMongoId();
        if (sel.isEmpty) {
          editBuilder.insert(sel.active, id);
        } else {
          editBuilder.replace(sel, id);
        }
      }
    });
    return;
  }

  const id = generateMongoId();
  await vscode.env.clipboard.writeText(id);
  void vscode.window.showInformationMessage(
    `SPT ID Lens: Copied new MongoId ${id} to clipboard.`
  );
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('SPT ID Lens');
  const cacheDir = join(context.globalStorageUri.fsPath, 'index-cache');
  const client = new IndexClient(context.extensionPath, cacheDir);
  activeClient = client;

  const workspaceContext = new WorkspaceContext(client, output);
  const diagnosticsProvider = new SptDiagnosticsProvider(client, workspaceContext);
  const inlineLabels = new InlineLabelsController(client, workspaceContext);
  const statusBar = new SptStatusBar(client, workspaceContext);
  const statusView = new SptStatusViewProvider(client, workspaceContext);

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
  const completionProvider = new SptCompletionProvider(client, workspaceContext);
  const docSelector: vscode.DocumentSelector = [{ scheme: 'file' }, { scheme: 'untitled' }];

  context.subscriptions.push(
    output,
    client,
    workspaceContext,
    diagnosticsProvider,
    inlineLabels,
    statusBar,
    statusView,
    vscode.window.registerTreeDataProvider('sptIdLens.status', statusView),
    vscode.languages.registerHoverProvider(docSelector, hoverProvider),
    vscode.languages.registerCodeActionsProvider(docSelector, codeActionProvider, {
      providedCodeActionKinds: SptCodeActionProvider.providedCodeActionKinds,
    }),
    vscode.languages.registerCompletionItemProvider(
      docSelector,
      completionProvider,
      '"',
      "'"
    ),
    ...registerQuickFixCommands(workspaceContext),
    vscode.commands.registerCommand('sptIdLens.selectDataSource', () =>
      runSelectDataSource(client, output)
    ),
    vscode.commands.registerCommand('sptIdLens.selectLocale', () =>
      runSelectLocale(client, output)
    ),
    vscode.commands.registerCommand('sptIdLens.reloadDatabase', () =>
      runReloadDatabase(client, output, workspaceContext)
    ),
    vscode.commands.registerCommand('sptIdLens.toggleInlineLabels', () =>
      runToggleInlineLabels()
    ),
    vscode.commands.registerCommand('sptIdLens.quickSearch', () =>
      runQuickSearch(client, workspaceContext)
    ),
    vscode.commands.registerCommand('sptIdLens.generateMongoId', () =>
      runGenerateMongoId()
    ),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('sptIdLens.dataSource') ||
        e.affectsConfiguration('sptIdLens.locale')
      ) {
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
