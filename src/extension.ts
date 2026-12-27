import { join } from 'node:path';
import * as vscode from 'vscode';
import type { InlineLabelDecoration } from './core/inlineLabelsCore.js';
import { generateMongoId } from './core/mongoId.js';
import type { IndexSummary } from './core/types.js';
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
  type SelectDataSourceArgs,
  type SelectLocaleArgs,
} from './vscode/onboarding.js';
import { runQuickSearch, type QuickSearchArgs } from './vscode/quickSearch.js';
import { SptStatusBar } from './vscode/statusBar.js';
import { SptStatusViewProvider } from './vscode/statusView.js';
import { WorkspaceContext } from './vscode/workspaceContext.js';

export interface StatusViewItemSnapshot {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly children?: readonly StatusViewItemSnapshot[];
}

export interface WorkspaceStateSnapshot {
  readonly isSptWorkspace: boolean;
  readonly reasons: readonly string[];
  readonly customEntityCount: number;
  readonly ignoredIdCount: number;
  readonly watchedIdCount: number;
  readonly workspaceSelfIdCount: number;
  readonly loadedSptIdsFiles: readonly string[];
  readonly loadedWatchProfileFiles: readonly string[];
}

export type IndexStatusSnapshot =
  | { readonly state: 'unconfigured' }
  | { readonly state: 'loading'; readonly sourcePath: string }
  | { readonly state: 'ready'; readonly summary: IndexSummary }
  | {
      readonly state: 'error';
      readonly sourcePath: string;
      readonly message: string;
      readonly code?: string;
    };

export interface SptIdLensApi {
  getIndexStatus(): IndexStatusSnapshot;
  getWorkspaceState(): WorkspaceStateSnapshot;
  getInlineLabels(uri?: vscode.Uri): readonly InlineLabelDecoration[];
  getStatusViewItems(): readonly StatusViewItemSnapshot[];
  hasCustomEntity(id: string): boolean;
  hasWorkspaceSelfId(id: string): boolean;
}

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

export function activate(context: vscode.ExtensionContext): SptIdLensApi {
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
    vscode.commands.registerCommand(
      'sptIdLens.selectDataSource',
      (arg?: string | SelectDataSourceArgs) => runSelectDataSource(client, output, undefined, arg)
    ),
    vscode.commands.registerCommand(
      'sptIdLens.selectLocale',
      (arg?: string | SelectLocaleArgs) => runSelectLocale(client, output, arg)
    ),
    vscode.commands.registerCommand('sptIdLens.reloadDatabase', () =>
      runReloadDatabase(client, output, workspaceContext)
    ),
    vscode.commands.registerCommand('sptIdLens.toggleInlineLabels', () =>
      runToggleInlineLabels()
    ),
    vscode.commands.registerCommand('sptIdLens.quickSearch', (arg?: QuickSearchArgs) =>
      runQuickSearch(client, workspaceContext, arg)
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

  const mapStatusNodes = (
    nodes: ReturnType<SptStatusViewProvider['getChildren']>
  ): StatusViewItemSnapshot[] =>
    nodes.map((node) => ({
      id: node.id,
      label: node.label,
      description: node.description,
      children: node.children ? mapStatusNodes(node.children) : undefined,
    }));

  return Object.freeze({
    getIndexStatus: (): IndexStatusSnapshot => {
      const status = client.getStatus();
      if (status.state === 'unconfigured') {
        return { state: 'unconfigured' };
      }
      if (status.state === 'loading') {
        return { state: 'loading', sourcePath: status.sourcePath };
      }
      if (status.state === 'error') {
        return {
          state: 'error',
          sourcePath: status.sourcePath,
          message: status.message,
          code: status.code,
        };
      }
      const s = status.index.summary;
      return {
        state: 'ready',
        summary: {
          ...s,
          source: { ...s.source },
          availableLocales: [...s.availableLocales],
          countsByKind: { ...s.countsByKind },
          warnings: [...s.warnings],
        },
      };
    },
    getWorkspaceState: (): WorkspaceStateSnapshot => {
      const sig = workspaceContext.getSignal();
      return {
        isSptWorkspace: sig.isSptWorkspace,
        reasons: [...sig.reasons],
        customEntityCount: workspaceContext.getCustomEntities().size,
        ignoredIdCount: workspaceContext.getIgnoredIds().size,
        watchedIdCount: workspaceContext.getWatchedIds().size,
        workspaceSelfIdCount: workspaceContext.getWorkspaceSelfIds().size,
        loadedSptIdsFiles: [...workspaceContext.getLoadedSptIdsFiles()],
        loadedWatchProfileFiles: [...workspaceContext.getLoadedWatchProfileFiles()],
      };
    },
    getInlineLabels: (uri?: vscode.Uri) => [...inlineLabels.getAppliedLabels(uri)],
    getStatusViewItems: () => mapStatusNodes(statusView.getChildren()),
    hasCustomEntity: (id: string) => workspaceContext.getCustomEntity(id) !== undefined,
    hasWorkspaceSelfId: (id: string) => workspaceContext.getWorkspaceSelfIds().has(id.toLowerCase()),
  });
}

export function deactivate(): void {
  activeClient?.dispose();
  activeClient = undefined;
}
