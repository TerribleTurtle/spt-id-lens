import { join } from 'node:path';
import * as vscode from 'vscode';
import { annotateTextWithNames } from './core/annotateSelection.js';
import type { BrowserMode, BrowserNode } from './core/hierarchyBrowser.js';
import type { InlineLabelDecoration } from './core/inlineLabelsCore.js';
import { generateMongoId } from './core/mongoId.js';
import { RAW_ENTITY_SCHEME } from './core/rawEntityExtractor.js';
import type { CompactEntity, EntityKind, IndexSummary } from './core/types.js';
import {
  CMD_OPEN_RAW_JSON,
  CMD_PEEK_DESCENDANTS,
  INTERNAL_CMD_COPY_ID,
  INTERNAL_CMD_OPEN_CUSTOM_IDS,
} from './vscode/commands.js';
import {
  INTERNAL_CMD_BROWSER_SHOW_MORE,
  runBrowserBulkInsert,
  runBrowserCopyId,
  runBrowserFilter,
  runBrowserInsertId,
  runBrowserSwitchMode,
  SptBrowserViewProvider,
  type BrowserTreeSnapshot,
} from './vscode/browserView.js';
import { registerQuickFixCommands, SptCodeActionProvider } from './vscode/codeActionProvider.js';
import { SptCompletionProvider } from './vscode/completionProvider.js';
import {
  loadAndReport,
  runReloadDatabase,
  runSelectDataSource,
  runSelectLocale,
  runToggleIndexInstalledMods,
  type SelectDataSourceArgs,
  type SelectLocaleArgs,
} from './vscode/dataSourceCommands.js';
import { SptDefinitionProvider } from './vscode/definitionProvider.js';
import {
  SptDiagnosticsProvider,
  type WorkspaceScanSummary,
} from './vscode/diagnosticsProvider.js';
import { insertOrCopyText } from './vscode/editorInsert.js';
import {
  runExportSptIdsFromMod,
  type ExportSptIdsFromModArgs,
} from './vscode/exportSptIds.js';
import { SptHoverProvider, type EntityLookup } from './vscode/hoverProvider.js';
import { IndexClient } from './vscode/indexClient.js';
import {
  InlineLabelsController,
  runToggleInlineLabels,
} from './vscode/inlineLabels.js';
import { runCopyMcpConfig, type CopyMcpConfigArgs } from './vscode/mcpConfig.js';
import {
  createOnboardingNoticeTracker,
  initializeDataSource,
  type OnboardingNoticeKind,
} from './vscode/onboarding.js';
import { runPeekDescendants, type PeekDescendantsArgs } from './vscode/peekDescendants.js';
import { runQuickSearch, type QuickSearchArgs } from './vscode/quickSearch.js';
import {
  RawEntityContentProvider,
  runCopyId,
  runOpenRawJson,
  type OpenRawJsonArgs,
} from './vscode/rawEntityProvider.js';
import { affectsLegacyHighlighterLocale, readSettings } from './vscode/settings.js';
import {
  INTERNAL_CMD_STATUS_BAR_MENU,
  runStatusBarMenu,
  SptStatusBar,
} from './vscode/statusBar.js';
import { SptStatusViewProvider } from './vscode/statusView.js';
import { resolveDocumentScanExt, runOpenCustomIds } from './vscode/vscodeUtils.js';
import { WorkspaceContext } from './vscode/workspaceContext.js';

export interface StatusViewItemSnapshot {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly children?: readonly StatusViewItemSnapshot[];
}

export interface WorkspaceStateSnapshot {
  readonly isSptWorkspace: boolean;
  readonly isWorkspaceTrusted: boolean;
  readonly reasons: readonly string[];
  readonly customEntityCount: number;
  readonly externalCustomEntityCount: number;
  readonly ignoredIdCount: number;
  readonly watchedIdCount: number;
  readonly watchedParentCount: number;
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
  getBrowserTreeSnapshot(options?: {
    mode?: BrowserMode;
    filter?: string;
    showStructural?: boolean;
    limit?: number;
  }): BrowserTreeSnapshot;
  getLastWorkspaceScan(): WorkspaceScanSummary | null;
  getEffectiveLocale(): string;
  getShownOnboardingNotices(): readonly OnboardingNoticeKind[];
  hasCustomEntity(id: string): boolean;
  hasWorkspaceSelfId(id: string): boolean;
  isStatusBarVisible(): boolean;
  getStatusBarCommand(): string | undefined;
}

async function runGenerateMongoId(): Promise<void> {
  const fallbackId = generateMongoId();
  await insertOrCopyText(
    fallbackId,
    `SPT ID Lens: Copied new MongoId ${fallbackId} to clipboard.`,
    () => generateMongoId()
  );
}

async function runCopySelectionWithNames(
  lookupEntity: (id: string) => CompactEntity | undefined
): Promise<string | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    void vscode.window.showInformationMessage(
      'SPT ID Lens: Open an editor to copy with resolved names.'
    );
    return undefined;
  }

  const nonEmptySelections = editor.selections.filter((sel) => !sel.isEmpty);
  const rawText =
    nonEmptySelections.length > 0
      ? nonEmptySelections.map((sel) => editor.document.getText(sel)).join('\n')
      : editor.document.lineAt(editor.selection.active.line).text;

  const ext = resolveDocumentScanExt(editor.document);
  const annotated = annotateTextWithNames({
    text: rawText,
    ext,
    languageId: editor.document.languageId,
    lookup: lookupEntity,
  });

  await vscode.env.clipboard.writeText(annotated.text);
  if (annotated.annotatedCount > 0) {
    void vscode.window.showInformationMessage(
      `SPT ID Lens: Copied selection with ${annotated.annotatedCount} resolved ID name(s).`
    );
  } else {
    void vscode.window.showInformationMessage(
      'SPT ID Lens: Copied selection (no recognized SPT IDs found).'
    );
  }
  return annotated.text;
}

export function activate(context: vscode.ExtensionContext): SptIdLensApi {
  const output = vscode.window.createOutputChannel('SPT ID Lens');
  const cacheDir = join(context.globalStorageUri.fsPath, 'index-cache');
  const client = new IndexClient(context.extensionPath, cacheDir);

  const workspaceContext = new WorkspaceContext(client, output);
  const noticeTracker = createOnboardingNoticeTracker();
  const diagnosticsProvider = new SptDiagnosticsProvider(client, workspaceContext);
  const inlineLabels = new InlineLabelsController(client, workspaceContext);
  const statusBar = new SptStatusBar(client, workspaceContext);
  const statusView = new SptStatusViewProvider(client, workspaceContext, diagnosticsProvider);
  const statusTreeView = vscode.window.createTreeView('sptIdLens.status', {
    treeDataProvider: statusView,
  });
  const browserView = new SptBrowserViewProvider(client, workspaceContext);
  const browserTreeView = vscode.window.createTreeView('sptIdLens.browser', {
    treeDataProvider: browserView,
    showCollapseAll: true,
  });
  browserView.attachTreeView(browserTreeView);

  let lastInSptContext: boolean | undefined;
  const syncSptUiContext = (): void => {
    const activeEditor = vscode.window.activeTextEditor;
    const isRawTab = activeEditor?.document.uri.scheme === RAW_ENTITY_SCHEME;
    const hasRecognizedIds = inlineLabels.hasRecognizedIds(activeEditor?.document.uri);
    const isSidebarVisible = statusTreeView.visible || browserTreeView.visible;
    const inSptContext =
      workspaceContext.isSptWorkspace() ||
      isRawTab ||
      hasRecognizedIds ||
      isSidebarVisible;
    statusBar.setVisible(inSptContext);
    if (lastInSptContext !== inSptContext) {
      lastInSptContext = inSptContext;
      void vscode.commands.executeCommand(
        'setContext',
        'sptIdLens.inSptContext',
        inSptContext
      );
    }
  };
  syncSptUiContext();

  const lookupEntity = (id: string): CompactEntity | undefined =>
    client.getIndex()?.get(id) ?? workspaceContext.getCustomEntity(id);

  // Precedence: vanilla DB -> .sptids/external custom definitions -> workspace self-IDs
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
        locale: readSettings().locale,
        customLocation: workspaceContext.getCustomEntityLocation(id),
      };
    }
    const selfIdLocations = workspaceContext.getSelfIdLocations(id);
    if (selfIdLocations.length > 0) {
      return {
        entity: {
          id: id.toLowerCase(),
          kind: 'custom',
          name: 'Workspace Self-ID',
        },
        isSnapshot: false,
        locale: readSettings().locale,
        selfIdLocations,
        isSelfId: true,
      };
    }
    return null;
  };

  const hoverProvider = new SptHoverProvider(lookup);
  const definitionProvider = new SptDefinitionProvider(client, workspaceContext);
  const codeActionProvider = new SptCodeActionProvider(client, workspaceContext);
  const completionProvider = new SptCompletionProvider(client, workspaceContext);
  const rawEntityProvider = new RawEntityContentProvider(client);
  const editableDocSelector: vscode.DocumentSelector = [
    { scheme: 'file' },
    { scheme: 'untitled' },
  ];
  const docSelector: vscode.DocumentSelector = [
    ...editableDocSelector,
    { scheme: RAW_ENTITY_SCHEME },
  ];

  context.subscriptions.push(
    output,
    client,
    workspaceContext,
    diagnosticsProvider,
    inlineLabels,
    statusBar,
    statusView,
    statusTreeView,
    browserView,
    browserTreeView,
    rawEntityProvider,
    workspaceContext.onDidChange(syncSptUiContext),
    inlineLabels.onDidChangeRecognizedIds(syncSptUiContext),
    vscode.window.onDidChangeActiveTextEditor(syncSptUiContext),
    statusTreeView.onDidChangeVisibility(syncSptUiContext),
    browserTreeView.onDidChangeVisibility(syncSptUiContext),
    vscode.workspace.registerTextDocumentContentProvider(
      RAW_ENTITY_SCHEME,
      rawEntityProvider
    ),
    vscode.languages.registerHoverProvider(docSelector, hoverProvider),
    vscode.languages.registerDefinitionProvider(docSelector, definitionProvider),
    vscode.languages.registerCodeActionsProvider(docSelector, codeActionProvider, {
      providedCodeActionKinds: SptCodeActionProvider.providedCodeActionKinds,
    }),
    vscode.languages.registerCompletionItemProvider(
      editableDocSelector,
      completionProvider,
      '"',
      "'"
    ),
    ...registerQuickFixCommands(workspaceContext),
    vscode.commands.registerCommand(
      'sptIdLens.selectDataSource',
      (arg?: string | SelectDataSourceArgs) =>
        runSelectDataSource(client, output, undefined, arg, noticeTracker)
    ),
    vscode.commands.registerCommand(
      'sptIdLens.selectLocale',
      (arg?: string | SelectLocaleArgs) => runSelectLocale(client, output, arg, noticeTracker)
    ),
    vscode.commands.registerCommand('sptIdLens.reloadDatabase', () =>
      runReloadDatabase(client, output, workspaceContext, noticeTracker)
    ),
    vscode.commands.registerCommand('sptIdLens.toggleInlineLabels', () =>
      runToggleInlineLabels()
    ),
    vscode.commands.registerCommand('sptIdLens.toggleIndexInstalledMods', () =>
      runToggleIndexInstalledMods(client, output, noticeTracker)
    ),
    vscode.commands.registerCommand(
      'sptIdLens.quickSearch',
      (arg?: QuickSearchArgs | vscode.Uri) =>
        runQuickSearch(client, workspaceContext, arg)
    ),
    vscode.commands.registerCommand('sptIdLens.generateMongoId', () =>
      runGenerateMongoId()
    ),
    vscode.commands.registerCommand('sptIdLens.copySelectionWithNames', () =>
      runCopySelectionWithNames(lookupEntity)
    ),
    vscode.commands.registerCommand('sptIdLens.scanWorkspace', () =>
      diagnosticsProvider.scanWorkspace({ output })
    ),
    vscode.commands.registerCommand(
      CMD_OPEN_RAW_JSON,
      (arg?: string | OpenRawJsonArgs | BrowserNode | vscode.Uri, kindArg?: EntityKind) => {
        if (arg instanceof vscode.Uri) {
          return runOpenRawJson(client, workspaceContext, undefined, kindArg);
        }
        if (arg && typeof arg === 'object' && 'type' in arg) {
          if (arg.type === 'entity') {
            return runOpenRawJson(client, workspaceContext, {
              id: arg.entity.id,
              kind: arg.entity.kind,
            });
          }
          return undefined;
        }
        return runOpenRawJson(client, workspaceContext, arg, kindArg);
      }
    ),
    vscode.commands.registerCommand(
      'sptIdLens.exportSptIdsFromMod',
      (arg?: ExportSptIdsFromModArgs) =>
        runExportSptIdsFromMod(client, workspaceContext, output, arg)
    ),
    vscode.commands.registerCommand('sptIdLens.browseCategories', async (mode?: BrowserMode) => {
      if (mode === 'nodes' || mode === 'handbook' || mode === 'kinds') {
        browserView.setMode(mode);
      }
      await vscode.commands.executeCommand('sptIdLens.browser.focus');
    }),
    vscode.commands.registerCommand(
      CMD_PEEK_DESCENDANTS,
      (arg?: string | PeekDescendantsArgs | BrowserNode | vscode.Uri) =>
        runPeekDescendants(browserView, arg)
    ),
    vscode.commands.registerCommand('sptIdLens.copyMcpConfig', (arg?: CopyMcpConfigArgs) =>
      runCopyMcpConfig(context.extensionPath, client, arg)
    ),
    vscode.commands.registerCommand('sptIdLens.browserSwitchMode', (arg?: BrowserMode) =>
      runBrowserSwitchMode(browserView, arg)
    ),
    vscode.commands.registerCommand('sptIdLens.browserFilter', (arg?: string) =>
      runBrowserFilter(browserView, arg)
    ),
    vscode.commands.registerCommand('sptIdLens.browserClearFilter', () => {
      browserView.setFilter('');
    }),
    vscode.commands.registerCommand('sptIdLens.browserInsertId', (node?: BrowserNode) =>
      runBrowserInsertId(node)
    ),
    vscode.commands.registerCommand('sptIdLens.browserCopyId', (node?: BrowserNode) =>
      runBrowserCopyId(node)
    ),
    vscode.commands.registerCommand('sptIdLens.browserBulkInsert', (node?: BrowserNode) =>
      runBrowserBulkInsert(browserView, node)
    ),
    vscode.commands.registerCommand(INTERNAL_CMD_BROWSER_SHOW_MORE, (node?: BrowserNode) => {
      if (node) {
        browserView.expandMore(node);
      }
    }),
    vscode.commands.registerCommand(INTERNAL_CMD_COPY_ID, (rawId: unknown) =>
      runCopyId(rawId)
    ),
    vscode.commands.registerCommand(INTERNAL_CMD_STATUS_BAR_MENU, () =>
      runStatusBarMenu(client, workspaceContext)
    ),
    vscode.commands.registerCommand(INTERNAL_CMD_OPEN_CUSTOM_IDS, () =>
      runOpenCustomIds(workspaceContext)
    ),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      void initializeDataSource(context, client, output, workspaceContext, noticeTracker);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (
        e.affectsConfiguration('sptIdLens.dataSource') ||
        e.affectsConfiguration('sptIdLens.locale') ||
        e.affectsConfiguration('sptIdLens.autoDetect') ||
        affectsLegacyHighlighterLocale(e)
      ) {
        const settings = readSettings();
        let isExplicitSelection = false;
        if (e.affectsConfiguration('sptIdLens.dataSource')) {
          const pending = noticeTracker.pendingExplicitDataSource;
          noticeTracker.pendingExplicitDataSource = undefined;
          isExplicitSelection =
            pending !== undefined && settings.dataSource.length > 0 && pending === settings.dataSource;
        }
        if (settings.dataSource) {
          client.setSourceOrigin('configured');
          void loadAndReport(client, settings.dataSource, settings.locale, output, {
            notifyOnError:
              isExplicitSelection ||
              (workspaceContext.isSptWorkspace() && vscode.workspace.isTrusted),
            tracker: noticeTracker,
          });
        } else {
          void initializeDataSource(context, client, output, workspaceContext, noticeTracker);
        }
      }
    })
  );

  void initializeDataSource(context, client, output, workspaceContext, noticeTracker);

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
        isWorkspaceTrusted: vscode.workspace.isTrusted,
        reasons: [...sig.reasons],
        customEntityCount: workspaceContext.getCustomEntities().size,
        externalCustomEntityCount: workspaceContext.getExternalCustomEntityCount(),
        ignoredIdCount: workspaceContext.getIgnoredIds().size,
        watchedIdCount: workspaceContext.getWatchedIds().size,
        watchedParentCount: workspaceContext.getWatchedParents().size,
        workspaceSelfIdCount: workspaceContext.getWorkspaceSelfIds().size,
        loadedSptIdsFiles: [...workspaceContext.getLoadedSptIdsFiles()],
        loadedWatchProfileFiles: [...workspaceContext.getLoadedWatchProfileFiles()],
      };
    },
    getInlineLabels: (uri?: vscode.Uri) => [...inlineLabels.getAppliedLabels(uri)],
    getStatusViewItems: () => mapStatusNodes(statusView.getChildren()),
    getBrowserTreeSnapshot: (options?: {
      mode?: BrowserMode;
      filter?: string;
      showStructural?: boolean;
      limit?: number;
    }) => browserView.getSnapshot(options),
    getLastWorkspaceScan: (): WorkspaceScanSummary | null => {
      const summary = diagnosticsProvider.getLastScanSummary();
      return summary ? { ...summary } : null;
    },
    getEffectiveLocale: () => readSettings().locale,
    getShownOnboardingNotices: () => [...noticeTracker.shown],
    hasCustomEntity: (id: string) => workspaceContext.getCustomEntity(id) !== undefined,
    hasWorkspaceSelfId: (id: string) => workspaceContext.getWorkspaceSelfIds().has(id.toLowerCase()),
    isStatusBarVisible: () => statusBar.isVisible(),
    getStatusBarCommand: () => statusBar.getCommand(),
  });
}
