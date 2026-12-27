import * as vscode from 'vscode';
import { collectWorkspaceSelfIds } from '../core/diagnosticsEngine.js';
import { loadWorkspaceSptIds } from '../core/sptidsLoader.js';
import type { CompactEntity } from '../core/types.js';
import { loadWorkspaceWatchProfiles } from '../core/watchProfile.js';
import { detectSptWorkspaceSignal, type WorkspaceSignalResult } from '../core/workspaceSignal.js';
import { getWorkspaceFolderPaths, readSettings } from './onboarding.js';

export class WorkspaceContext implements vscode.Disposable {
  private signal: WorkspaceSignalResult = { isSptWorkspace: false, reasons: [] };
  private customEntities = new Map<string, CompactEntity>();
  private watchedIds = new Set<string>();
  private ignoredIds = new Set<string>();
  private workspaceSelfIds = new Set<string>();
  private sptidsFiles: string[] = [];
  private watchProfileFiles: string[] = [];

  private readonly disposables: vscode.Disposable[] = [];
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange: vscode.Event<void> = this.changeEmitter.event;

  public constructor(private readonly output: vscode.OutputChannel) {
    const sptidsWatcher = vscode.workspace.createFileSystemWatcher('**/{.sptids,.sptids.json,.sptids.jsonc}');
    const watchWatcher = vscode.workspace.createFileSystemWatcher('**/mod.watch.jsonc');

    const scheduleReload = (): void => {
      this.refresh();
    };

    this.disposables.push(
      sptidsWatcher,
      watchWatcher,
      sptidsWatcher.onDidCreate(scheduleReload),
      sptidsWatcher.onDidChange(scheduleReload),
      sptidsWatcher.onDidDelete(scheduleReload),
      watchWatcher.onDidCreate(scheduleReload),
      watchWatcher.onDidChange(scheduleReload),
      watchWatcher.onDidDelete(scheduleReload),
      vscode.workspace.onDidChangeWorkspaceFolders(scheduleReload),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sptIdLens.dataSource')) {
          scheduleReload();
        }
      }),
      this.changeEmitter
    );

    this.refresh();
  }

  public refresh(): void {
    const folders = getWorkspaceFolderPaths();
    const settings = readSettings();

    this.signal = detectSptWorkspaceSignal({
      workspaceFolders: folders,
      configuredDataSource: settings.dataSource,
    });

    // Honor open dirty buffers for .sptids* and mod.watch.jsonc so Quick Fixes
    // and unsaved edits take effect immediately without overwriting disk.
    const openOverrides = new Map<string, string>();
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme !== 'file') {
        continue;
      }
      const key =
        process.platform === 'win32' ? doc.uri.fsPath.toLowerCase() : doc.uri.fsPath;
      openOverrides.set(key, doc.getText());
    }

    const sptids = loadWorkspaceSptIds(folders, openOverrides);
    this.customEntities = sptids.entities;
    this.sptidsFiles = sptids.filesLoaded;
    for (const w of sptids.warnings) {
      this.output.appendLine(`[SPT ID Lens] ${w}`);
    }

    const watch = loadWorkspaceWatchProfiles(folders, openOverrides);
    this.watchedIds = watch.watchedIds;
    this.ignoredIds = watch.ignoredIds;
    this.watchProfileFiles = watch.filesLoaded;
    for (const w of watch.warnings) {
      this.output.appendLine(`[SPT ID Lens] ${w}`);
    }

    const selfIds = new Set<string>();
    if (this.signal.isSptWorkspace) {
      for (const folder of folders) {
        for (const id of collectWorkspaceSelfIds(folder)) {
          selfIds.add(id);
        }
      }
    }
    this.workspaceSelfIds = selfIds;

    this.changeEmitter.fire();
  }

  public getSignal(): WorkspaceSignalResult {
    return this.signal;
  }

  public isSptWorkspace(): boolean {
    return this.signal.isSptWorkspace;
  }

  public getCustomEntities(): ReadonlyMap<string, CompactEntity> {
    return this.customEntities;
  }

  public getCustomEntity(id: string): CompactEntity | undefined {
    return this.customEntities.get(id.toLowerCase());
  }

  public getWatchedIds(): ReadonlySet<string> {
    return this.watchedIds;
  }

  public getIgnoredIds(): ReadonlySet<string> {
    return this.ignoredIds;
  }

  public getWorkspaceSelfIds(): ReadonlySet<string> {
    return this.workspaceSelfIds;
  }

  public getLoadedSptIdsFiles(): readonly string[] {
    return this.sptidsFiles;
  }

  public getLoadedWatchProfileFiles(): readonly string[] {
    return this.watchProfileFiles;
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
