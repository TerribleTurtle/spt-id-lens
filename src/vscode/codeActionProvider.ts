import { lstatSync } from 'node:fs';
import { basename, dirname, extname, resolve } from 'node:path';
import * as vscode from 'vscode';
import { buildInlineCommentAnnotation } from '../core/annotateSelection.js';
import { extractMongoIdAtColumn } from '../core/compactIndex.js';
import {
  UNKNOWN_ID_DIAGNOSTIC_CODE,
  VANILLA_SHADOW_DIAGNOSTIC_CODE,
} from '../core/diagnosticsEngine.js';
import { isPathContainedInRoot } from '../core/fsSecurity.js';
import { stripCommentsPreservingPositions } from '../core/scanner.js';
import { resolveTargetSptIdsFile, upsertSptIdsEntry } from '../core/sptidsLoader.js';
import {
  addIgnoredIdToWatchProfile,
  addWatchedTargetToWatchProfile,
  resolveTargetWatchProfileFile,
  WATCH_PROFILE_FILENAME,
  type WatchProfileTargetArray,
} from '../core/watchProfile.js';
import { CMD_OPEN_RAW_JSON } from './commands.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

export const INTERNAL_CMD_ADD_SPTID = 'sptIdLens._addCustomIdToSptIds';
export const INTERNAL_CMD_IGNORE_WATCH = 'sptIdLens._addIgnoredIdToWatchProfile';
export const INTERNAL_CMD_ADD_WATCHED_ID = 'sptIdLens._addWatchedIdToWatchProfile';
export const INTERNAL_CMD_ADD_WATCHED_PARENT = 'sptIdLens._addWatchedParentToWatchProfile';

export interface AddCustomIdOptions {
  label?: string;
}

function normalizeFsPrefix(fsPath: string): string {
  const norm = fsPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * Pure in-memory per-folder check over loaded `mod.watch.jsonc` profiles (zero disk I/O).
 */
function hasLoadedWatchProfileForDocument(
  docUri: vscode.Uri,
  loadedWatchProfiles: readonly string[]
): boolean {
  if (loadedWatchProfiles.length === 0) {
    return false;
  }
  const wsFolder =
    docUri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(docUri) : undefined;
  const targetFolder = wsFolder ?? vscode.workspace.workspaceFolders?.[0];
  if (!targetFolder) {
    return false;
  }
  const folderPrefix = `${normalizeFsPrefix(targetFolder.uri.fsPath)}/`;
  return loadedWatchProfiles.some((profilePath) =>
    normalizeFsPrefix(profilePath).startsWith(folderPrefix)
  );
}

async function openTargetFileSafely(targetPath: string): Promise<void> {
  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
    await vscode.window.showTextDocument(doc);
  } catch {
    void vscode.window.showWarningMessage(
      `SPT ID Lens: Could not open "${basename(targetPath)}" (the file may have been moved or deleted).`
    );
  }
}

export class SptCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix,
    vscode.CodeActionKind.Refactor,
  ];

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {}

  public provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];

    const wantsQuickFix =
      !context.only || context.only.intersects(vscode.CodeActionKind.QuickFix);
    const wantsRefactor =
      !context.only || context.only.intersects(vscode.CodeActionKind.Refactor);

    const hasWatchProfile = hasLoadedWatchProfileForDocument(
      document.uri,
      this.workspaceContext.getLoadedWatchProfileFiles()
    );

    if (wantsQuickFix) {
      for (const diag of context.diagnostics) {
        if (diag.code === VANILLA_SHADOW_DIAGNOSTIC_CODE) {
          const rawId = document.getText(diag.range).trim();
          if (!/^[0-9a-fA-F]{24}$/.test(rawId)) {
            continue;
          }
          const id = rawId.toLowerCase();
          const vanilla = this.client.getIndex()?.get(id);
          if (vanilla) {
            const inspectVanilla = new vscode.CodeAction(
              `SPT ID Lens: Inspect shadowed vanilla "${vanilla.name}"`,
              vscode.CodeActionKind.QuickFix
            );
            inspectVanilla.diagnostics = [diag];
            inspectVanilla.command = {
              command: CMD_OPEN_RAW_JSON,
              title: `Inspect vanilla ${vanilla.name}`,
              arguments: [{ id: vanilla.id, kind: vanilla.kind }],
            };
            actions.push(inspectVanilla);
          }
          continue;
        }
        if (diag.code !== UNKNOWN_ID_DIAGNOSTIC_CODE) {
          continue;
        }
        const rawId = document.getText(diag.range).trim();
        if (!/^[0-9a-fA-F]{24}$/.test(rawId)) {
          continue;
        }
        const id = rawId.toLowerCase();

        const addSptIdAction = new vscode.CodeAction(
          `SPT ID Lens: Add "${id}" to .sptids.jsonc`,
          vscode.CodeActionKind.QuickFix
        );
        addSptIdAction.diagnostics = [diag];
        addSptIdAction.isPreferred = true;
        addSptIdAction.command = {
          command: INTERNAL_CMD_ADD_SPTID,
          title: `Add ${id} to .sptids.jsonc`,
          arguments: [document.uri, id],
        };
        actions.push(addSptIdAction);

        if (hasWatchProfile) {
          const ignoreAction = new vscode.CodeAction(
            `SPT ID Lens: Ignore "${id}" in mod.watch.jsonc`,
            vscode.CodeActionKind.QuickFix
          );
          ignoreAction.diagnostics = [diag];
          ignoreAction.command = {
            command: INTERNAL_CMD_IGNORE_WATCH,
            title: `Ignore ${id} in mod.watch.jsonc`,
            arguments: [document.uri, id],
          };
          actions.push(ignoreAction);
        }
      }
    }

    if (wantsRefactor && range.start.line === range.end.line) {
      const lineText = document.lineAt(range.start.line).text;
      let token = extractMongoIdAtColumn(lineText, range.start.character);
      if (!token && !range.isEmpty && range.start.character + 1 < range.end.character) {
        token = extractMongoIdAtColumn(lineText, range.start.character + 1);
      }

      if (token) {
        const vanilla = this.client.getIndex()?.get(token.id);
        const entity = vanilla ?? this.workspaceContext.getCustomEntity(token.id);

        if (entity) {
          const isEditableDoc =
            document.uri.scheme === 'file' || document.uri.scheme === 'untitled';
          if (isEditableDoc) {
            const ext = document.uri.scheme === 'file' ? extname(document.uri.fsPath) : '';
            const effectiveExt = ext.trim().length > 0 ? ext : '.jsonc';
            let inComment = false;
            if (range.start.line > 0 && document.lineCount <= 5_000) {
              const prefixRange = new vscode.Range(
                0,
                0,
                range.start.line,
                lineText.length
              );
              const prefixText = document.getText(prefixRange);
              if (prefixText.length <= 250_000) {
                const strippedPrefix = stripCommentsPreservingPositions(
                  prefixText,
                  effectiveExt
                );
                const lastNl = strippedPrefix.lastIndexOf('\n');
                const strippedLine = strippedPrefix.slice(lastNl + 1);
                inComment =
                  strippedLine.slice(token.startCol, token.endCol) !==
                  lineText.slice(token.startCol, token.endCol);
              }
            }
            const commentEdit = buildInlineCommentAnnotation({
              lineText,
              tokenStartCol: token.startCol,
              tokenEndCol: token.endCol,
              ext,
              languageId: document.languageId,
              entity,
              inComment,
            });
            if (commentEdit) {
              const annotateAction = new vscode.CodeAction(
                `SPT ID Lens: Annotate ID with inline comment (// ${commentEdit.commentLabel})`,
                vscode.CodeActionKind.Refactor
              );
              annotateAction.isPreferred = false;
              const wsEdit = new vscode.WorkspaceEdit();
              wsEdit.insert(
                document.uri,
                new vscode.Position(range.start.line, commentEdit.insertCol),
                commentEdit.text
              );
              annotateAction.edit = wsEdit;
              actions.push(annotateAction);
            }
          }

          // Strictly in-memory per-folder watch profile gate (zero disk I/O in provideCodeActions)
          const isEditingWatchProfile =
            document.uri.scheme === 'file' &&
            basename(document.uri.fsPath).toLowerCase() === WATCH_PROFILE_FILENAME;
          if (vanilla && !isEditingWatchProfile && hasWatchProfile) {
            if (!this.workspaceContext.getWatchedIds().has(token.id)) {
              const watchIdAction = new vscode.CodeAction(
                `SPT ID Lens: Add "${token.id}" to watchedIds in mod.watch.jsonc`,
                vscode.CodeActionKind.Refactor
              );
              watchIdAction.isPreferred = false;
              watchIdAction.command = {
                command: INTERNAL_CMD_ADD_WATCHED_ID,
                title: `Add ${token.id} to watchedIds in mod.watch.jsonc`,
                arguments: [document.uri, token.id],
              };
              actions.push(watchIdAction);
            }

            if (
              vanilla.kind === 'node' &&
              !this.workspaceContext.getWatchedParents().has(token.id)
            ) {
              const watchParentAction = new vscode.CodeAction(
                `SPT ID Lens: Add "${token.id}" to watchedParents in mod.watch.jsonc`,
                vscode.CodeActionKind.Refactor
              );
              watchParentAction.isPreferred = false;
              watchParentAction.command = {
                command: INTERNAL_CMD_ADD_WATCHED_PARENT,
                title: `Add ${token.id} to watchedParents in mod.watch.jsonc`,
                arguments: [document.uri, token.id],
              };
              actions.push(watchParentAction);
            }
          }
        }
      }
    }

    return actions;
  }
}

function resolveTargetFolder(docUri: vscode.Uri): string | null {
  const wsFolder = vscode.workspace.getWorkspaceFolder(docUri);
  if (wsFolder) {
    return wsFolder.uri.fsPath;
  }
  const first = vscode.workspace.workspaceFolders?.[0];
  if (first) {
    return first.uri.fsPath;
  }
  if (docUri.scheme === 'file') {
    return dirname(docUri.fsPath);
  }
  return null;
}

/**
 * Applies a comment-safe text transformation through VS Code's WorkspaceEdit API so open
 * dirty buffers are never clobbered and Quick Fix edits remain undoable.
 * Strictly refuses symlinks, directories, or paths resolving outside `workspaceRoot`.
 */
async function applyWorkspaceJsoncUpdate(
  targetPath: string,
  workspaceRoot: string,
  transform: (existingText: string | null) => string | null
): Promise<boolean> {
  let exists = false;
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile() || !isPathContainedInRoot(targetPath, workspaceRoot)) {
      throw new Error(
        `Refused to modify "${targetPath}" (must be a regular non-symlink file inside the workspace).`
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
    if (!isPathContainedInRoot(dirname(resolve(targetPath)), workspaceRoot)) {
      throw new Error(
        `Refused to create "${targetPath}" outside the workspace folder.`
      );
    }
  }

  const targetUri = vscode.Uri.file(targetPath);

  if (!exists) {
    const freshText = transform(null);
    if (freshText === null) {
      return false;
    }
    const edit = new vscode.WorkspaceEdit();
    edit.createFile(targetUri, { ignoreIfExists: true });
    edit.insert(targetUri, new vscode.Position(0, 0), freshText);
    const applied = await vscode.workspace.applyEdit(edit);
    if (applied) {
      const doc = await vscode.workspace.openTextDocument(targetUri);
      await doc.save();
    }
    return applied;
  }

  const doc = await vscode.workspace.openTextDocument(targetUri);
  const wasDirty = doc.isDirty;
  const currentText = doc.getText();
  const updatedText = transform(currentText);
  if (updatedText === null || updatedText === currentText) {
    return false;
  }

  const lastLine = Math.max(0, doc.lineCount - 1);
  const fullRange = new vscode.Range(
    new vscode.Position(0, 0),
    doc.lineAt(lastLine).range.end
  );
  const edit = new vscode.WorkspaceEdit();
  edit.replace(targetUri, fullRange, updatedText);
  const applied = await vscode.workspace.applyEdit(edit);
  if (applied && !wasDirty) {
    await doc.save();
  }
  return applied;
}

export function registerQuickFixCommands(
  workspaceContext: WorkspaceContext
): vscode.Disposable[] {
  const addSptIdDisposable = vscode.commands.registerCommand(
    INTERNAL_CMD_ADD_SPTID,
    async (docUri: vscode.Uri, id: string, options?: AddCustomIdOptions) => {
      const folder = resolveTargetFolder(docUri);
      if (!folder) {
        void vscode.window.showWarningMessage(
          'SPT ID Lens: Open a workspace folder to save custom IDs in .sptids.jsonc.'
        );
        return;
      }

      const explicitLabel =
        typeof options?.label === 'string' && options.label.trim().length > 0
          ? options.label.trim()
          : undefined;

      const label =
        explicitLabel ??
        (await vscode.window.showInputBox({
          title: 'SPT ID Lens: Custom ID Label',
          prompt: `Display name for ${id} in .sptids.jsonc`,
          value: `Custom ID ${id.slice(0, 8)}`,
          validateInput: (val) => (val.trim().length === 0 ? 'Label cannot be empty' : undefined),
        }));
      if (!label) {
        return;
      }

      const docPath = docUri.scheme === 'file' ? docUri.fsPath : undefined;
      const openOverrides = new Map<string, string>();
      for (const openDoc of vscode.workspace.textDocuments) {
        if (openDoc.uri.scheme === 'file') {
          const key =
            process.platform === 'win32'
              ? openDoc.uri.fsPath.toLowerCase()
              : openDoc.uri.fsPath;
          openOverrides.set(key, openDoc.getText());
        }
      }
      const targetPath = resolveTargetSptIdsFile(
        folder,
        docPath,
        workspaceContext.getLoadedSptIdsFiles(),
        openOverrides
      );
      try {
        const applied = await applyWorkspaceJsoncUpdate(targetPath, folder, (existing) =>
          upsertSptIdsEntry(existing, id, label.trim())
        );
        if (applied) {
          await workspaceContext.refresh();
          const fileName = basename(targetPath);
          void vscode.window
            .showInformationMessage(
              `SPT ID Lens: Added "${label.trim()}" (${id}) to ${fileName}.`,
              'Open File'
            )
            .then((choice) => {
              if (choice === 'Open File') {
                void openTargetFileSafely(targetPath);
              }
            });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`SPT ID Lens: Failed to update .sptids: ${msg}`);
      }
    }
  );

  const ignoreWatchDisposable = vscode.commands.registerCommand(
    INTERNAL_CMD_IGNORE_WATCH,
    async (docUri: vscode.Uri, id: string) => {
      const folder = resolveTargetFolder(docUri);
      if (!folder) {
        void vscode.window.showWarningMessage(
          'SPT ID Lens: Open a workspace folder to update mod.watch.jsonc.'
        );
        return;
      }

      const docPath = docUri.scheme === 'file' ? docUri.fsPath : undefined;
      const targetPath = resolveTargetWatchProfileFile(
        folder,
        docPath,
        workspaceContext.getLoadedWatchProfileFiles()
      );
      try {
        const applied = await applyWorkspaceJsoncUpdate(targetPath, folder, (existing) => {
          const { updatedText, alreadyPresent } = addIgnoredIdToWatchProfile(existing, id);
          return alreadyPresent ? null : updatedText;
        });
        if (applied) {
          await workspaceContext.refresh();
          const fileName = basename(targetPath);
          void vscode.window
            .showInformationMessage(
              `SPT ID Lens: Added "${id}" to ignoredIds in ${fileName}.`,
              'Open File'
            )
            .then((choice) => {
              if (choice === 'Open File') {
                void openTargetFileSafely(targetPath);
              }
            });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(
          `SPT ID Lens: Failed to update mod.watch.jsonc: ${msg}`
        );
      }
    }
  );

  const updateWatchTarget = async (
    docUri: vscode.Uri,
    target: WatchProfileTargetArray,
    id: string
  ): Promise<void> => {
    const folder = resolveTargetFolder(docUri);
    if (!folder) {
      void vscode.window.showWarningMessage(
        'SPT ID Lens: Open a workspace folder to update mod.watch.jsonc.'
      );
      return;
    }

    const docPath = docUri.scheme === 'file' ? docUri.fsPath : undefined;
    const targetPath = resolveTargetWatchProfileFile(
      folder,
      docPath,
      workspaceContext.getLoadedWatchProfileFiles()
    );
    try {
      const applied = await applyWorkspaceJsoncUpdate(targetPath, folder, (existing) => {
        const { updatedText, alreadyPresent } = addWatchedTargetToWatchProfile(
          existing,
          target,
          id
        );
        return alreadyPresent ? null : updatedText;
      });
      if (applied) {
        await workspaceContext.refresh();
        const fileName = basename(targetPath);
        void vscode.window
          .showInformationMessage(
            `SPT ID Lens: Added "${id}" to ${target} in ${fileName}.`,
            'Open File'
          )
          .then((choice) => {
            if (choice === 'Open File') {
              void openTargetFileSafely(targetPath);
            }
          });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(
        `SPT ID Lens: Failed to update mod.watch.jsonc: ${msg}`
      );
    }
  };

  const addWatchedIdDisposable = vscode.commands.registerCommand(
    INTERNAL_CMD_ADD_WATCHED_ID,
    (docUri: vscode.Uri, id: string) => updateWatchTarget(docUri, 'watchedIds', id)
  );

  const addWatchedParentDisposable = vscode.commands.registerCommand(
    INTERNAL_CMD_ADD_WATCHED_PARENT,
    (docUri: vscode.Uri, id: string) => updateWatchTarget(docUri, 'watchedParents', id)
  );

  return [
    addSptIdDisposable,
    ignoreWatchDisposable,
    addWatchedIdDisposable,
    addWatchedParentDisposable,
  ];
}
