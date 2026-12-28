import * as vscode from 'vscode';
import { formatInstallLabel } from '../core/paths.js';
import type { IndexClient } from './indexClient.js';
import { formatSourceOriginHint } from './onboarding.js';
import type { WorkspaceContext } from './workspaceContext.js';

export class SptStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'sptIdLens.selectDataSource';
    this.item.show();

    this.disposables.push(
      this.item,
      this.client.onDidChangeStatus(() => this.update()),
      this.workspaceContext.onDidChange(() => this.update())
    );

    this.update();
  }

  public update(): void {
    const status = this.client.getStatus();
    if (status.state === 'unconfigured') {
      this.item.text = '$(database) SPT: Select Data Source';
      this.item.tooltip = 'Click to choose an SPT_Data directory or .json.gz snapshot';
      return;
    }
    if (status.state === 'loading') {
      this.item.text = '$(sync~spin) SPT: Indexing...';
      this.item.tooltip = `Indexing ${status.sourcePath}`;
      return;
    }
    if (status.state === 'error') {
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
      'Click to switch SPT data source'
    );
    this.item.tooltip = lines.join('\n');
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
