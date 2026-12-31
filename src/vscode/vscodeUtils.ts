import { lstatSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import * as vscode from 'vscode';
import { extractMongoIdAtColumn, getDisplayableShortName } from '../core/compactIndex.js';
import {
  hasUncOrDeviceTarget,
  isPathContainedInRoot,
  normalizePathKey,
  readUtf8FileCapped,
} from '../core/fsSecurity.js';
import { PLAIN_TEXT_LANGUAGE_IDS } from '../core/inlineLabelsCore.js';
import { RAW_ENTITY_SCHEME } from '../core/rawEntityExtractor.js';
import { DEFAULT_SEARCH_LIMIT, searchEntities, type SearchResult } from '../core/search.js';
import { isSptIdsFilename, MAX_SPTIDS_FILE_BYTES } from '../core/sptidsLoader.js';
import type { CompactEntity } from '../core/types.js';
import { isWatchProfileFilename } from '../core/watchProfile.js';
import type { WorkspaceContext } from './workspaceContext.js';

const MAX_JSONC_EDIT_BYTES = 2 * 1024 * 1024;

const LANGUAGE_ID_TO_EXT: ReadonlyMap<string, string> = new Map([
  ['csharp', '.cs'],
  ['typescript', '.ts'],
  ['javascript', '.js'],
  ['json', '.json'],
  ['jsonc', '.jsonc'],
  ['yaml', '.yaml'],
  ['xml', '.xml'],
  ['ini', '.cfg'],
  ['properties', '.cfg'],
  ['toml', '.toml'],
  ['markdown', '.md'],
  ['log', '.log'],
  ['plaintext', '.txt'],
]);

export function normalizeFsPrefix(fsPath: string): string {
  const norm = fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function resolveDocumentScanExt(doc: vscode.TextDocument): string {
  if (doc.uri.scheme === RAW_ENTITY_SCHEME) {
    return '.jsonc';
  }
  if (doc.uri.scheme === 'file') {
    return extname(doc.uri.fsPath);
  }
  const lowerLang = doc.languageId.toLowerCase();
  if (PLAIN_TEXT_LANGUAGE_IDS.has(lowerLang)) {
    return LANGUAGE_ID_TO_EXT.get(lowerLang) ?? '.txt';
  }
  return LANGUAGE_ID_TO_EXT.get(lowerLang) ?? '.jsonc';
}

export function getCursorMongoId(editor?: vscode.TextEditor): string | null {
  const active = editor ?? vscode.window.activeTextEditor;
  if (!active) {
    return null;
  }
  const pos = active.selection.active;
  const token = extractMongoIdAtColumn(active.document.lineAt(pos.line).text, pos.character);
  return token?.id ?? null;
}

export function formatEntityPickLabel(entity: CompactEntity): string {
  const shortName = getDisplayableShortName(entity);
  return shortName ? `${entity.name} (${shortName})` : entity.name;
}

export async function openFileSafely(
  filePath: string,
  options: {
    selection?: vscode.Range;
    preview?: boolean;
    preserveFocus?: boolean;
    offerReload?: boolean;
  } = {}
): Promise<vscode.Uri | undefined> {
  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    const showOpts: vscode.TextDocumentShowOptions = {};
    if (options.selection !== undefined) {
      showOpts.selection = options.selection;
    }
    if (options.preview !== undefined) {
      showOpts.preview = options.preview;
    }
    if (options.preserveFocus !== undefined) {
      showOpts.preserveFocus = options.preserveFocus;
    }
    await vscode.window.showTextDocument(doc, showOpts);
    return doc.uri;
  } catch {
    const displayPath = vscode.workspace.asRelativePath(filePath, true);
    const msg = `SPT ID Lens: Could not open "${displayPath}" (the file may have been moved or deleted).`;
    if (options.offerReload) {
      void vscode.window.showWarningMessage(msg, 'Reload Database').then((choice) => {
        if (choice === 'Reload Database') {
          void vscode.commands.executeCommand('sptIdLens.reloadDatabase');
        }
      });
    } else {
      void vscode.window.showWarningMessage(msg);
    }
    return undefined;
  }
}

export function requireWorkspaceTrust(
  message: string,
  options: {
    output?: vscode.OutputChannel;
    outputMessage?: string;
    severity?: 'warning' | 'info';
  } = {}
): boolean {
  if (vscode.workspace.isTrusted) {
    return true;
  }
  if (options.output && options.outputMessage) {
    options.output.appendLine(options.outputMessage);
  }
  const showMessage =
    options.severity === 'info'
      ? vscode.window.showInformationMessage
      : vscode.window.showWarningMessage;
  void showMessage(message, 'Manage Workspace Trust').then((choice) => {
    if (choice === 'Manage Workspace Trust') {
      void vscode.commands.executeCommand('workbench.trust.manage');
    }
  });
  return false;
}

/**
 * Collects in-memory text buffers ONLY for open `.sptids*` and `mod.watch.jsonc` files,
 * avoiding copying unrelated open source editors on every workspace context refresh.
 */
export function collectOpenConfigOverrides(): Map<string, string> {
  const overrides = new Map<string, string>();
  for (const doc of vscode.workspace.textDocuments) {
    if (doc.uri.scheme !== 'file') {
      continue;
    }
    const fsPath = doc.uri.fsPath;
    const isSptIds = isSptIdsFilename(fsPath);
    const isWatchProfile = !isSptIds && isWatchProfileFilename(fsPath);
    if (!isSptIds && !isWatchProfile) {
      continue;
    }
    const maxBytes = isSptIds ? MAX_SPTIDS_FILE_BYTES : MAX_JSONC_EDIT_BYTES;
    const text = doc.getText();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      continue;
    }
    overrides.set(normalizePathKey(fsPath), text);
  }
  return overrides;
}

export function collectLoadedSptIdsFiles(workspaceContext: WorkspaceContext): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const add = (filePath: string): void => {
    const key = normalizePathKey(filePath);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(filePath);
    }
  };
  for (const f of workspaceContext.getLoadedSptIdsFiles()) {
    add(f);
  }
  for (const f of workspaceContext.getLoadedExternalModFiles()) {
    if (isSptIdsFilename(f)) {
      add(f);
    }
  }
  return result;
}

export async function runOpenCustomIds(
  workspaceContext: WorkspaceContext
): Promise<vscode.Uri | undefined> {
  const files = collectLoadedSptIdsFiles(workspaceContext);
  if (files.length === 0) {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      'sptIdLens.extraIdFiles'
    );
    return undefined;
  }
  if (files.length === 1) {
    return openFileSafely(files[0]!, { preview: false, offerReload: true });
  }

  interface CustomIdFilePick extends vscode.QuickPickItem {
    filePath?: string;
    openSettings?: boolean;
  }

  const items: CustomIdFilePick[] = files.map((filePath) => ({
    label: `$(json) ${vscode.workspace.asRelativePath(filePath, true)}`,
    detail: filePath,
    filePath,
  }));
  items.push(
    { label: '', kind: vscode.QuickPickItemKind.Separator },
    {
      label: '$(gear) Configure sptIdLens.extraIdFiles...',
      description: 'Open Settings',
      openSettings: true,
    }
  );

  const picked = await vscode.window.showQuickPick(items, {
    title: 'SPT ID Lens: Open Loaded .sptids* File',
    placeHolder: 'Pick a loaded .sptids* file to open',
  });
  if (!picked) {
    return undefined;
  }
  if (picked.openSettings) {
    await vscode.commands.executeCommand(
      'workbench.action.openSettings',
      'sptIdLens.extraIdFiles'
    );
    return undefined;
  }
  if (picked.filePath) {
    return openFileSafely(picked.filePath, { preview: false, offerReload: true });
  }
  return undefined;
}

export interface InspectedWorkspaceJsoncFile {
  readonly exists: boolean;
  readonly openDoc: vscode.TextDocument | undefined;
  readonly text: string | null;
}

/**
 * Validates that `targetPath` is a non-UNC, non-symlink regular file (or creatable path)
 * contained within `rootDir`, enforcing a byte cap on reads while honoring open dirty buffers.
 */
export function inspectSafeWorkspaceJsoncFile(
  targetPath: string,
  rootDir: string,
  options: { maxBytes?: number } = {}
): InspectedWorkspaceJsoncFile {
  const maxBytes = options.maxBytes ?? MAX_JSONC_EDIT_BYTES;
  if (hasUncOrDeviceTarget(targetPath) || hasUncOrDeviceTarget(rootDir)) {
    throw new Error(`Refused to access UNC or device path "${targetPath}".`);
  }
  const resolvedTarget = resolve(targetPath);

  let exists = false;
  try {
    const st = lstatSync(resolvedTarget);
    if (st.isSymbolicLink() || !st.isFile() || !isPathContainedInRoot(resolvedTarget, rootDir)) {
      throw new Error(
        `Refused to modify "${resolvedTarget}" (must be a regular non-symlink file inside the workspace).`
      );
    }
    exists = true;
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : undefined;
    if (code !== 'ENOENT') {
      throw err;
    }
    if (!isPathContainedInRoot(dirname(resolvedTarget), rootDir)) {
      throw new Error(`Refused to create "${resolvedTarget}" outside the workspace folder.`);
    }
  }

  const targetKey = normalizePathKey(resolvedTarget);
  const openDoc = vscode.workspace.textDocuments.find(
    (d) => d.uri.scheme === 'file' && normalizePathKey(d.uri.fsPath) === targetKey
  );

  let text: string | null = null;
  if (openDoc) {
    const openText = openDoc.getText();
    if (Buffer.byteLength(openText, 'utf8') > maxBytes) {
      throw new Error(
        `Refused to modify "${resolvedTarget}" (exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit).`
      );
    }
    text = openText;
  } else if (exists) {
    text = readUtf8FileCapped(resolvedTarget, maxBytes);
    if (text === null) {
      throw new Error(
        `Cannot read "${resolvedTarget}" (unreadable, symlink, or exceeds ${(maxBytes / (1024 * 1024)).toFixed(0)} MB limit).`
      );
    }
  }

  return { exists, openDoc, text };
}

export type WorkspaceJsoncEditResult =
  | { readonly status: 'applied'; readonly doc: vscode.TextDocument }
  | { readonly status: 'unchanged' }
  | { readonly status: 'failed' };

/**
 * Applies a comment-safe text transformation through VS Code's WorkspaceEdit API with consistent
 * UNC/symlink/containment/size-cap guards and `!wasDirty` save preservation.
 */
export async function applySafeWorkspaceJsoncEdit(
  targetPath: string,
  rootDir: string,
  transform: (existingText: string | null) => string | null,
  options: { maxBytes?: number } = {}
): Promise<WorkspaceJsoncEditResult> {
  const inspected = inspectSafeWorkspaceJsoncFile(targetPath, rootDir, options);
  const updatedText = transform(inspected.text);
  if (updatedText === null || (inspected.exists && updatedText === inspected.text)) {
    return { status: 'unchanged' };
  }

  const targetUri = vscode.Uri.file(resolve(targetPath));

  if (!inspected.exists && !inspected.openDoc) {
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(targetUri, { ignoreIfExists: true });
    edit.insert(targetUri, new vscode.Position(0, 0), updatedText);
    const applied = await vscode.workspace.applyEdit(edit);
    if (!applied) {
      return { status: 'failed' };
    }
    const doc = await vscode.workspace.openTextDocument(targetUri);
    const saved = await doc.save();
    if (!saved) {
      return { status: 'failed' };
    }
    return { status: 'applied', doc };
  }

  const doc = inspected.openDoc ?? (await vscode.workspace.openTextDocument(targetUri));
  const wasDirty = doc.isDirty;
  const lastLine = Math.max(0, doc.lineCount - 1);
  const fullRange = new vscode.Range(
    new vscode.Position(0, 0),
    doc.lineAt(lastLine).range.end
  );
  const edit = new vscode.WorkspaceEdit();
  if (!inspected.exists) {
    edit.createFile(targetUri, { ignoreIfExists: true });
  }
  edit.replace(targetUri, fullRange, updatedText);
  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    return { status: 'failed' };
  }
  if (!wasDirty) {
    const saved = await doc.save();
    if (!saved) {
      return { status: 'failed' };
    }
  }
  return { status: 'applied', doc };
}

export interface EntitySearchQuickPickItem extends vscode.QuickPickItem {
  entity?: CompactEntity;
  isHint?: boolean;
}

export interface EntitySearchQuickPickOptions<TItem extends EntitySearchQuickPickItem> {
  allEntities: readonly CompactEntity[];
  parentChildrenMap: ReadonlyMap<string, readonly CompactEntity[]>;
  title: string;
  formatTitle?: (result: SearchResult) => string;
  placeholder: string;
  emptyDescription: string;
  initialValue?: string;
  mapEntity: (entity: CompactEntity) => TItem;
  onAccept?: (item: TItem) => void | Promise<void>;
  onTriggerItemButton?: (event: vscode.QuickPickItemButtonEvent<TItem>) => void | Promise<void>;
}

/**
 * Shared live-filtering entity QuickPick used by Quick Search and Open Raw SPT JSON.
 */
export function showEntitySearchQuickPick<TItem extends EntitySearchQuickPickItem>(
  options: EntitySearchQuickPickOptions<TItem>
): Promise<TItem | null> {
  return new Promise<TItem | null>((resolvePick) => {
    const qp = vscode.window.createQuickPick<TItem | EntitySearchQuickPickItem>();
    qp.title = options.title;
    qp.placeholder = options.placeholder;
    qp.canSelectMany = false;
    qp.matchOnDescription = false;
    qp.matchOnDetail = false;
    if (options.initialValue) {
      qp.value = options.initialValue;
    }

    const updateItems = (query: string): void => {
      const res = searchEntities(options.allEntities, query, {
        limit: DEFAULT_SEARCH_LIMIT,
        parentChildrenMap: options.parentChildrenMap,
      });
      if (options.formatTitle) {
        qp.title = options.formatTitle(res);
      }
      if (res.hits.length === 0) {
        qp.items = [
          {
            label: '$(info) No matching SPT entities',
            description: options.emptyDescription,
            alwaysShow: true,
            isHint: true,
          },
        ];
        return;
      }
      qp.items = res.hits.map((entity) => options.mapEntity(entity));
    };

    updateItems(options.initialValue ?? '');

    const disposables: vscode.Disposable[] = [];
    let settled = false;
    const finish = (chosen: TItem | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      for (const d of disposables) {
        d.dispose();
      }
      qp.dispose();
      resolvePick(chosen);
    };

    const isEntityItem = (item: TItem | EntitySearchQuickPickItem | undefined): item is TItem =>
      Boolean(item && !item.isHint && item.entity);

    disposables.push(
      qp.onDidChangeValue((value) => {
        updateItems(value);
      }),
      qp.onDidAccept(() => {
        const selected = qp.selectedItems[0];
        if (!isEntityItem(selected)) {
          return;
        }
        finish(selected);
        if (options.onAccept) {
          void options.onAccept(selected);
        }
      }),
      qp.onDidTriggerItemButton((event) => {
        if (!options.onTriggerItemButton || !isEntityItem(event.item)) {
          return;
        }
        finish(null);
        void options.onTriggerItemButton({
          button: event.button,
          item: event.item,
        });
      }),
      qp.onDidHide(() => {
        finish(null);
      })
    );

    qp.show();
  });
}
