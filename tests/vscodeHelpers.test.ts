import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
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
  globalDataSource: string | undefined;
  applyEditResult: boolean;
  saveResult: boolean;
  registeredCommands: Map<string, (...args: unknown[]) => unknown>;
  infoMessages: string[];
  warnMessages: string[];
  errorMessages: string[];
  quickPickSelector?: (items: readonly { label: string }[]) => unknown;
  lastQuickPickItems: readonly { label: string; description?: string }[];
  lastOpenDialogOptions: { defaultUri?: MockUri; title?: string } | undefined;
  openDialogResult: MockUri[] | undefined;
  appliedEdits: Array<{ kind: 'create' | 'insert' | 'replace'; fsPath: string; text?: string }>;
}

const vscodeState: MockVscodeState = {
  workspaceFolders: [],
  textDocuments: [],
  activeTextEditor: undefined,
  isTrusted: true,
  folderDataSources: new Map(),
  workspaceDataSource: undefined,
  globalDataSource: undefined,
  applyEditResult: true,
  saveResult: true,
  registeredCommands: new Map(),
  infoMessages: [],
  warnMessages: [],
  errorMessages: [],
  quickPickSelector: undefined,
  lastQuickPickItems: [],
  lastOpenDialogOptions: undefined,
  openDialogResult: undefined,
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
  class ThemeIcon {
    public constructor(public readonly id: string) {}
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
    ThemeIcon,
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    QuickPickItemKind: { Separator: -1, Default: 0 },
    ProgressLocation: { Notification: 15 },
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
      getConfiguration: (_section?: string, resource?: MockUri) => {
        const folderKey = resource ? resolve(resource.fsPath).toLowerCase() : undefined;
        return {
          inspect: (key: string) => {
            if (key !== 'dataSource') {
              return undefined;
            }
            return {
              workspaceFolderValue: folderKey ? vscodeState.folderDataSources.get(folderKey) : undefined,
              workspaceValue: vscodeState.workspaceDataSource,
              globalValue: vscodeState.globalDataSource,
            };
          },
          get: <T>(key: string, defaultValue?: T) => {
            if (key === 'dataSource') {
              const folderVal = folderKey ? vscodeState.folderDataSources.get(folderKey) : undefined;
              const effective = folderVal ?? vscodeState.workspaceDataSource ?? vscodeState.globalDataSource;
              return (effective ?? defaultValue) as T;
            }
            return defaultValue;
          },
          update: async () => {},
        };
      },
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
      withProgress: async <T>(_opts: unknown, task: () => Promise<T>) => task(),
      showQuickPick: async <T extends { label: string; description?: string }>(
        items: readonly T[]
      ) => {
        vscodeState.lastQuickPickItems = items;
        return vscodeState.quickPickSelector
          ? (vscodeState.quickPickSelector(items) as T | undefined)
          : undefined;
      },
      createQuickPick: <T extends { label: string }>() => {
        let acceptCb: (() => void) | undefined;
        let hideCb: (() => void) | undefined;
        const qp = {
          title: '',
          placeholder: '',
          items: [] as readonly T[],
          selectedItems: [] as readonly T[],
          matchOnDescription: false,
          matchOnDetail: false,
          onDidAccept: (cb: () => void) => {
            acceptCb = cb;
            return { dispose: () => {} };
          },
          onDidTriggerItemButton: () => ({ dispose: () => {} }),
          onDidHide: (cb: () => void) => {
            hideCb = cb;
            return { dispose: () => {} };
          },
          show: () => {
            vscodeState.lastQuickPickItems = qp.items;
            const chosen = vscodeState.quickPickSelector?.(qp.items) as T | undefined;
            if (chosen) {
              qp.selectedItems = [chosen];
              acceptCb?.();
            } else {
              hideCb?.();
            }
          },
          dispose: () => {},
        };
        return qp;
      },
      showOpenDialog: async (options?: { defaultUri?: MockUri; title?: string }) => {
        vscodeState.lastOpenDialogOptions = options;
        return vscodeState.openDialogResult;
      },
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
import {
  resolveSafeBrowseDefaultUri,
  runSelectDataSource,
} from '../src/vscode/dataSourceCommands.js';
import { runExportSptIdsFromMod } from '../src/vscode/exportSptIds.js';
import type { IndexClient } from '../src/vscode/indexClient.js';
import { getActiveConfigResource } from '../src/vscode/settings.js';
import {
  applySafeWorkspaceJsoncEdit,
  collectOpenConfigOverrides,
  resolveDocumentScanExt,
} from '../src/vscode/vscodeUtils.js';
import { normalizePathKey } from '../src/core/fsSecurity.js';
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
    vscodeState.globalDataSource = undefined;
    vscodeState.applyEditResult = true;
    vscodeState.saveResult = true;
    vscodeState.registeredCommands.clear();
    vscodeState.infoMessages.length = 0;
    vscodeState.warnMessages.length = 0;
    vscodeState.errorMessages.length = 0;
    vscodeState.quickPickSelector = undefined;
    vscodeState.lastQuickPickItems = [];
    vscodeState.lastOpenDialogOptions = undefined;
    vscodeState.openDialogResult = undefined;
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

  it('routes runExportSptIdsFromMod through installedModsDir (3,000-file / 100-mod budget), resolves vanilla clone parentId, and surfaces scan warnings', async () => {
    const root = makeTempDir('spt-export-installed-');
    const sptRoot = join(root, 'SPT_Runtime');
    const dataDir = join(sptRoot, 'SPT_Data');
    const modsDir = join(sptRoot, 'user', 'mods');
    const wsDir = join(root, 'my_workspace');
    mkdirSync(join(dataDir, 'database'), { recursive: true });
    mkdirSync(modsDir, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    vscodeState.workspaceFolders = [{ uri: makeUri('file', wsDir), name: 'my_workspace', index: 0 }];

    const vanillaNodeId = '5447b5f14bdc2d61278b4567';
    const vanillaM4Id = '5447a9cd4bdc2dbd208b4567';
    const customId = '699100000000000000000001';

    const vanillaMap = new Map<string, CompactEntity>([
      [vanillaNodeId, { id: vanillaNodeId, kind: 'node', name: 'Assault rifle', source: 'vanilla' }],
      [
        vanillaM4Id,
        { id: vanillaM4Id, kind: 'item', name: 'Colt M4A1', parentId: vanillaNodeId, source: 'vanilla' },
      ],
    ]);

    const indexCalls: Array<{
      extraIdFiles: readonly string[];
      installedModsDir: string | null | undefined;
    }> = [];
    let nextWarnings: string[] = [];

    const mockClient = {
      getIndex: () => ({
        summary: {
          source: { kind: 'spt-data', rootPath: dataDir },
        },
        hasCatalogId: (id: string) => vanillaMap.has(id),
        get: (id: string) => vanillaMap.get(id),
      }),
      indexExternalMods: async (
        extraIdFiles: readonly string[],
        installedModsDir: string | null | undefined
      ) => {
        indexCalls.push({ extraIdFiles, installedModsDir });
        return {
          entities: new Map<string, CompactEntity>([
            [
              customId,
              {
                id: customId,
                kind: 'item',
                name: 'Installed Mod Rifle',
                shortName: 'IMR',
                source: 'sptids',
                meta: { 'Cloned From': vanillaM4Id },
              },
            ],
          ]),
          locations: new Map(),
          filesLoaded: [],
          warnings: nextWarnings,
          elapsedMs: 1,
        };
      },
    } as unknown as IndexClient;

    const refreshSpy = vi.fn(async () => {});
    const mockContext = {
      refresh: refreshSpy,
    } as unknown as WorkspaceContext;
    const outputLines: string[] = [];
    const mockOutput = {
      appendLine: (line: string) => outputLines.push(line),
      show: vi.fn(),
    } as unknown as vscode.OutputChannel;

    // 1. Explicit installedModsDir writes to workspace targetPath and resolves vanilla parentId via itemTplToClone
    const wsTarget = join(wsDir, '.sptids.jsonc');
    const res1 = await runExportSptIdsFromMod(mockClient, mockContext, mockOutput, {
      installedModsDir: modsDir,
      targetPath: wsTarget,
    });
    expect(res1).toMatchObject({
      targetPath: wsTarget,
      addedCount: 1,
      updatedCount: 0,
      warnings: [],
    });
    expect(indexCalls[0]).toEqual({ extraIdFiles: [], installedModsDir: modsDir });
    const insertOp = vscodeState.appliedEdits.find(
      (e) => e.kind === 'insert' && e.fsPath === wsTarget
    );
    expect(insertOp?.text).toContain(`"parentId": "${vanillaNodeId}"`);

    // 2. Passing user/mods via modDir auto-routes through installedModsDir (NOT extraIdFiles 1,500-file cap)
    //    and surfaces scan truncation warnings via showWarningMessage
    nextWarnings = [`Truncated installed mods scan in ${modsDir}: reached 3000-file total limit.`];
    vscodeState.warnMessages.length = 0;
    const res2 = await runExportSptIdsFromMod(mockClient, mockContext, mockOutput, {
      modDir: modsDir,
    });
    expect(res2?.targetPath).toBe(join(modsDir, '.sptids.jsonc'));
    expect(res2?.warnings).toEqual(nextWarnings);
    expect(indexCalls[1]).toEqual({ extraIdFiles: [], installedModsDir: modsDir });
    expect(vscodeState.warnMessages.some((m) => m.includes('1 scan warning(s)'))).toBe(true);
    expect(outputLines.some((l) => l.includes('3000-file total limit'))).toBe(true);

    // 3. Interactive QuickPick offers Installed Mods (user/mods/) and routes via installedModsDir
    nextWarnings = [];
    vscodeState.quickPickSelector = (items) =>
      items.find((i) => i.label.includes('Installed Mods (user/mods/)'));
    const res3 = await runExportSptIdsFromMod(mockClient, mockContext, mockOutput);
    expect(res3?.targetPath).toBe(join(modsDir, '.sptids.jsonc'));
    expect(indexCalls[2]).toEqual({ extraIdFiles: [], installedModsDir: modsDir });

    // 4. Arbitrary targetPath outside both installedModsDir and workspace folders is rejected
    const outsideDir = makeTempDir('spt-export-outside-');
    vscodeState.errorMessages.length = 0;
    const res4 = await runExportSptIdsFromMod(mockClient, mockContext, mockOutput, {
      installedModsDir: modsDir,
      targetPath: join(outsideDir, '.sptids.jsonc'),
    });
    expect(res4).toBeNull();
    expect(vscodeState.errorMessages.some((m) => /outside/i.test(m))).toBe(true);
  });

  it('re-exports and Quick Fixes a > 2 MB (~2.4 MB) .sptids.jsonc under the 10 MB cap while keeping mod.watch.jsonc capped at 2 MB', async () => {
    const ws = makeTempDir('spt-big-edit-');
    const existingId = '69c100000000000000000001';
    const exportId = '69c100000000000000000002';
    const quickFixId = '69c100000000000000000003';
    const watchIgnoreId = '69c100000000000000000004';
    const sptidsPath = join(ws, '.sptids.jsonc');
    const watchPath = join(ws, 'mod.watch.jsonc');

    const bigSptIdsText = `{\n  // ${'x'.repeat(2_600_000)}\n  "schemaVersion": 1,\n  "${existingId}": "Existing Pack Entry"\n}\n`;
    const bigWatchText = `{\n  // ${'y'.repeat(2 * 1024 * 1024 + 256)}\n  "schemaVersion": 2,\n  "ignoredIds": []\n}\n`;
    writeFileSync(sptidsPath, bigSptIdsText, 'utf8');
    writeFileSync(watchPath, bigWatchText, 'utf8');

    vscodeState.workspaceFolders = [{ uri: makeUri('file', ws), name: 'big_mod', index: 0 }];

    const refreshSpy = vi.fn(async () => {});
    const mockContext = {
      getSptWorkspaceFolders: () => [ws],
      getLoadedSptIdsFiles: () => [sptidsPath],
      getLoadedWatchProfileFiles: () => [watchPath],
      refresh: refreshSpy,
    } as unknown as WorkspaceContext;

    const mockClient = {
      getIndex: () => undefined,
      indexExternalMods: async () => ({
        entities: new Map<string, CompactEntity>([
          [exportId, { id: exportId, kind: 'item', name: 'New Exported Item', source: 'sptids' }],
        ]),
        locations: new Map(),
        filesLoaded: [],
        warnings: [],
        elapsedMs: 1,
      }),
    } as unknown as IndexClient;

    const mockOutput = {
      appendLine: vi.fn(),
      show: vi.fn(),
    } as unknown as vscode.OutputChannel;

    // 1. Re-export merges cleanly into ~2.4 MB .sptids.jsonc
    const exported = await runExportSptIdsFromMod(mockClient, mockContext, mockOutput, {
      modDir: ws,
      targetPath: sptidsPath,
    });
    expect(exported).toMatchObject({
      targetPath: sptidsPath,
      addedCount: 1,
      updatedCount: 0,
    });
    expect(vscodeState.errorMessages).toEqual([]);
    expect(vscodeState.appliedEdits.some((e) => e.fsPath === sptidsPath && e.text?.includes(exportId))).toBe(
      true
    );

    // 2. Quick Fix adds a new ID cleanly to ~2.4 MB .sptids.jsonc
    vscodeState.appliedEdits.length = 0;
    registerQuickFixCommands(mockContext);
    const addCmd = vscodeState.registeredCommands.get(INTERNAL_CMD_ADD_SPTID);
    const ignoreCmd = vscodeState.registeredCommands.get(INTERNAL_CMD_IGNORE_WATCH);
    const docUri = makeUri('file', join(ws, 'mod.ts'));

    await addCmd!(docUri, quickFixId, { label: 'Quick Fixed Item' });
    expect(vscodeState.errorMessages).toEqual([]);
    expect(
      vscodeState.appliedEdits.some((e) => e.fsPath === sptidsPath && e.text?.includes(quickFixId))
    ).toBe(true);

    // 3. Quick Fix into > 2 MB mod.watch.jsonc is still blocked by the 2 MB cap
    vscodeState.appliedEdits.length = 0;
    await ignoreCmd!(docUri, watchIgnoreId);
    expect(vscodeState.appliedEdits).toEqual([]);
    expect(vscodeState.errorMessages.some((m) => m.includes('2 MB'))).toBe(true);
  });

  it('enforces per-file-type size caps in collectOpenConfigOverrides (10 MB for .sptids*, 2 MB for mod.watch.jsonc)', () => {
    const ws = makeTempDir('spt-open-overrides-cap-');
    const okSptIds = join(ws, '.sptids.jsonc');
    const tooBigSptIds = join(ws, 'sub', '.sptids');
    const okWatch = join(ws, 'mod.watch.jsonc');
    const tooBigWatch = join(ws, 'sub', 'mod.watch.jsonc');

    const spt24Mb = `{"schemaVersion": 1, "pad": "${'a'.repeat(2_600_000)}"}`;
    const sptOver10Mb = `{"schemaVersion": 1, "pad": "${'b'.repeat(10 * 1024 * 1024 + 128)}"}`;
    const watchSmall = '{"schemaVersion": 2}';
    const watchOver2Mb = `{"schemaVersion": 2, "pad": "${'c'.repeat(2 * 1024 * 1024 + 128)}"}`;

    vscodeState.textDocuments = [
      makeMockDocument(makeUri('file', okSptIds), spt24Mb, { isDirty: true }),
      makeMockDocument(makeUri('file', tooBigSptIds), sptOver10Mb, { isDirty: true }),
      makeMockDocument(makeUri('file', okWatch), watchSmall, { isDirty: true }),
      makeMockDocument(makeUri('file', tooBigWatch), watchOver2Mb, { isDirty: true }),
    ];

    const overrides = collectOpenConfigOverrides();
    expect(overrides.has(normalizePathKey(okSptIds))).toBe(true);
    expect(overrides.has(normalizePathKey(tooBigSptIds))).toBe(false);
    expect(overrides.has(normalizePathKey(okWatch))).toBe(true);
    expect(overrides.has(normalizePathKey(tooBigWatch))).toBe(false);
  });

  it('seeds showOpenDialog defaultUri from trusted safe dataSource or its parent while blocking UNC, symlink, and untrusted paths', async () => {
    const root = makeTempDir('spt-default-uri-');
    const snapDir = join(root, 'snapshots');
    const sptDir = join(root, 'SPT_5.0');
    const symlinkTarget = join(root, 'real_target');
    const symlinkDir = join(root, 'link_dir');
    mkdirSync(snapDir, { recursive: true });
    mkdirSync(sptDir, { recursive: true });
    mkdirSync(symlinkTarget, { recursive: true });
    symlinkSync(symlinkTarget, symlinkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const snapFile = join(snapDir, 'spt-5.0.json.gz');
    writeFileSync(snapFile, Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    const missingInSnapDir = join(snapDir, 'deleted.json.gz');

    // 1. Direct safe directory -> seeds that directory
    expect(resolveSafeBrowseDefaultUri(sptDir)?.fsPath).toBe(sptDir);
    // 2. Existing snapshot file -> seeds its parent directory
    expect(resolveSafeBrowseDefaultUri(snapFile)?.fsPath).toBe(snapDir);
    // 3. Missing file inside safe directory -> recovers to parent directory
    expect(resolveSafeBrowseDefaultUri(missingInSnapDir)?.fsPath).toBe(snapDir);
    // 4. UNC/device paths and symlink/junction paths -> never passed as defaultUri
    expect(resolveSafeBrowseDefaultUri('\\\\evil-server\\share\\SPT')).toBeUndefined();
    expect(resolveSafeBrowseDefaultUri(`\\\\?\\${sptDir}`)).toBeUndefined();
    expect(resolveSafeBrowseDefaultUri(symlinkDir)).toBeUndefined();
    expect(resolveSafeBrowseDefaultUri(join(symlinkDir, 'missing.json.gz'))).toBeUndefined();

    // 5. End-to-end runSelectDataSource: trusted workspace passes safe defaultUri; untrusted ignores workspace dataSource
    vscodeState.workspaceFolders = [{ uri: makeUri('file', root), name: 'ws', index: 0 }];
    vscodeState.workspaceDataSource = snapFile;
    vscodeState.quickPickSelector = (items) =>
      items.find((i) => i.label.includes('Browse for .json.gz snapshot'));
    vscodeState.openDialogResult = undefined;

    const mockClient = { setSourceOrigin: vi.fn() } as unknown as IndexClient;
    const mockOutput = { appendLine: vi.fn() } as unknown as vscode.OutputChannel;

    const getDialogDefaultPath = (): string | undefined =>
      vscodeState.lastOpenDialogOptions?.defaultUri?.fsPath;

    await runSelectDataSource(mockClient, mockOutput, []);
    expect(getDialogDefaultPath()).toBe(snapDir);

    // Untrusted workspace with workspace-only dataSource -> defaultUri MUST be undefined
    vscodeState.isTrusted = false;
    vscodeState.lastOpenDialogOptions = undefined;
    await runSelectDataSource(mockClient, mockOutput, []);
    expect(getDialogDefaultPath()).toBeUndefined();

    // Untrusted workspace with safe Global dataSource -> uses trusted Global parent directory
    vscodeState.globalDataSource = sptDir;
    vscodeState.lastOpenDialogOptions = undefined;
    await runSelectDataSource(mockClient, mockOutput, []);
    expect(getDialogDefaultPath()).toBe(sptDir);

    // Trusted workspace with UNC dataSource -> defaultUri MUST be undefined
    vscodeState.isTrusted = true;
    vscodeState.workspaceDataSource = '\\\\evil-server\\share\\SPT';
    vscodeState.lastOpenDialogOptions = undefined;
    await runSelectDataSource(mockClient, mockOutput, []);
    expect(getDialogDefaultPath()).toBeUndefined();
  });
});
