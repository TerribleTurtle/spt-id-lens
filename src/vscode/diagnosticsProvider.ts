import * as vscode from 'vscode';
import type { CompactIndex } from '../core/compactIndex.js';
import {
  evaluateFileDiagnostics,
  hasWorkspaceScanInputsChanged,
  MAX_SCAN_FILE_BYTES,
  type WorkspaceScanInputsSnapshot,
} from '../core/diagnosticsEngine.js';
import { readUtf8FileCapped } from '../core/fsSecurity.js';
import { isSptIdsFilename } from '../core/sptidsLoader.js';
import type { WorkspaceDiagnosticItem } from '../worker/protocol.js';
import type { IndexClient } from './indexClient.js';
import { resolveDocumentScanExt } from './inlineLabels.js';
import { getWorkspaceFolderPaths, readSettings } from './onboarding.js';
import type { WorkspaceContext } from './workspaceContext.js';

const DEBOUNCE_MS = 200;

export interface WorkspaceScanSummary {
  readonly filesScanned: number;
  readonly totalDiagnostics: number;
  readonly filesWithDiagnostics: number;
  readonly elapsedMs: number;
  readonly completedAtMs: number;
}

function toVsDiagnostics(items: readonly WorkspaceDiagnosticItem[]): vscode.Diagnostic[] {
  return items.map((d) => {
    const range = new vscode.Range(d.line, d.startCol, d.line, d.endCol);
    const diag = new vscode.Diagnostic(range, d.message, vscode.DiagnosticSeverity.Warning);
    diag.source = 'SPT ID Lens';
    diag.code = d.code;
    return diag;
  });
}

function normalizeFsPrefix(fsPath: string): string {
  const norm = fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export class SptDiagnosticsProvider implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly workspaceScanUris = new Map<string, vscode.Uri>();
  private readonly disposables: vscode.Disposable[] = [];
  private readonly scanSummaryEmitter = new vscode.EventEmitter<WorkspaceScanSummary | null>();
  public readonly onDidChangeScanSummary: vscode.Event<WorkspaceScanSummary | null> =
    this.scanSummaryEmitter.event;

  private lastScanSummary: WorkspaceScanSummary | null = null;
  private lastWorkspaceScanInputs: WorkspaceScanInputsSnapshot | null = null;
  private scanGeneration = 0;
  private disposed = false;

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {
    this.collection = vscode.languages.createDiagnosticCollection('sptIdLens');

    this.disposables.push(
      this.collection,
      this.scanSummaryEmitter,
      this.client.onDidChangeStatus(() => this.refreshAllOpenDocuments()),
      this.workspaceContext.onDidChange(() => this.refreshAllOpenDocuments()),
      vscode.workspace.onDidOpenTextDocument((doc) => this.evaluateDocument(doc)),
      vscode.workspace.onDidChangeTextDocument((e) => this.scheduleEvaluate(e.document)),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        this.clearTimer(doc.uri.toString());
        this.evaluateDocument(doc);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const key = doc.uri.toString();
        this.clearTimer(key);
        if (this.lastScanSummary !== null && doc.uri.scheme === 'file') {
          this.reevaluateClosedFileFromDisk(doc.uri);
          return;
        }
        if (this.workspaceScanUris.has(key)) {
          this.reevaluateClosedFileFromDisk(doc.uri);
          return;
        }
        this.collection.delete(doc.uri);
      }),
      vscode.workspace.onDidDeleteFiles((e) => {
        for (const deletedUri of e.files) {
          this.removeDiagnosticsUnderUri(deletedUri);
        }
      }),
      vscode.workspace.onDidRenameFiles((e) => {
        for (const { oldUri } of e.files) {
          this.removeDiagnosticsUnderUri(oldUri);
        }
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sptIdLens.diagnostics.enabled')) {
          this.refreshAllOpenDocuments();
        }
      })
    );

    this.refreshAllOpenDocuments();
  }

  public getLastScanSummary(): WorkspaceScanSummary | null {
    return this.lastScanSummary;
  }

  private captureWorkspaceScanInputs(index: CompactIndex): WorkspaceScanInputsSnapshot {
    const enabledFoldersKey = this.workspaceContext
      .getSptWorkspaceFolders()
      .filter((folder) => readSettings(vscode.Uri.file(folder)).diagnosticsEnabled)
      .map((folder) => normalizeFsPrefix(folder))
      .sort()
      .join('|');
    return {
      index,
      customEntities: this.workspaceContext.getCustomEntities(),
      ignoredIds: this.workspaceContext.getIgnoredIds(),
      watchedIds: this.workspaceContext.getWatchedIds(),
      watchedParents: this.workspaceContext.getWatchedParents(),
      locale: readSettings().locale,
      enabledFoldersKey,
    };
  }

  public refreshAllOpenDocuments(): void {
    const index = this.client.getIndex();
    if (!this.workspaceContext.isSptWorkspace() || !index) {
      this.scanGeneration++;
      this.collection.clear();
      this.workspaceScanUris.clear();
      this.lastWorkspaceScanInputs = null;
      this.setLastScanSummary(null);
      return;
    }

    for (const doc of vscode.workspace.textDocuments) {
      this.evaluateDocument(doc);
    }

    if (this.workspaceScanUris.size > 0) {
      let anyEnabled = false;
      for (const [key, uri] of [...this.workspaceScanUris.entries()]) {
        const settings = readSettings(uri.scheme === 'file' ? uri : undefined);
        if (!settings.diagnosticsEnabled) {
          this.collection.delete(uri);
          this.workspaceScanUris.delete(key);
        } else {
          anyEnabled = true;
        }
      }
      if (!anyEnabled) {
        this.lastWorkspaceScanInputs = null;
        this.setLastScanSummary(null);
      } else if (
        !this.workspaceContext.isIndexingExternalMods() &&
        hasWorkspaceScanInputsChanged(
          this.lastWorkspaceScanInputs,
          this.captureWorkspaceScanInputs(index)
        )
      ) {
        void this.scanWorkspace({ silent: true });
      }
    }
  }

  public async scanWorkspace(
    options: { silent?: boolean; output?: vscode.OutputChannel } = {}
  ): Promise<WorkspaceScanSummary | null> {
    if (this.disposed) {
      return null;
    }

    const index = this.client.getIndex();
    if (!index) {
      if (!options.silent) {
        void vscode.window.showInformationMessage(
          'SPT ID Lens: Select a data source first to scan the workspace.'
        );
      }
      return null;
    }

    const folders = getWorkspaceFolderPaths();
    if (folders.length === 0) {
      if (!options.silent) {
        void vscode.window.showInformationMessage(
          'SPT ID Lens: Open a workspace folder to scan.'
        );
      }
      return null;
    }

    const sptFolders = this.workspaceContext.getSptWorkspaceFolders();
    if (!this.workspaceContext.isSptWorkspace() || sptFolders.length === 0) {
      if (!options.silent) {
        if (!vscode.workspace.isTrusted) {
          void vscode.window
            .showInformationMessage(
              'SPT ID Lens: Workspace scanning is unavailable in Restricted Mode without an SPT workspace signal. Trust this workspace to enable workspace SPT settings and scanning.',
              'Manage Workspace Trust'
            )
            .then((choice) => {
              if (choice === 'Manage Workspace Trust') {
                void vscode.commands.executeCommand('workbench.trust.manage');
              }
            });
        } else {
          void vscode.window
            .showInformationMessage(
              'SPT ID Lens: No SPT workspace signal detected. Pick a workspace SPT data source or add .sptids.jsonc to enable scanning here.',
              'Select Workspace Data Source'
            )
            .then((choice) => {
              if (choice === 'Select Workspace Data Source') {
                void vscode.commands.executeCommand('sptIdLens.selectDataSource', {
                  scope: 'workspace',
                });
              }
            });
        }
      }
      return null;
    }

    const enabledFolders = sptFolders.filter(
      (folder) => readSettings(vscode.Uri.file(folder)).diagnosticsEnabled
    );
    if (enabledFolders.length === 0) {
      this.scanGeneration++;
      this.collection.clear();
      this.workspaceScanUris.clear();
      this.lastWorkspaceScanInputs = null;
      this.setLastScanSummary(null);
      if (!options.silent) {
        void vscode.window.showInformationMessage(
          'SPT ID Lens: Diagnostics are disabled in settings (sptIdLens.diagnostics.enabled).'
        );
      }
      return null;
    }

    const openFileOverrides: Array<{ filePath: string; text: string }> = [];
    for (const doc of vscode.workspace.textDocuments) {
      if (doc.uri.scheme === 'file' && doc.isDirty) {
        openFileOverrides.push({ filePath: doc.uri.fsPath, text: doc.getText() });
      }
    }

    const gen = ++this.scanGeneration;

    const scanInputs = this.captureWorkspaceScanInputs(index);
    this.lastWorkspaceScanInputs = scanInputs;
    const externalCustomIds = this.workspaceContext.getExternalCustomIds();
    const preferredLocale = scanInputs.locale;
    const executeScan = () =>
      this.client.scanWorkspace(enabledFolders, {
        openFileOverrides: openFileOverrides.length > 0 ? openFileOverrides : undefined,
        externalCustomIds: externalCustomIds.length > 0 ? externalCustomIds : undefined,
        preferredLocale,
      });

    try {
      const result = options.silent
        ? await executeScan()
        : await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: 'SPT ID Lens: Scanning workspace for unknown IDs...',
              cancellable: false,
            },
            executeScan
          );

      if (
        this.disposed ||
        gen !== this.scanGeneration ||
        !this.workspaceContext.isSptWorkspace() ||
        !this.client.getIndex()
      ) {
        return null;
      }

      this.collection.clear();
      this.workspaceScanUris.clear();

      for (const fileResult of result.results) {
        if (fileResult.diagnostics.length === 0) {
          continue;
        }
        const uri = vscode.Uri.file(fileResult.filePath);
        this.collection.set(uri, toVsDiagnostics(fileResult.diagnostics));
        this.workspaceScanUris.set(uri.toString(), uri);
      }

      // Re-evaluate open dirty, untitled, or .sptids* documents so edits made during the
      // worker scan and .sptids vanilla-shadow warnings stay fresh
      for (const doc of vscode.workspace.textDocuments) {
        if (
          doc.isDirty ||
          doc.uri.scheme === 'untitled' ||
          (doc.uri.scheme === 'file' && isSptIdsFilename(doc.uri.fsPath))
        ) {
          this.evaluateDocument(doc);
        }
      }

      const summary: WorkspaceScanSummary = {
        filesScanned: result.filesScanned,
        totalDiagnostics: result.totalDiagnostics,
        filesWithDiagnostics: result.results.length,
        elapsedMs: result.elapsedMs,
        completedAtMs: Date.now(),
      };
      this.setLastScanSummary(summary);

      if (!options.silent) {
        options.output?.appendLine(
          `[SPT ID Lens] Workspace scan finished: ${summary.filesScanned} file(s) scanned, ${summary.totalDiagnostics} unknown ID(s) across ${summary.filesWithDiagnostics} file(s) in ${summary.elapsedMs} ms.`
        );
        if (summary.totalDiagnostics === 0) {
          void vscode.window.showInformationMessage(
            `SPT ID Lens: Scanned ${summary.filesScanned} file(s) — no unknown SPT IDs found.`
          );
        } else {
          void vscode.window
            .showInformationMessage(
              `SPT ID Lens: Found ${summary.totalDiagnostics} unknown SPT ID(s) across ${summary.filesWithDiagnostics} file(s) (${summary.filesScanned} scanned).`,
              'Show Problems'
            )
            .then((choice) => {
              if (choice === 'Show Problems') {
                void vscode.commands.executeCommand('workbench.actions.view.problems');
              }
            });
        }
      }

      return summary;
    } catch (err) {
      if (this.disposed || gen !== this.scanGeneration) {
        return null;
      }
      const msg = err instanceof Error ? err.message : String(err);
      options.output?.appendLine(`[SPT ID Lens] Workspace scan error: ${msg}`);
      if (!options.silent) {
        void vscode.window.showErrorMessage(`SPT ID Lens: Workspace scan failed: ${msg}`);
      }
      return null;
    }
  }

  private removeDiagnosticsUnderUri(targetUri: vscode.Uri): void {
    const exactKey = targetUri.toString();
    this.collection.delete(targetUri);
    this.workspaceScanUris.delete(exactKey);

    if (targetUri.scheme !== 'file') {
      return;
    }
    const targetPrefix = normalizeFsPrefix(targetUri.fsPath);
    const dirPrefix = `${targetPrefix}/`;
    for (const [key, uri] of [...this.workspaceScanUris.entries()]) {
      if (uri.scheme !== 'file') {
        continue;
      }
      const normUri = normalizeFsPrefix(uri.fsPath);
      if (normUri === targetPrefix || normUri.startsWith(dirPrefix)) {
        this.collection.delete(uri);
        this.workspaceScanUris.delete(key);
      }
    }
  }

  private reevaluateClosedFileFromDisk(uri: vscode.Uri): void {
    const key = uri.toString();
    const index = this.client.getIndex();
    const wsFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (
      uri.scheme !== 'file' ||
      !index ||
      !wsFolder ||
      !this.workspaceContext.isSptFolder(wsFolder.uri.fsPath) ||
      !readSettings(uri).diagnosticsEnabled
    ) {
      this.collection.delete(uri);
      this.workspaceScanUris.delete(key);
      return;
    }

    const diskText = readUtf8FileCapped(uri.fsPath, MAX_SCAN_FILE_BYTES);
    if (diskText === null) {
      this.collection.delete(uri);
      this.workspaceScanUris.delete(key);
      return;
    }

    const rawDiags = evaluateFileDiagnostics({
      filePath: uri.fsPath,
      workspaceRoot: wsFolder.uri.fsPath,
      text: diskText,
      isSptWorkspace: true,
      index,
      customEntities: this.workspaceContext.getCustomEntities(),
      ignoredIds: this.workspaceContext.getIgnoredIds(),
      watchedIds: this.workspaceContext.getWatchedIds(),
      workspaceSelfIds: this.workspaceContext.getWorkspaceSelfIds(),
    });
    if (rawDiags.length === 0) {
      this.collection.delete(uri);
      this.workspaceScanUris.delete(key);
      return;
    }
    this.collection.set(uri, toVsDiagnostics(rawDiags));
    this.workspaceScanUris.set(key, uri);
  }

  private setLastScanSummary(next: WorkspaceScanSummary | null): void {
    this.lastScanSummary = next;
    if (!this.disposed) {
      this.scanSummaryEmitter.fire(next);
    }
  }

  private scheduleEvaluate(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    this.clearTimer(key);
    const timer = setTimeout(() => {
      this.timers.delete(key);
      this.evaluateDocument(doc);
    }, DEBOUNCE_MS);
    this.timers.set(key, timer);
  }

  private clearTimer(key: string): void {
    const existing = this.timers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.timers.delete(key);
    }
  }

  private evaluateDocument(doc: vscode.TextDocument): void {
    if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') {
      return;
    }
    const settings = readSettings(doc.uri.scheme === 'file' ? doc.uri : undefined);
    const index = this.client.getIndex();
    const key = doc.uri.toString();

    const wsFolder =
      doc.uri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(doc.uri) : undefined;
    const allowedInWorkspace =
      doc.uri.scheme === 'file'
        ? wsFolder !== undefined && this.workspaceContext.isSptFolder(wsFolder.uri.fsPath)
        : this.workspaceContext.isSptWorkspace();

    if (!settings.diagnosticsEnabled || !allowedInWorkspace || !index) {
      this.collection.delete(doc.uri);
      this.workspaceScanUris.delete(key);
      return;
    }

    const filePath =
      doc.uri.scheme === 'file'
        ? doc.uri.fsPath
        : `${doc.fileName}${resolveDocumentScanExt(doc)}`;
    const workspaceRoot = wsFolder?.uri.fsPath;
    const rawDiags = evaluateFileDiagnostics({
      filePath,
      workspaceRoot,
      text: doc.getText(),
      isSptWorkspace: true,
      index,
      customEntities: this.workspaceContext.getCustomEntities(),
      ignoredIds: this.workspaceContext.getIgnoredIds(),
      watchedIds: this.workspaceContext.getWatchedIds(),
      workspaceSelfIds: this.workspaceContext.getWorkspaceSelfIds(),
    });

    if (rawDiags.length === 0) {
      this.collection.delete(doc.uri);
      this.workspaceScanUris.delete(key);
      return;
    }

    this.collection.set(doc.uri, toVsDiagnostics(rawDiags));
  }

  public dispose(): void {
    this.disposed = true;
    this.scanGeneration++;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.workspaceScanUris.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
