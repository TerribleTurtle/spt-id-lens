import * as vscode from 'vscode';
import { shouldSkipPathForDiagnostics } from '../core/scanner.js';
import { isSptIdsFilename, loadWorkspaceSptIds } from '../core/sptidsLoader.js';
import type { CompactEntity, EntityLocation } from '../core/types.js';
import { isWatchProfileFilename, loadWorkspaceWatchProfiles } from '../core/watchProfile.js';
import { detectSptWorkspaceSignal, type WorkspaceSignalResult } from '../core/workspaceSignal.js';
import type { IndexClient } from './indexClient.js';
import {
  getWorkspaceFolderPaths,
  readWorkspaceDataSourceForFolder,
  readWorkspaceScopedDataSource,
} from './onboarding.js';

const SELF_IDS_SAVE_DEBOUNCE_MS = 250;
const CONFIG_DIRTY_DEBOUNCE_MS = 200;

function normalizeFolderKey(fsPath: string): string {
  const norm = fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export class WorkspaceContext implements vscode.Disposable {
  private signal: WorkspaceSignalResult = { isSptWorkspace: false, reasons: [] };
  private sptFolders = new Map<string, string>();
  private customEntities = new Map<string, CompactEntity>();
  private customEntityLocations = new Map<string, EntityLocation>();
  private watchedIds = new Set<string>();
  private watchedParents = new Set<string>();
  private ignoredIds = new Set<string>();
  private workspaceSelfIds = new Set<string>();
  private workspaceSelfIdLocations = new Map<string, EntityLocation[]>();
  private sptidsFiles: string[] = [];
  private watchProfileFiles: string[] = [];
  private selfIdsLoaded = false;
  private selfIdsGeneration = 0;
  private selfIdsTimer: ReturnType<typeof setTimeout> | undefined;
  private configRefreshTimer: ReturnType<typeof setTimeout> | undefined;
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
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (
          e.document.uri.scheme === 'file' &&
          (isSptIdsFilename(e.document.uri.fsPath) || isWatchProfileFilename(e.document.uri.fsPath))
        ) {
          this.scheduleConfigRefresh();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        if (
          doc.uri.scheme === 'file' &&
          (isSptIdsFilename(doc.uri.fsPath) || isWatchProfileFilename(doc.uri.fsPath))
        ) {
          this.scheduleConfigRefresh();
        }
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme !== 'file' || !this.signal.isSptWorkspace) {
          return;
        }
        const wsFolder = vscode.workspace.getWorkspaceFolder(doc.uri);
        if (!wsFolder || !this.isSptFolder(wsFolder.uri.fsPath)) {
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

    const wsFolders = vscode.workspace.workspaceFolders ?? [];
    const folders = wsFolders.map((f) => f.uri.fsPath);
    const prevSptKeys = new Set(this.sptFolders.keys());
    const wasSptWorkspace = this.signal.isSptWorkspace;

    // Evaluate SPT workspace signals per workspace folder so a single SPT folder or
    // folder-scoped dataSource never leaks warnings or self-ID crawls into non-SPT siblings.
    const nextSptFolders = new Map<string, string>();
    const combinedReasons: string[] = [];
    const addCombinedReason = (reason: string): void => {
      if (!combinedReasons.includes(reason)) {
        combinedReasons.push(reason);
      }
    };

    if (wsFolders.length === 0) {
      const wsSignal = detectSptWorkspaceSignal({
        workspaceFolders: [],
        configuredDataSource: readWorkspaceScopedDataSource(),
      });
      for (const r of wsSignal.reasons) {
        addCombinedReason(r);
      }
    } else {
      for (const wsFolder of wsFolders) {
        const folderSignal = detectSptWorkspaceSignal({
          workspaceFolders: [wsFolder.uri.fsPath],
          configuredDataSource: readWorkspaceDataSourceForFolder(wsFolder.uri),
        });
        if (folderSignal.isSptWorkspace) {
          nextSptFolders.set(normalizeFolderKey(wsFolder.uri.fsPath), wsFolder.uri.fsPath);
          for (const r of folderSignal.reasons) {
            addCombinedReason(r);
          }
        }
      }
    }

    this.sptFolders = nextSptFolders;
    this.signal = {
      isSptWorkspace: combinedReasons.length > 0,
      reasons: combinedReasons,
    };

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

    const sptFolderList = this.getSptWorkspaceFolders();
    const sptids = loadWorkspaceSptIds(sptFolderList, openOverrides);
    this.customEntities = sptids.entities;
    this.customEntityLocations = sptids.locations;
    this.sptidsFiles = sptids.filesLoaded;
    for (const w of sptids.warnings) {
      this.output.appendLine(`[SPT ID Lens] ${w}`);
    }

    const watch = loadWorkspaceWatchProfiles(sptFolderList, openOverrides);
    this.watchedIds = watch.watchedIds;
    this.watchedParents = watch.watchedParents;
    this.ignoredIds = watch.ignoredIds;
    this.watchProfileFiles = watch.filesLoaded;
    for (const w of watch.warnings) {
      this.output.appendLine(`[SPT ID Lens] ${w}`);
    }

    const sptFoldersChanged =
      prevSptKeys.size !== nextSptFolders.size ||
      [...nextSptFolders.keys()].some((k) => !prevSptKeys.has(k));

    if (!this.signal.isSptWorkspace || sptFolderList.length === 0) {
      this.clearSelfIdsTimer();
      this.selfIdsGeneration++;
      this.selfIdsLoaded = false;
      this.workspaceSelfIds = new Set();
      this.workspaceSelfIdLocations = new Map();
      this.changeEmitter.fire();
      return;
    }

    this.changeEmitter.fire();

    if (options.forceSelfIds || !wasSptWorkspace || !this.selfIdsLoaded || sptFoldersChanged) {
      await this.refreshSelfIds(sptFolderList);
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
    const folders = explicitFolders ?? this.getSptWorkspaceFolders();

    if (this.disposed || !this.signal.isSptWorkspace || folders.length === 0) {
      this.selfIdsLoaded = false;
      if (this.workspaceSelfIds.size > 0 || this.workspaceSelfIdLocations.size > 0) {
        this.workspaceSelfIds = new Set();
        this.workspaceSelfIdLocations = new Map();
        if (!this.disposed) {
          this.changeEmitter.fire();
        }
      }
      return;
    }

    try {
      const nextSelfData = await this.client.collectWorkspaceSelfIds(folders);
      if (this.disposed || gen !== this.selfIdsGeneration) {
        return;
      }
      this.workspaceSelfIds = nextSelfData.selfIds;
      this.workspaceSelfIdLocations = nextSelfData.locations;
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

  private scheduleConfigRefresh(): void {
    if (this.disposed) {
      return;
    }
    this.clearConfigRefreshTimer();
    this.configRefreshTimer = setTimeout(() => {
      this.configRefreshTimer = undefined;
      void this.refresh();
    }, CONFIG_DIRTY_DEBOUNCE_MS);
  }

  private clearConfigRefreshTimer(): void {
    if (this.configRefreshTimer !== undefined) {
      clearTimeout(this.configRefreshTimer);
      this.configRefreshTimer = undefined;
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

  public isSptFolder(folderPath: string): boolean {
    return this.sptFolders.has(normalizeFolderKey(folderPath));
  }

  public getSptWorkspaceFolders(): string[] {
    if (this.sptFolders.size > 0) {
      return [...this.sptFolders.values()];
    }
    return this.signal.isSptWorkspace ? getWorkspaceFolderPaths() : [];
  }

  public getCustomEntities(): ReadonlyMap<string, CompactEntity> {
    return this.customEntities;
  }

  public getCustomEntity(id: string): CompactEntity | undefined {
    return this.customEntities.get(id.toLowerCase());
  }

  public getCustomEntityLocation(id: string): EntityLocation | undefined {
    return this.customEntityLocations.get(id.toLowerCase());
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

  public getSelfIdLocations(id: string): readonly EntityLocation[] {
    return this.workspaceSelfIdLocations.get(id.toLowerCase()) ?? [];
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
    this.clearConfigRefreshTimer();
    this.selfIdsGeneration++;
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
