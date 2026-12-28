import * as vscode from 'vscode';
import {
  formatInstallLabel,
  formatLocaleDisplayName,
  resolveInstalledModsDir,
} from '../core/paths.js';
import { isSptIdsFilename } from '../core/sptidsLoader.js';
import { ENTITY_KIND_LABELS } from '../core/types.js';
import type { SptDiagnosticsProvider } from './diagnosticsProvider.js';
import type { IndexClient } from './indexClient.js';
import { formatSourceOriginHint, readSettings } from './onboarding.js';
import type { WorkspaceContext } from './workspaceContext.js';

export const INTERNAL_CMD_OPEN_CUSTOM_IDS = 'sptIdLens._openCustomIds';

function collectLoadedSptIdsFiles(workspaceContext: WorkspaceContext): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const add = (filePath: string): void => {
    const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(filePath);
    }
  };
  for (const f of workspaceContext.getLoadedSptIdsFiles()) {
    add(f);
  }
  for (const f of workspaceContext.getLoadedExternalModFiles()) {
    if (isSptIdsFilename(f)) {
      add(f);
    }
  }
  return result;
}

async function openCustomIdFileSafely(filePath: string): Promise<vscode.Uri | undefined> {
  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    await vscode.window.showTextDocument(doc, { preview: false });
    return doc.uri;
  } catch {
    void vscode.window
      .showWarningMessage(
        `SPT ID Lens: Could not open "${vscode.workspace.asRelativePath(filePath, true)}" (it may have been moved or deleted).`,
        'Reload Database'
      )
      .then((choice) => {
        if (choice === 'Reload Database') {
          void vscode.commands.executeCommand('sptIdLens.reloadDatabase');
        }
      });
    return undefined;
  }
}

export async function runOpenCustomIds(
  workspaceContext: WorkspaceContext
): Promise<vscode.Uri | undefined> {
  const files = collectLoadedSptIdsFiles(workspaceContext);
  if (files.length === 0) {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      'sptIdLens.extraIdFiles'
    );
    return undefined;
  }
  if (files.length === 1) {
    return openCustomIdFileSafely(files[0]!);
  }

  interface CustomIdFilePick extends vscode.QuickPickItem {
    filePath?: string;
    openSettings?: boolean;
  }

  const items: CustomIdFilePick[] = files.map((filePath) => ({
    label: `$(json) ${vscode.workspace.asRelativePath(filePath, true)}`,
    detail: filePath,
    filePath,
  }));
  items.push(
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    {
      label: '$(gear) Configure sptIdLens.extraIdFiles...',
      description: 'Open Settings',
      openSettings: true,
    }
  );

  const picked = await vscode.window.showQuickPick(items, {
    title: 'SPT ID Lens: Open Loaded .sptids* File',
    placeHolder: 'Pick a loaded .sptids* file to open',
  });
  if (!picked) {
    return undefined;
  }
  if (picked.openSettings) {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      'sptIdLens.extraIdFiles'
    );
    return undefined;
  }
  if (picked.filePath) {
    return openCustomIdFileSafely(picked.filePath);
  }
  return undefined;
}

interface StatusNode {
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  iconId?: string;
  command?: vscode.Command;
  children?: StatusNode[];
}

export class SptStatusViewProvider
  implements vscode.TreeDataProvider<StatusNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<StatusNode | undefined>();
  public readonly onDidChangeTreeData: vscode.Event<StatusNode | undefined> =
    this.emitter.event;

  private readonly disposables: vscode.Disposable[] = [];

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext,
    private readonly diagnosticsProvider: SptDiagnosticsProvider
  ) {
    this.disposables.push(
      this.emitter,
      this.client.onDidChangeStatus(() => this.refresh()),
      this.workspaceContext.onDidChange(() => this.refresh()),
      this.diagnosticsProvider.onDidChangeScanSummary(() => this.refresh()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.refresh()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('sptIdLens') ||
          e.affectsConfiguration('spt-id-highlighter.language') ||
          e.affectsConfiguration('sptushonka-id-highlighter.language')
        ) {
          this.refresh();
        }
      })
    );
  }

  public refresh(): void {
    this.emitter.fire(undefined);
  }

  public getTreeItem(element: StatusNode): vscode.TreeItem {
    const collapsible =
      element.children && element.children.length > 0
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(element.label, collapsible);
    item.id = element.id;
    item.description = element.description;
    item.tooltip = element.tooltip;
    item.command = element.command;
    if (element.iconId) {
      item.iconPath = new vscode.ThemeIcon(element.iconId);
    }
    return item;
  }

  public getChildren(element?: StatusNode): StatusNode[] {
    if (element) {
      return element.children ?? [];
    }

    const status = this.client.getStatus();
    // Returning [] when unconfigured lets VS Code render the native viewsWelcome onboarding panel
    if (status.state === 'unconfigured') {
      return [];
    }

    if (status.state === 'loading') {
      return [
        {
          id: 'loading',
          label: 'Indexing SPT Database...',
          description: formatInstallLabel(status.sourcePath),
          tooltip: status.sourcePath,
          iconId: 'sync~spin',
        },
      ];
    }

    if (status.state === 'error') {
      return [
        {
          id: 'error',
          label: 'Load Error',
          description: status.message,
          tooltip: `${status.sourcePath}\n${status.message}`,
          iconId: 'error',
          command: {
            command: 'sptIdLens.selectDataSource',
            title: 'Select Data Source',
          },
        },
        {
          id: 'action-retry',
          label: 'Select Another Data Source',
          iconId: 'folder-opened',
          command: {
            command: 'sptIdLens.selectDataSource',
            title: 'Select Data Source',
          },
        },
        {
          id: 'action-reload-error',
          label: 'Retry Loading Current Source',
          iconId: 'refresh',
          command: {
            command: 'sptIdLens.reloadDatabase',
            title: 'Reload Database',
          },
        },
      ];
    }

    const s = status.index.summary;
    const settings = readSettings();
    const signal = this.workspaceContext.getSignal();
    const customCount = this.workspaceContext.getCustomEntities().size;
    const externalCount = this.workspaceContext.getExternalCustomEntityCount();
    const wsSptIdsCount = this.workspaceContext.getWorkspaceSptIdsEntityCount();
    const isTrusted = vscode.workspace.isTrusted;
    const ignoredCount = this.workspaceContext.getIgnoredIds().size;
    const watchedCount = this.workspaceContext.getWatchedIds().size;

    const ENTITY_KIND_LOOKUP: Readonly<Record<string, string>> = ENTITY_KIND_LABELS;

    const KIND_TO_SEARCH_FILTER: Readonly<Record<string, string>> = {
      item: '@item ',
      node: '@node ',
      quest: '@quest ',
      storyChapter: '@quest ',
      trader: '@trader ',
      location: '@location ',
      hideoutArea: '@hideout ',
      hideoutRecipe: '@hideout ',
      hideoutCustomisation: '@hideout ',
      itemPreset: '@preset ',
      achievement: '@achievement ',
      suit: '@suit ',
      customization: '@customization ',
      customizationNode: '@customization ',
      handbookCategory: '@handbook ',
      itemSlot: '@slot ',
    };

    const breakdownChildren: StatusNode[] = Object.entries(s.countsByKind)
      .sort((a, b) => b[1] - a[1])
      .map(([kind, count]) => {
        const label = ENTITY_KIND_LOOKUP[kind] ?? kind;
        const filterQuery = KIND_TO_SEARCH_FILTER[kind];
        return {
          id: `kind-${kind}`,
          label,
          description: count.toLocaleString('en-US'),
          tooltip: filterQuery
            ? `Click to search ${label} (${filterQuery.trim()})`
            : `${label}: ${count.toLocaleString('en-US')}`,
          iconId: 'symbol-key',
          command: filterQuery
            ? {
                command: 'sptIdLens.quickSearch',
                title: `Search ${label}`,
                arguments: [{ query: filterQuery }],
              }
            : undefined,
        };
      });

    const isSnapshot = s.source.kind === 'snapshot';
    const installedModsDir = !isSnapshot ? resolveInstalledModsDir(s.source.rootPath) : null;
    const isIndexingMods = this.workspaceContext.isIndexingExternalMods();
    const installLabel = formatInstallLabel(s.source.rootPath);
    const originHint = formatSourceOriginHint(this.client.getSourceOrigin());
    const lastScan = this.diagnosticsProvider.getLastScanSummary();
    const friendlyLocale = formatLocaleDisplayName(s.locale);
    const allWarnings = [...s.warnings, ...this.workspaceContext.getWarnings()];

    const loadedSptIds = collectLoadedSptIdsFiles(this.workspaceContext);
    const loadedCustomFiles = [
      ...this.workspaceContext.getLoadedSptIdsFiles(),
      ...this.workspaceContext.getLoadedExternalModFiles(),
    ];
    const MAX_TOOLTIP_FILES = 12;
    const customFilesPreview =
      loadedCustomFiles.length === 0
        ? 'No .sptids* or external mod files loaded'
        : loadedCustomFiles.length <= MAX_TOOLTIP_FILES
          ? loadedCustomFiles.join('\n')
          : `${loadedCustomFiles.slice(0, MAX_TOOLTIP_FILES).join('\n')}\n… and ${(loadedCustomFiles.length - MAX_TOOLTIP_FILES).toLocaleString('en-US')} more files`;
    const customClickHint =
      loadedSptIds.length === 1
        ? `Click to open ${vscode.workspace.asRelativePath(loadedSptIds[0]!, false)}`
        : loadedSptIds.length > 1
          ? 'Click to pick a loaded .sptids* file to open'
          : 'Click to configure sptIdLens.extraIdFiles';

    const nodes: StatusNode[] = [
      {
        id: 'source',
        label: 'Data Source',
        description: isSnapshot
          ? 'Snapshot (English display names)'
          : `${installLabel} (${originHint})`,
        tooltip: `${installLabel} (${originHint})\n${s.source.rootPath}\nLoaded in ${s.elapsedMs} ms (${s.fromCache ? 'disk cache' : 'cold parse'})`,
        iconId: isSnapshot ? 'file-zip' : 'database',
        command: {
          command: 'sptIdLens.selectDataSource',
          title: 'Select Data Source',
        },
      },
      {
        id: 'locale',
        label: 'Locale',
        description: isSnapshot
          ? 'en (snapshot)'
          : friendlyLocale
            ? `${friendlyLocale} (${s.locale} · ${s.availableLocales.length} available)`
            : `${s.locale} (${s.availableLocales.length} available)`,
        tooltip: isSnapshot
          ? 'Snapshots store English display names only. Click to switch to SPT_Data.'
          : 'Click to change active locale',
        iconId: 'globe',
        command: {
          command: 'sptIdLens.selectLocale',
          title: 'Select Locale',
        },
      },
      {
        id: 'catalog',
        label: 'Indexed IDs',
        description: `${s.entityCount.toLocaleString('en-US')} (${s.elapsedMs} ms${s.fromCache ? ', cached' : ''})`,
        iconId: 'list-tree',
        children: breakdownChildren,
      },
      {
        id: 'custom-ids',
        label: 'Custom IDs (.sptids)',
        description:
          externalCount > 0
            ? `${customCount.toLocaleString('en-US')} (${wsSptIdsCount} workspace, ${externalCount} external)`
            : `${customCount.toLocaleString('en-US')}`,
        tooltip: `${customFilesPreview}\n${customClickHint}`,
        iconId: 'tag',
        command: {
          command: INTERNAL_CMD_OPEN_CUSTOM_IDS,
          title: 'Open Custom IDs',
        },
      },
      {
        id: 'installed-mods',
        label: 'Installed Mods',
        description: !isTrusted
          ? 'Disabled (Restricted Mode)'
          : isSnapshot
            ? 'Unavailable (snapshot)'
            : isIndexingMods
              ? 'Indexing...'
              : settings.indexInstalledMods
                ? installedModsDir
                  ? externalCount > 0
                    ? `Enabled (${externalCount.toLocaleString('en-US')} external IDs)`
                    : 'Enabled'
                  : 'Enabled (no user/mods found)'
                : 'Disabled',
        tooltip: !isTrusted
          ? 'Requires Workspace Trust. Click to manage Workspace Trust.'
          : isSnapshot
            ? 'Installed mod indexing requires a live SPT_Data folder (not a .json.gz snapshot). Click to switch.'
            : settings.indexInstalledMods
              ? installedModsDir
                ? `Indexing ${installedModsDir}\nClick to disable`
                : 'Enabled, but no user/mods/ folder was found next to your SPT_Data folder. Click to disable.'
              : installedModsDir
                ? `Click to index installed mods in ${installedModsDir} (WTT db/*, JSON templates, .sptids*)`
                : 'Click to toggle indexing of installed user/mods/ folders (WTT db/*, JSON templates, .sptids*)',
        iconId: isTrusted && !isSnapshot && isIndexingMods ? 'sync~spin' : 'package',
        command: !isTrusted
          ? {
              command: 'workbench.trust.manage',
              title: 'Manage Workspace Trust',
            }
          : isSnapshot
            ? {
                command: 'sptIdLens.selectDataSource',
                title: 'Select Data Source',
              }
            : {
                command: 'sptIdLens.toggleIndexInstalledMods',
                title: 'Toggle Installed Mods Indexing',
              },
      },
      ...(allWarnings.length > 0
        ? [
            {
              id: 'warnings',
              label: 'Warnings',
              description: `${allWarnings.length.toLocaleString('en-US')} issue${allWarnings.length === 1 ? '' : 's'}`,
              tooltip: allWarnings.slice(0, 8).join('\n'),
              iconId: 'warning',
              children: allWarnings.slice(0, 20).map((msg, idx) => ({
                id: `warning-${idx}`,
                label: msg,
                tooltip: msg,
                iconId: 'warning',
              })),
            },
          ]
        : []),
      ...(!isTrusted
        ? [
            {
              id: 'workspace-trust',
              label: 'Workspace Trust',
              description: 'Restricted Mode (external IDs & user/mods disabled)',
              tooltip:
                'Click to manage Workspace Trust and enable sptIdLens.extraIdFiles, sptIdLens.indexInstalledMods, workspace dataSource, and .env auto-discovery.',
              iconId: 'lock',
              command: {
                command: 'workbench.trust.manage',
                title: 'Manage Workspace Trust',
              },
            },
          ]
        : []),
      {
        id: 'diagnostics',
        label: 'Diagnostics',
        description: !settings.diagnosticsEnabled
          ? 'Disabled'
          : signal.isSptWorkspace
            ? `Active (${ignoredCount} ignored, ${watchedCount} watched)`
            : 'Quiet (non-SPT workspace)',
        tooltip: `${
          signal.isSptWorkspace
            ? `SPT workspace signals: ${signal.reasons.join(', ')}`
            : 'No SPT workspace signal detected; diagnostics stay quiet.'
        }\nClick to open diagnostics settings`,
        iconId: signal.isSptWorkspace && settings.diagnosticsEnabled ? 'shield' : 'eye-closed',
        command: {
          command: 'workbench.action.openSettings',
          title: 'Configure Diagnostics',
          arguments: ['sptIdLens.diagnostics.enabled'],
        },
      },
      {
        id: 'inline-labels',
        label: 'Inline Labels',
        description: settings.inlineLabelsEnabled ? 'Enabled' : 'Disabled',
        tooltip: 'Click to toggle inline labels',
        iconId: 'symbol-text',
        command: {
          command: 'sptIdLens.toggleInlineLabels',
          title: 'Toggle Inline Labels',
        },
      },
      {
        id: 'action-scan-workspace',
        label: 'Scan Workspace',
        description: lastScan
          ? lastScan.totalDiagnostics === 0
            ? `Clean (${lastScan.filesScanned} files)`
            : `${lastScan.totalDiagnostics} unknown (${lastScan.filesScanned} files)`
          : undefined,
        tooltip: lastScan
          ? `Last scan: ${lastScan.filesScanned} files, ${lastScan.totalDiagnostics} unknown ID(s) in ${lastScan.elapsedMs} ms. Click to scan again.`
          : 'Scan all mod files in the workspace for unrecognized 24-hex SPT IDs',
        iconId: 'checklist',
        command: {
          command: 'sptIdLens.scanWorkspace',
          title: 'Scan Workspace for Unknown IDs',
        },
      },
      {
        id: 'tools',
        label: 'Tools',
        description: '3 actions',
        tooltip: 'Generate MongoId, Export .sptids.jsonc from Mod, Copy MCP Server Config',
        iconId: 'tools',
        children: [
          {
            id: 'action-mongoid',
            label: 'Generate MongoId',
            iconId: 'sparkle',
            command: {
              command: 'sptIdLens.generateMongoId',
              title: 'Generate MongoId',
            },
          },
          {
            id: 'action-export-sptids',
            label: 'Export .sptids.jsonc from Mod',
            tooltip:
              'Scan a mod folder (including WTT db/* mods) and export/merge its custom IDs into .sptids.jsonc',
            iconId: 'export',
            command: {
              command: 'sptIdLens.exportSptIdsFromMod',
              title: 'Export .sptids.jsonc from Mod',
            },
          },
          {
            id: 'action-copy-mcp-config',
            label: 'Copy MCP Server Config',
            tooltip:
              'Copy ready-to-paste offline stdio MCP server JSON config for AI coding assistants',
            iconId: 'plug',
            command: {
              command: 'sptIdLens.copyMcpConfig',
              title: 'Copy MCP Server Config',
            },
          },
        ],
      },
    ];
    return nodes;
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
