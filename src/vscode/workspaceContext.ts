import * as vscode from 'vscode';
import { shouldSkipPathForDiagnostics } from '../core/scanner.js';
import { loadWorkspaceSptIds } from '../core/sptidsLoader.js';
import type { CompactEntity } from '../core/types.js';
import { loadWorkspaceWatchProfiles } from '../core/watchProfile.js';
import { detectSptWorkspaceSignal, type WorkspaceSignalResult } from '../core/workspaceSignal.js';
import type { IndexClient } from './indexClient.js';
import { getWorkspaceFolderPaths, readWorkspaceScopedDataSource } from './onboarding.js';

const SELF_IDS_SAVE_DEBOUNCE_MS = 250;

export class WorkspaceContext implements vscode.Disposable {
  private signal: WorkspaceSignalResult = { isSptWorkspace: false, reasons: [] };
  private customEntities = new Map<string, CompactEntity>();
  private watchedIds = new Set<string>();
  private watchedParents = new Set<string>();
  private ignoredIds = new Set<string>();
  private workspaceSelfIds = new Set<string>();
  private sptidsFiles: string[] = [];
  private watchProfileFiles: string[] = [];
  private selfIdsLoaded = false;
  private selfIdsGeneration = 0;
  private selfIdsTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  private readonly disposables: vscode.Disposable[] = [];
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange: vscode.Event<void> = this.changeEmitter.event;

  public constructor(
    private readonly client: IndexClient,
    private readonly output: vscode.OutputChannel
  ) {
    const sptidsWatcher = vscode.workspace.createFileSystemWatcher('**/{.sptids,.sptids.json,.sptids.jsonc}');
    const watchWatcher = vscode.workspace.createFileSystemWatcher('**/mod.watch.jsonc');

    const scheduleReload = (): void => {
      void this.refresh();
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
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.selfIdsLoaded = false;
        void this.refresh({ forceSelfIds: true });
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sptIdLens.dataSource')) {
          scheduleReload();
        }
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme !== 'file' || !this.signal.isSptWorkspace) {
          return;
        }
        const wsFolder = vscode.workspace.getWorkspaceFolder(doc.uri);
        if (!wsFolder) {
          return;
        }
        if (shouldSkipPathForDiagnostics(doc.uri.fsPath, wsFolder.uri.fsPath)) {
          return;
        }
        this.scheduleSelfIdsRefresh();
      }),
      this.changeEmitter
    );

    void this.refresh();
  }

  public async refresh(options: { forceSelfIds?: boolean } = {}): Promise<void> {
    if (this.disposed) {
      return;
    }

    const folders = getWorkspaceFolderPaths();
    const wasSptWorkspace = this.signal.isSptWorkspace;

    this.signal = detectSptWorkspaceSignal({
      workspaceFolders: folders,
      configuredDataSource: readWorkspaceScopedDataSource(),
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
    this.watchedParents = watch.watchedParents;
    this.ignoredIds = watch.ignoredIds;
    this.watchProfileFiles = watch.filesLoaded;
    for (const w of watch.warnings) {
      this.output.appendLine(`[SPT ID Lens] ${w}`);
    }

    if (!this.signal.isSptWorkspace || folders.length === 0) {
      this.clearSelfIdsTimer();
      this.selfIdsGeneration++;
      this.selfIdsLoaded = false;
      this.workspaceSelfIds = new Set();
      this.changeEmitter.fire();
      return;
    }

    this.changeEmitter.fire();

    if (options.forceSelfIds || !wasSptWorkspace || !this.selfIdsLoaded) {
      await this.refreshSelfIds(folders);
    }
  }

  public scheduleSelfIdsRefresh(): void {
    if (this.disposed || !this.signal.isSptWorkspace) {
      return;
    }
    this.clearSelfIdsTimer();
    this.selfIdsTimer = setTimeout(() => {
      this.selfIdsTimer = undefined;
      void this.refreshSelfIds();
    }, SELF_IDS_SAVE_DEBOUNCE_MS);
  }

  public async refreshSelfIds(explicitFolders?: readonly string[]): Promise<void> {
    this.clearSelfIdsTimer();
    const gen = ++this.selfIdsGeneration;
    const folders = explicitFolders ?? getWorkspaceFolderPaths();

    if (this.disposed || !this.signal.isSptWorkspace || folders.length === 0) {
      this.selfIdsLoaded = false;
      if (this.workspaceSelfIds.size > 0) {
        this.workspaceSelfIds = new Set();
        if (!this.disposed) {
          this.changeEmitter.fire();
        }
      }
      return;
    }

    try {
      const nextSelfIds = await this.client.collectWorkspaceSelfIds(folders);
      if (this.disposed || gen !== this.selfIdsGeneration) {
        return;
      }
      this.workspaceSelfIds = nextSelfIds;
      this.selfIdsLoaded = true;
      this.changeEmitter.fire();
    } catch (err) {
      if (this.disposed || gen !== this.selfIdsGeneration) {
        return;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.output.appendLine(`[SPT ID Lens] Self-ID scan error: ${msg}`);
    }
  }

  private clearSelfIdsTimer(): void {
    if (this.selfIdsTimer !== undefined) {
      clearTimeout(this.selfIdsTimer);
      this.selfIdsTimer = undefined;
    }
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

  public getWatchedParents(): ReadonlySet<string> {
    return this.watchedParents;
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
    this.disposed = true;
    this.clearSelfIdsTimer();
    this.selfIdsGeneration++;
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
