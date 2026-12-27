import * as vscode from 'vscode';
import { evaluateFileDiagnostics } from '../core/diagnosticsEngine.js';
import type { IndexClient } from './indexClient.js';
import { readSettings } from './onboarding.js';
import type { WorkspaceContext } from './workspaceContext.js';

const DEBOUNCE_MS = 200;

export class SptDiagnosticsProvider implements vscode.Disposable {
  private readonly collection: vscode.DiagnosticCollection;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly disposables: vscode.Disposable[] = [];

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {
    this.collection = vscode.languages.createDiagnosticCollection('sptIdLens');

    this.disposables.push(
      this.collection,
      this.client.onDidChangeStatus(() => this.refreshAllOpenDocuments()),
      this.workspaceContext.onDidChange(() => this.refreshAllOpenDocuments()),
      vscode.workspace.onDidOpenTextDocument((doc) => this.evaluateDocument(doc)),
      vscode.workspace.onDidChangeTextDocument((e) => this.scheduleEvaluate(e.document)),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.clearTimer(doc.uri.toString());
        this.collection.delete(doc.uri);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sptIdLens.diagnostics.enabled')) {
          this.refreshAllOpenDocuments();
        }
      })
    );

    this.refreshAllOpenDocuments();
  }

  public refreshAllOpenDocuments(): void {
    const settings = readSettings();
    if (!settings.diagnosticsEnabled || !this.workspaceContext.isSptWorkspace() || !this.client.getIndex()) {
      this.collection.clear();
      return;
    }

    for (const doc of vscode.workspace.textDocuments) {
      this.evaluateDocument(doc);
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
    const settings = readSettings();
    const index = this.client.getIndex();
    if (!settings.diagnosticsEnabled || !this.workspaceContext.isSptWorkspace() || !index) {
      this.collection.delete(doc.uri);
      return;
    }

    const filePath = doc.uri.scheme === 'file' ? doc.uri.fsPath : `${doc.fileName}.jsonc`;
    const workspaceRoot =
      doc.uri.scheme === 'file'
        ? vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.fsPath
        : undefined;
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
      return;
    }

    const vsDiags = rawDiags.map((d) => {
      const range = new vscode.Range(d.line, d.startCol, d.line, d.endCol);
      const diag = new vscode.Diagnostic(range, d.message, vscode.DiagnosticSeverity.Warning);
      diag.source = 'SPT ID Lens';
      diag.code = d.code;
      return diag;
    });
    this.collection.set(doc.uri, vsDiags);
  }

  public dispose(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}
