import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTempDirTracker } from './helpers.js';
import type { CompactEntity } from '../src/core/types.js';

interface MockUri {
  scheme: string;
  fsPath: string;
  toString: () => string;
}

interface MockTextDocument {
  uri: MockUri;
  languageId: string;
  isDirty: boolean;
  lineCount: number;
  getText: (range?: unknown) => string;
  lineAt: (line: number) => { text: string; range: { end: { line: number; character: number } } };
  save: () => Promise<boolean>;
}

interface MockWorkspaceFolder {
  uri: MockUri;
  name: string;
  index: number;
}

interface MockVscodeState {
  workspaceFolders: MockWorkspaceFolder[];
  textDocuments: MockTextDocument[];
  activeTextEditor: { document: MockTextDocument } | undefined;
  isTrusted: boolean;
  folderDataSources: Map<string, string>;
  workspaceDataSource: string | undefined;
  applyEditResult: boolean;
  saveResult: boolean;
  registeredCommands: Map<string, (...args: unknown[]) => unknown>;
  infoMessages: string[];
  warnMessages: string[];
  errorMessages: string[];
  appliedEdits: Array<{ kind: 'create' | 'insert' | 'replace'; fsPath: string; text?: string }>;
}

const vscodeState: MockVscodeState = {
  workspaceFolders: [],
  textDocuments: [],
  activeTextEditor: undefined,
  isTrusted: true,
  folderDataSources: new Map(),
  workspaceDataSource: undefined,
  applyEditResult: true,
  saveResult: true,
  registeredCommands: new Map(),
  infoMessages: [],
  warnMessages: [],
  errorMessages: [],
  appliedEdits: [],
};

function makeUri(scheme: string, fsPath: string): MockUri {
  return {
    scheme,
    fsPath,
    toString: () => `${scheme}://${fsPath}`,
  };
}

function makeMockDocument(
  uri: MockUri,
  content: string,
  opts: { isDirty?: boolean; languageId?: string; save?: () => Promise<boolean> } = {}
): MockTextDocument {
  let currentText = content;
  const getLines = () => currentText.split(/\r?\n/);
  return {
    uri,
    languageId: opts.languageId ?? 'jsonc',
    isDirty: opts.isDirty ?? false,
    get lineCount() {
      return getLines().length;
    },
    getText: (range?: unknown) => {
      if (range && typeof range === 'object' && 'start' in range && 'end' in range) {
        const r = range as {
          start: { line: number; character: number };
          end: { line: number; character: number };
        };
        const line = getLines()[r.start.line] ?? '';
        return line.slice(r.start.character, r.end.character);
      }
      return currentText;
    },
    lineAt: (line: number) => {
      const text = getLines()[line] ?? '';
      return { text, range: { end: { line, character: text.length } } };
    },
    save: async () => {
      if (opts.save) {
        return opts.save();
      }
      return vscodeState.saveResult;
    },
  };
}

vi.mock('vscode', () => {
  class Position {
    public constructor(
      public readonly line: number,
      public readonly character: number
    ) {}
  }
  class Range {
    public readonly isEmpty: boolean;
    public constructor(
      public readonly start: Position,
      public readonly end: Position
    ) {
      this.isEmpty = start.line === end.line && start.character === end.character;
    }
  }
  class CodeAction {
    public diagnostics?: unknown[];
    public isPreferred?: boolean;
    public command?: { command: string; title: string; arguments?: unknown[] };
    public edit?: unknown;
    public constructor(
      public readonly title: string,
      public readonly kind?: { value: string }
    ) {}
  }
  class WorkspaceEdit {
    public ops: Array<{ kind: 'create' | 'insert' | 'replace'; fsPath: string; text?: string }> = [];
    public createFile(uri: MockUri): void {
      this.ops.push({ kind: 'create', fsPath: uri.fsPath });
    }
    public insert(uri: MockUri, _pos: Position, text: string): void {
      this.ops.push({ kind: 'insert', fsPath: uri.fsPath, text });
    }
    public replace(uri: MockUri, _range: Range, text: string): void {
      this.ops.push({ kind: 'replace', fsPath: uri.fsPath, text });
    }
  }
  const makeKind = (value: string) => ({
    value,
    intersects: (other: { value: string }) =>
      value === other.value || value.startsWith(`${other.value}.`) || other.value.startsWith(`${value}.`),
  });
  return {
    Position,
    Range,
    CodeAction,
    WorkspaceEdit,
    CodeActionKind: {
      QuickFix: makeKind('quickfix'),
      Refactor: makeKind('refactor'),
    },
    Uri: {
      file: (fsPath: string) => makeUri('file', fsPath),
    },
    workspace: {
      get isTrusted() {
        return vscodeState.isTrusted;
      },
      get workspaceFolders() {
        return vscodeState.workspaceFolders;
      },
      get textDocuments() {
        return vscodeState.textDocuments;
      },
      getConfiguration: (_section?: string, resource?: MockUri) => ({
        inspect: (key: string) => {
          if (key !== 'dataSource') {
            return undefined;
          }
          const folderKey = resource ? resolve(resource.fsPath).toLowerCase() : undefined;
          return {
            workspaceFolderValue: folderKey ? vscodeState.folderDataSources.get(folderKey) : undefined,
            workspaceValue: vscodeState.workspaceDataSource,
          };
        },
        get: <T>(_key: string, defaultValue?: T) => defaultValue,
      }),
      getWorkspaceFolder: (uri: MockUri) => {
        if (uri.scheme !== 'file') {
          return undefined;
        }
        const normTarget = resolve(uri.fsPath).toLowerCase();
        return vscodeState.workspaceFolders.find((f) => {
          const prefix = `${resolve(f.uri.fsPath).toLowerCase()}${process.platform === 'win32' ? '\\' : '/'}`;
          return normTarget === resolve(f.uri.fsPath).toLowerCase() || normTarget.startsWith(prefix);
        });
      },
      applyEdit: async (edit: WorkspaceEdit) => {
        vscodeState.appliedEdits.push(...edit.ops);
        return vscodeState.applyEditResult;
      },
      openTextDocument: async (uri: MockUri) => {
        const existing = vscodeState.textDocuments.find(
          (d) => d.uri.fsPath.toLowerCase() === uri.fsPath.toLowerCase()
        );
        if (existing) {
          return existing;
        }
        let diskText = '';
        try {
          diskText = readFileSync(uri.fsPath, 'utf8');
        } catch {
          diskText = '';
        }
        return makeMockDocument(uri, diskText, { isDirty: false });
      },
    },
    window: {
      get activeTextEditor() {
        return vscodeState.activeTextEditor;
      },
      showInformationMessage: async (msg: string) => {
        vscodeState.infoMessages.push(msg);
        return undefined;
      },
      showWarningMessage: async (msg: string) => {
        vscodeState.warnMessages.push(msg);
        return undefined;
      },
      showErrorMessage: async (msg: string) => {
        vscodeState.errorMessages.push(msg);
        return undefined;
      },
      showInputBox: async () => 'Test Label',
    },
    commands: {
      registerCommand: (id: string, cb: (...args: unknown[]) => unknown) => {
        vscodeState.registeredCommands.set(id, cb);
        return { dispose: () => vscodeState.registeredCommands.delete(id) };
      },
    },
  };
});

import * as vscode from 'vscode';
import { UNKNOWN_ID_DIAGNOSTIC_CODE } from '../src/core/diagnosticsEngine.js';
import {
  INTERNAL_CMD_ADD_SPTID,
  INTERNAL_CMD_IGNORE_WATCH,
  registerQuickFixCommands,
  SptCodeActionProvider,
} from '../src/vscode/codeActionProvider.js';
import type { IndexClient } from '../src/vscode/indexClient.js';
import { getActiveConfigResource } from '../src/vscode/settings.js';
import {
  applySafeWorkspaceJsoncEdit,
  resolveDocumentScanExt,
} from '../src/vscode/vscodeUtils.js';
import type { WorkspaceContext } from '../src/vscode/workspaceContext.js';

const makeTempDir = createTempDirTracker();

describe('VS Code save integrity & multi-root SPT folder fallback', () => {
  beforeEach(() => {
    vscodeState.workspaceFolders = [];
    vscodeState.textDocuments = [];
    vscodeState.activeTextEditor = undefined;
    vscodeState.isTrusted = true;
    vscodeState.folderDataSources.clear();
    vscodeState.workspaceDataSource = undefined;
    vscodeState.applyEditResult = true;
    vscodeState.saveResult = true;
    vscodeState.registeredCommands.clear();
    vscodeState.infoMessages.length = 0;
    vscodeState.warnMessages.length = 0;
    vscodeState.errorMessages.length = 0;
    vscodeState.appliedEdits.length = 0;
  });

  it('returns status failed in applySafeWorkspaceJsoncEdit whenever doc.save() returns false', async () => {
    const ws = makeTempDir('spt-save-integrity-');
    const newFile = join(ws, '.sptids.jsonc');

    // 1. Newly created file where doc.save() returns false -> failed
    vscodeState.saveResult = false;
    const createFail = await applySafeWorkspaceJsoncEdit(newFile, ws, () => '{"schemaVersion": 1}\n');
    expect(createFail).toEqual({ status: 'failed' });

    // 2. Newly created file where doc.save() returns true -> applied
    vscodeState.saveResult = true;
    const createOk = await applySafeWorkspaceJsoncEdit(newFile, ws, () => '{"schemaVersion": 1}\n');
    expect(createOk.status).toBe('applied');

    // 3. Existing clean file where doc.save() returns false -> failed
    const existingFile = join(ws, 'mod.watch.jsonc');
    writeFileSync(existingFile, '{"schemaVersion": 2}\n', 'utf8');
    vscodeState.saveResult = false;
    const updateFail = await applySafeWorkspaceJsoncEdit(
      existingFile,
      ws,
      () => '{"schemaVersion": 2, "ignoredIds": []}\n'
    );
    expect(updateFail).toEqual({ status: 'failed' });

    // 4. Existing dirty buffer -> skips doc.save() and succeeds even when saveResult is false
    let saveCalled = false;
    vscodeState.textDocuments.push(
      makeMockDocument(makeUri('file', existingFile), '{"schemaVersion": 2}\n', {
        isDirty: true,
        save: async () => {
          saveCalled = true;
          return false;
        },
      })
    );
    const dirtyOk = await applySafeWorkspaceJsoncEdit(
      existingFile,
      ws,
      () => '{"schemaVersion": 2, "watchedIds": []}\n'
    );
    expect(dirtyOk.status).toBe('applied');
    expect(saveCalled).toBe(false);
  });

  it('guards resolveDocumentScanExt against Object.prototype languageId values', () => {
    const doc = makeMockDocument(makeUri('untitled', 'Untitled-1'), '', {
      languageId: 'constructor',
    });
    expect(resolveDocumentScanExt(doc as unknown as vscode.TextDocument)).toBe('.jsonc');
  });

  it('falls back to workspaceContext.getSptWorkspaceFolders()[0] in multi-root workspaces for watch-profile gating and Quick Fix targets', async () => {
    const root = makeTempDir('spt-multiroot-');
    const nonSptFolder = join(root, '01_non_spt');
    const sptFolder = join(root, '02_spt_mod');
    mkdirSync(nonSptFolder, { recursive: true });
    mkdirSync(sptFolder, { recursive: true });

    const sptWatchFile = join(sptFolder, 'mod.watch.jsonc');
    writeFileSync(sptWatchFile, '{"schemaVersion": 2, "scanDirs": ["."]}\n', 'utf8');

    vscodeState.workspaceFolders = [
      { uri: makeUri('file', nonSptFolder), name: 'non_spt', index: 0 },
      { uri: makeUri('file', sptFolder), name: 'spt_mod', index: 1 },
    ];

    const unknownId = 'deadbeefdeadbeefdeadbeef';
    const vanillaId = '100000000000000000000002';
    const vanillaEntity: CompactEntity = {
      id: vanillaId,
      kind: 'item',
      name: 'Test Carbines Mk1',
    };

    const refreshSpy = vi.fn(async () => {});
    const mockContext = {
      getSptWorkspaceFolders: () => [sptFolder],
      getLoadedWatchProfileFiles: () => [sptWatchFile],
      getLoadedSptIdsFiles: () => [],
      getCustomEntity: () => undefined,
      getWatchedIds: () => new Set<string>(),
      getWatchedParents: () => new Set<string>(),
      refresh: refreshSpy,
    } as unknown as WorkspaceContext;

    const mockClient = {
      getIndex: () => ({
        get: (id: string) => (id === vanillaId ? vanillaEntity : undefined),
      }),
    } as unknown as IndexClient;

    const provider = new SptCodeActionProvider(mockClient, mockContext);

    // 1. Untitled doc (no workspace folder match) MUST fall back to sptFolder (folder 1), not nonSptFolder (folder 0)
    const untitledDoc = makeMockDocument(
      makeUri('untitled', 'Untitled-1'),
      `"${unknownId}"\n"${vanillaId}"\n`
    );
    const diagRange = new vscode.Range(new vscode.Position(0, 1), new vscode.Position(0, 25));
    const quickFixes = provider.provideCodeActions(
      untitledDoc as unknown as vscode.TextDocument,
      diagRange,
      {
        diagnostics: [{ code: UNKNOWN_ID_DIAGNOSTIC_CODE, range: diagRange }],
        only: vscode.CodeActionKind.QuickFix,
      } as unknown as vscode.CodeActionContext
    );
    expect(quickFixes.some((a) => a.title.includes('Ignore') && a.title.includes('mod.watch.jsonc'))).toBe(
      true
    );

    const refactorRange = new vscode.Range(new vscode.Position(1, 5), new vscode.Position(1, 5));
    const refactors = provider.provideCodeActions(
      untitledDoc as unknown as vscode.TextDocument,
      refactorRange,
      {
        diagnostics: [],
        only: vscode.CodeActionKind.Refactor,
      } as unknown as vscode.CodeActionContext
    );
    expect(refactors.some((a) => a.title.includes('watchedIds'))).toBe(true);

    // 2. File inside nonSptFolder (folder 0) MUST stay scoped to folder 0 (no watch profile there)
    const nonSptFile = join(nonSptFolder, 'notes.jsonc');
    const nonSptDoc = makeMockDocument(makeUri('file', nonSptFile), `"${unknownId}"\n`);
    const nonSptQuickFixes = provider.provideCodeActions(
      nonSptDoc as unknown as vscode.TextDocument,
      diagRange,
      {
        diagnostics: [{ code: UNKNOWN_ID_DIAGNOSTIC_CODE, range: diagRange }],
        only: vscode.CodeActionKind.QuickFix,
      } as unknown as vscode.CodeActionContext
    );
    expect(nonSptQuickFixes.some((a) => a.title.includes('mod.watch.jsonc'))).toBe(false);

    // 3. Quick Fix commands on untitled doc target sptFolder (folder 1), NOT nonSptFolder (folder 0)
    registerQuickFixCommands(mockContext);
    const addCmd = vscodeState.registeredCommands.get(INTERNAL_CMD_ADD_SPTID);
    const ignoreCmd = vscodeState.registeredCommands.get(INTERNAL_CMD_IGNORE_WATCH);
    expect(addCmd).toBeDefined();
    expect(ignoreCmd).toBeDefined();

    await addCmd!(untitledDoc.uri, unknownId, { label: 'Multi-root Item' });
    expect(vscodeState.appliedEdits.some((e) => e.fsPath === join(sptFolder, '.sptids.jsonc'))).toBe(
      true
    );
    expect(vscodeState.appliedEdits.some((e) => e.fsPath.startsWith(nonSptFolder))).toBe(false);
    expect(refreshSpy).toHaveBeenCalledTimes(1);

    vscodeState.appliedEdits.length = 0;
    await ignoreCmd!(untitledDoc.uri, unknownId);
    expect(vscodeState.appliedEdits.some((e) => e.fsPath === sptWatchFile)).toBe(true);
    expect(refreshSpy).toHaveBeenCalledTimes(2);

    // 4. When doc.save() returns false, Quick Fix reports error and skips refresh/success toast
    vscodeState.saveResult = false;
    vscodeState.infoMessages.length = 0;
    vscodeState.errorMessages.length = 0;
    await ignoreCmd!(untitledDoc.uri, unknownId);
    expect(refreshSpy).toHaveBeenCalledTimes(2);
    expect(vscodeState.infoMessages).toEqual([]);
    expect(vscodeState.errorMessages.some((m) => /Failed to save/i.test(m))).toBe(true);
  });

  it('prefers an SPT workspace folder in getActiveConfigResource when no active editor folder matches', () => {
    const root = makeTempDir('spt-config-res-');
    const nonSptFolder = join(root, '01_non_spt');
    const sptFolder = join(root, '02_spt_mod');
    mkdirSync(nonSptFolder, { recursive: true });
    mkdirSync(sptFolder, { recursive: true });

    const nonSptUri = makeUri('file', nonSptFolder);
    const sptUri = makeUri('file', sptFolder);
    vscodeState.workspaceFolders = [
      { uri: nonSptUri, name: 'non_spt', index: 0 },
      { uri: sptUri, name: 'spt_mod', index: 1 },
    ];

    // 1. Neither folder is SPT -> falls back to folder 0
    expect(getActiveConfigResource()?.fsPath).toBe(nonSptFolder);

    // 2. Folder 1 has folder-scoped dataSource (trusted) -> prefers folder 1
    vscodeState.folderDataSources.set(resolve(sptFolder).toLowerCase(), 'C:\\SPT\\SPT_Data');
    expect(getActiveConfigResource()?.fsPath).toBe(sptFolder);

    // 3. Untrusted workspace ignores folder-scoped dataSource, still prefers disk SPT signal (.sptids.jsonc)
    vscodeState.isTrusted = false;
    expect(getActiveConfigResource()?.fsPath).toBe(nonSptFolder);
    writeFileSync(join(sptFolder, '.sptids.jsonc'), '{"schemaVersion": 1}\n', 'utf8');
    expect(getActiveConfigResource()?.fsPath).toBe(sptFolder);

    // 4. Shared workspace-level dataSource does not make folder 0 override SPT folder 1
    vscodeState.isTrusted = true;
    vscodeState.folderDataSources.clear();
    vscodeState.workspaceDataSource = 'C:\\SPT\\SPT_Data';
    expect(getActiveConfigResource()?.fsPath).toBe(sptFolder);

    // 5. Active editor inside folder 0 still wins over SPT fallback
    vscodeState.activeTextEditor = {
      document: makeMockDocument(makeUri('file', join(nonSptFolder, 'readme.md')), '# hi'),
    };
    expect(getActiveConfigResource()?.fsPath).toBe(nonSptFolder);
  });
});
