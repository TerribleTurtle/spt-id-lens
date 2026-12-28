import { isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import { isUncOrDevicePath } from '../core/fsSecurity.js';
import { resolveInstalledModsDir } from '../core/paths.js';
import { shouldSkipPathForDiagnostics } from '../core/scanner.js';
import { isSptIdsFilename, loadWorkspaceSptIds } from '../core/sptidsLoader.js';
import type { CompactEntity, EntityLocation } from '../core/types.js';
import { isWatchProfileFilename, loadWorkspaceWatchProfiles } from '../core/watchProfile.js';
import { detectSptWorkspaceSignal, type WorkspaceSignalResult } from '../core/workspaceSignal.js';
import type { IndexClient } from './indexClient.js';
import {
  getWorkspaceFolderPaths,
  readSettings,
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
  private workspaceCustomEntities = new Map<string, CompactEntity>();
  private workspaceCustomLocations = new Map<string, EntityLocation>();
  private externalCustomEntities = new Map<string, CompactEntity>();
  private externalCustomLocations = new Map<string, EntityLocation>();
  private customEntities = new Map<string, CompactEntity>();
  private customEntityLocations = new Map<string, EntityLocation>();
  private watchedIds = new Set<string>();
  private watchedParents = new Set<string>();
  private ignoredIds = new Set<string>();
  private workspaceSelfIds = new Set<string>();
  private workspaceSelfIdLocations = new Map<string, EntityLocation[]>();
  private sptidsFiles: string[] = [];
  private externalModFiles: string[] = [];
  private watchProfileFiles: string[] = [];
  private workspaceConfigWarnings: string[] = [];
  private externalModWarnings: string[] = [];
  private indexingExternalMods = false;
  private signalInitialized = false;
  private selfIdsLoaded = false;
  private selfIdsGeneration = 0;
  private externalModsGeneration = 0;
  private lastExternalModsKey = '';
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
        if (
          e.affectsConfiguration('sptIdLens.dataSource') ||
          e.affectsConfiguration('sptIdLens.locale') ||
          e.affectsConfiguration('spt-id-highlighter.language') ||
          e.affectsConfiguration('sptushonka-id-highlighter.language') ||
          e.affectsConfiguration('sptIdLens.extraIdFiles') ||
          e.affectsConfiguration('sptIdLens.indexInstalledMods')
        ) {
          scheduleReload();
        }
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.lastExternalModsKey = '';
        void this.refresh({ forceExternalMods: true });
      }),
      this.client.onDidChangeStatus((status) => {
        if (
          status.state === 'ready' ||
          status.state === 'unconfigured' ||
          status.state === 'error'
        ) {
          void this.refreshExternalMods();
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

  private evaluateSignalNow(): {
    prevSptKeys: Set<string>;
    wasSptWorkspace: boolean;
    nextSptFolders: Map<string, string>;
  } {
    const wsFolders = vscode.workspace.workspaceFolders ?? [];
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
    this.signalInitialized = true;
    return { prevSptKeys, wasSptWorkspace, nextSptFolders };
  }

  /**
   * Deterministically ensures workspace SPT signal evaluation has completed
   * (used by onboarding before deciding whether to emit SPT-only notices).
   */
  public async ensureSignalReady(options: { forceRecompute?: boolean } = {}): Promise<WorkspaceSignalResult> {
    if (!this.disposed && (!this.signalInitialized || options.forceRecompute)) {
      this.evaluateSignalNow();
    }
    return this.signal;
  }

  public async refresh(
    options: { forceSelfIds?: boolean; forceExternalMods?: boolean } = {}
  ): Promise<void> {
    if (this.disposed) {
      return;
    }

    const { prevSptKeys, wasSptWorkspace, nextSptFolders } = this.evaluateSignalNow();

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

    const effectiveLocale = readSettings().locale;
    const sptFolderList = this.getSptWorkspaceFolders();
    const sptids = loadWorkspaceSptIds(sptFolderList, openOverrides, effectiveLocale);
    this.workspaceCustomEntities = sptids.entities;
    this.workspaceCustomLocations = sptids.locations;
    this.sptidsFiles = sptids.filesLoaded;
    this.rebuildMergedCustomEntities();
    for (const w of sptids.warnings) {
      this.output.appendLine(`[SPT ID Lens] ${w}`);
    }

    const watch = loadWorkspaceWatchProfiles(sptFolderList, openOverrides);
    this.watchedIds = watch.watchedIds;
    this.watchedParents = watch.watchedParents;
    this.ignoredIds = watch.ignoredIds;
    this.watchProfileFiles = watch.filesLoaded;
    this.workspaceConfigWarnings = [...sptids.warnings, ...watch.warnings];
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
      await this.refreshExternalMods({ force: options.forceExternalMods });
      if (!this.disposed) {
        this.changeEmitter.fire();
      }
      return;
    }

    this.changeEmitter.fire();

    await this.refreshExternalMods({ force: options.forceExternalMods });
    if (this.disposed) {
      return;
    }

    if (options.forceSelfIds || !wasSptWorkspace || !this.selfIdsLoaded || sptFoldersChanged) {
      await this.refreshSelfIds();
    }
  }

  private rebuildMergedCustomEntities(): void {
    // Precedence: Workspace .sptids > extraIdFiles > user/mods/
    const mergedEntities = new Map<string, CompactEntity>(this.externalCustomEntities);
    const mergedLocations = new Map<string, EntityLocation>(this.externalCustomLocations);
    for (const [id, entity] of this.workspaceCustomEntities) {
      mergedEntities.set(id, entity);
    }
    for (const [id, loc] of this.workspaceCustomLocations) {
      mergedLocations.set(id, loc);
    }
    this.customEntities = mergedEntities;
    this.customEntityLocations = mergedLocations;
  }

  public async refreshExternalMods(options: { force?: boolean } = {}): Promise<void> {
    if (this.disposed) {
      return;
    }

    if (!vscode.workspace.isTrusted) {
      this.externalModsGeneration++;
      this.lastExternalModsKey = 'untrusted';
      const hadState =
        this.indexingExternalMods ||
        this.externalModWarnings.length > 0 ||
        this.externalCustomEntities.size > 0 ||
        this.externalModFiles.length > 0;
      this.indexingExternalMods = false;
      this.externalModWarnings = [];
      if (hadState) {
        this.externalCustomEntities = new Map();
        this.externalCustomLocations = new Map();
        this.externalModFiles = [];
        this.rebuildMergedCustomEntities();
        this.changeEmitter.fire();
      }
      return;
    }

    const wsFolders = vscode.workspace.workspaceFolders ?? [];
    const extraFilesSet = new Set<string>();
    let indexInstalledMods = false;

    if (wsFolders.length === 0) {
      const s = readSettings();
      for (const f of s.extraIdFiles) {
        extraFilesSet.add(f);
      }
      indexInstalledMods = s.indexInstalledMods;
    } else {
      for (const folder of wsFolders) {
        const s = readSettings(folder.uri);
        for (const f of s.extraIdFiles) {
          // Anchor relative paths to their owning workspace folder in multi-root workspaces
          const anchored =
            isUncOrDevicePath(f) || isAbsolute(f)
              ? f
              : resolve(folder.uri.fsPath, f);
          extraFilesSet.add(anchored);
        }
        if (s.indexInstalledMods) {
          indexInstalledMods = true;
        }
      }
    }

    const extraIdFiles = [...extraFilesSet];
    const index = this.client.getIndex();
    const installedModsDir =
      indexInstalledMods && index?.summary.source.kind === 'spt-data'
        ? resolveInstalledModsDir(index.summary.source.rootPath)
        : null;

    const effectiveLocale = readSettings().locale;
    const key = JSON.stringify({
      extraIdFiles,
      installedModsDir,
      folders: getWorkspaceFolderPaths(),
      locale: effectiveLocale,
    });

    if (!options.force && key === this.lastExternalModsKey) {
      return;
    }
    this.lastExternalModsKey = key;

    const gen = ++this.externalModsGeneration;

    if (extraIdFiles.length === 0 && !installedModsDir) {
      const hadState =
        this.indexingExternalMods ||
        this.externalModWarnings.length > 0 ||
        this.externalCustomEntities.size > 0 ||
        this.externalModFiles.length > 0;
      this.indexingExternalMods = false;
      this.externalModWarnings = [];
      if (hadState) {
        this.externalCustomEntities = new Map();
        this.externalCustomLocations = new Map();
        this.externalModFiles = [];
        this.rebuildMergedCustomEntities();
        this.changeEmitter.fire();
      }
      return;
    }

    this.indexingExternalMods = true;
    this.changeEmitter.fire();
    try {
      const result = await this.client.indexExternalMods(
        extraIdFiles,
        installedModsDir,
        getWorkspaceFolderPaths(),
        effectiveLocale
      );
      if (this.disposed || gen !== this.externalModsGeneration) {
        return;
      }
      this.indexingExternalMods = false;
      this.externalCustomEntities = result.entities;
      this.externalCustomLocations = result.locations;
      this.externalModFiles = result.filesLoaded;
      this.externalModWarnings = [...result.warnings];
      for (const w of result.warnings) {
        this.output.appendLine(`[SPT ID Lens] ${w}`);
      }
      this.rebuildMergedCustomEntities();
      this.changeEmitter.fire();
    } catch (err) {
      if (this.disposed || gen !== this.externalModsGeneration) {
        return;
      }
      this.indexingExternalMods = false;
      this.lastExternalModsKey = '';
      const msg = err instanceof Error ? err.message : String(err);
      this.externalModWarnings = [`External mod index error: ${msg}`];
      this.output.appendLine(`[SPT ID Lens] External mod index error: ${msg}`);
      this.changeEmitter.fire();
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

  public getLoadedExternalModFiles(): readonly string[] {
    return this.externalModFiles;
  }

  public getExternalCustomEntityCount(): number {
    return this.externalCustomEntities.size;
  }

  public getExternalCustomIds(): string[] {
    return Array.from(this.externalCustomEntities.keys());
  }

  public getWorkspaceSptIdsEntityCount(): number {
    return this.workspaceCustomEntities.size;
  }

  public getLoadedWatchProfileFiles(): readonly string[] {
    return this.watchProfileFiles;
  }

  public getWarnings(): readonly string[] {
    return [...this.workspaceConfigWarnings, ...this.externalModWarnings];
  }

  public isIndexingExternalMods(): boolean {
    return this.indexingExternalMods;
  }

  public dispose(): void {
    this.disposed = true;
    this.clearSelfIdsTimer();
    this.clearConfigRefreshTimer();
    this.selfIdsGeneration++;
    this.externalModsGeneration++;
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
