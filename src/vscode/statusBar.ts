import * as vscode from 'vscode';
import { formatInstallLabel, formatLocaleDisplayName } from '../core/paths.js';
import type { IndexClient } from './indexClient.js';
import { formatSourceOriginHint, readSettings } from './settings.js';
import type { WorkspaceContext } from './workspaceContext.js';

export const INTERNAL_CMD_STATUS_BAR_MENU = 'sptIdLens._statusBarMenu';

export class SptStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private visible = false;
  private currentCommand: string | undefined = 'sptIdLens.selectDataSource';

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = this.currentCommand;

    this.disposables.push(
      this.item,
      this.client.onDidChangeStatus(() => this.update()),
      this.workspaceContext.onDidChange(() => this.update())
    );

    this.update();
  }

  public setVisible(visible: boolean): void {
    if (this.visible === visible) {
      return;
    }
    this.visible = visible;
    if (visible) {
      this.update();
      this.item.show();
    } else {
      this.item.hide();
    }
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public getCommand(): string | undefined {
    return this.currentCommand;
  }

  public update(): void {
    const status = this.client.getStatus();
    if (status.state === 'unconfigured') {
      const discoveredCount = this.client.getDiscoveredInstallCount();
      this.currentCommand = 'sptIdLens.selectDataSource';
      this.item.command = this.currentCommand;
      this.item.text =
        discoveredCount >= 2
          ? `$(database) SPT: Pick Install (${discoveredCount} found)`
          : '$(database) SPT: Select Data Source';
      this.item.tooltip =
        discoveredCount >= 2
          ? `Found ${discoveredCount} local SPT installs — click to choose which one to use`
          : 'Click to choose your SPT install folder or a .json.gz snapshot';
      return;
    }
    if (status.state === 'loading') {
      this.currentCommand = 'sptIdLens.selectDataSource';
      this.item.command = this.currentCommand;
      this.item.text = '$(sync~spin) SPT: Indexing...';
      this.item.tooltip = `Indexing ${status.sourcePath}`;
      return;
    }
    if (status.state === 'error') {
      this.currentCommand = 'sptIdLens.selectDataSource';
      this.item.command = this.currentCommand;
      this.item.text = '$(error) SPT: Load Error';
      this.item.tooltip = status.message;
      return;
    }

    const s = status.index.summary;
    const customCount = this.workspaceContext.getCustomEntities().size;
    const installLabel = formatInstallLabel(s.source.rootPath);
    const originHint = formatSourceOriginHint(this.client.getSourceOrigin());
    const badge =
      s.source.kind === 'snapshot' ? 'Snapshot (en)' : s.locale;
    this.currentCommand = INTERNAL_CMD_STATUS_BAR_MENU;
    this.item.command = this.currentCommand;
    this.item.text = `$(database) SPT: ${s.entityCount.toLocaleString('en-US')} IDs (${badge})`;

    const lines = [
      `Install: ${installLabel} (${originHint})`,
      `Source: ${s.source.rootPath}`,
      `Mode: ${s.source.kind === 'snapshot' ? 'Snapshot (English display names)' : `Live SPT_Data (${s.locale})`}`,
      `Loaded in ${s.elapsedMs} ms (${s.fromCache ? 'cache' : 'cold'})`,
    ];
    if (customCount > 0) {
      lines.push(`Custom .sptids entries: ${customCount}`);
    }
    lines.push(
      `Diagnostics: ${this.workspaceContext.isSptWorkspace() ? 'Active (SPT workspace)' : 'Quiet (non-SPT workspace)'}`,
      'Click for SPT ID Lens actions'
    );
    this.item.tooltip = lines.join('\n');
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

interface StatusBarActionItem extends vscode.QuickPickItem {
  commandId: string;
}

export async function runStatusBarMenu(
  client: IndexClient,
  workspaceContext: WorkspaceContext
): Promise<void> {
  const status = client.getStatus();
  if (status.state !== 'ready') {
    await vscode.commands.executeCommand('sptIdLens.selectDataSource');
    return;
  }

  const s = status.index.summary;
  const settings = readSettings();
  const isSnapshot = s.source.kind === 'snapshot';
  const isTrusted = vscode.workspace.isTrusted;
  const installLabel = formatInstallLabel(s.source.rootPath);
  const friendlyLocale = formatLocaleDisplayName(s.locale);
  const localeDesc = isSnapshot
    ? 'en (snapshot)'
    : friendlyLocale
      ? `${friendlyLocale} (${s.locale})`
      : s.locale;

  const items: StatusBarActionItem[] = [
    {
      label: '$(search) Search & Insert ID',
      description: 'Quick Search across items, quests, traders, and custom IDs',
      commandId: 'sptIdLens.quickSearch',
    },
    {
      label: '$(list-tree) Browse Categories',
      description: 'Open Handbook Categories, Template Nodes, and Entity Kinds',
      commandId: 'sptIdLens.browseCategories',
    },
    {
      label: '$(database) Select Data Source',
      description: isSnapshot ? 'Snapshot (en)' : installLabel,
      commandId: 'sptIdLens.selectDataSource',
    },
    {
      label: '$(globe) Select Locale',
      description: localeDesc,
      commandId: 'sptIdLens.selectLocale',
    },
    {
      label: '$(symbol-text) Toggle Inline Labels',
      description: settings.inlineLabelsEnabled ? 'Enabled' : 'Disabled',
      commandId: 'sptIdLens.toggleInlineLabels',
    },
    {
      label: '$(package) Toggle Installed Mods Indexing',
      description: !isTrusted
        ? 'Restricted Mode'
        : isSnapshot
          ? 'Unavailable (snapshot)'
          : settings.indexInstalledMods
            ? 'Enabled'
            : 'Disabled',
      commandId: 'sptIdLens.toggleIndexInstalledMods',
    },
  ];

  if (workspaceContext.isSptWorkspace()) {
    items.push({
      label: '$(checklist) Scan Workspace for Unknown IDs',
      description: 'Scan all mod files in workspace',
      commandId: 'sptIdLens.scanWorkspace',
    });
  }

  items.push({
    label: '$(refresh) Reload Database',
    description: 'Rebuild index from disk',
    commandId: 'sptIdLens.reloadDatabase',
  });

  const picked = await vscode.window.showQuickPick(items, {
    title: 'SPT ID Lens',
    placeHolder: `${installLabel} · ${s.entityCount.toLocaleString('en-US')} IDs (${isSnapshot ? 'Snapshot' : s.locale})`,
  });
  if (!picked) {
    return;
  }
  await vscode.commands.executeCommand(picked.commandId);
}
