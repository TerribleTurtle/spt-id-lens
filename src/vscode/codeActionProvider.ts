import { basename, dirname, extname } from 'node:path';
import * as vscode from 'vscode';
import { buildInlineCommentAnnotation } from '../core/annotateSelection.js';
import { extractMongoIdAtColumn } from '../core/compactIndex.js';
import {
  UNKNOWN_ID_DIAGNOSTIC_CODE,
  VANILLA_SHADOW_DIAGNOSTIC_CODE,
} from '../core/diagnosticsEngine.js';
import { stripCommentsPreservingPositions } from '../core/scanner.js';
import {
  MAX_SPTIDS_FILE_BYTES,
  resolveTargetSptIdsFile,
  upsertSptIdsEntry,
} from '../core/sptidsLoader.js';
import {
  addIgnoredIdToWatchProfile,
  addWatchedTargetToWatchProfile,
  resolveTargetWatchProfileFile,
  WATCH_PROFILE_FILENAME,
  type WatchProfileTargetArray,
} from '../core/watchProfile.js';
import { CMD_OPEN_RAW_JSON } from './commands.js';
import type { IndexClient } from './indexClient.js';
import {
  applySafeWorkspaceJsoncEdit,
  collectOpenConfigOverrides,
  normalizeFsPrefix,
  openFileSafely,
} from './vscodeUtils.js';
import type { WorkspaceContext } from './workspaceContext.js';

export const INTERNAL_CMD_ADD_SPTID = 'sptIdLens._addCustomIdToSptIds';
export const INTERNAL_CMD_IGNORE_WATCH = 'sptIdLens._addIgnoredIdToWatchProfile';
export const INTERNAL_CMD_ADD_WATCHED_ID = 'sptIdLens._addWatchedIdToWatchProfile';
export const INTERNAL_CMD_ADD_WATCHED_PARENT = 'sptIdLens._addWatchedParentToWatchProfile';

export interface AddCustomIdOptions {
  label?: string;
}

/**
 * Pure in-memory per-folder check over loaded `mod.watch.jsonc` profiles (zero disk I/O).
 */
function hasLoadedWatchProfileForDocument(
  docUri: vscode.Uri,
  workspaceContext: WorkspaceContext
): boolean {
  const loadedWatchProfiles = workspaceContext.getLoadedWatchProfileFiles();
  if (loadedWatchProfiles.length === 0) {
    return false;
  }
  const wsFolder =
    docUri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(docUri) : undefined;
  const targetFolderPath =
    wsFolder?.uri.fsPath ??
    workspaceContext.getSptWorkspaceFolders()[0] ??
    vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!targetFolderPath) {
    return false;
  }
  const folderPrefix = `${normalizeFsPrefix(targetFolderPath)}/`;
  return loadedWatchProfiles.some((profilePath) =>
    normalizeFsPrefix(profilePath).startsWith(folderPrefix)
  );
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
      this.workspaceContext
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

function resolveTargetFolder(
  docUri: vscode.Uri,
  workspaceContext: WorkspaceContext
): string | null {
  const wsFolder =
    docUri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(docUri) : undefined;
  if (wsFolder) {
    return wsFolder.uri.fsPath;
  }
  const firstSptFolder = workspaceContext.getSptWorkspaceFolders()[0];
  if (firstSptFolder) {
    return firstSptFolder;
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

type WatchProfileArrayKey = 'ignoredIds' | WatchProfileTargetArray;

export function registerQuickFixCommands(
  workspaceContext: WorkspaceContext
): vscode.Disposable[] {
  const addSptIdDisposable = vscode.commands.registerCommand(
    INTERNAL_CMD_ADD_SPTID,
    async (docUri: vscode.Uri, id: string, options?: AddCustomIdOptions) => {
      const folder = resolveTargetFolder(docUri, workspaceContext);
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
      const openOverrides = collectOpenConfigOverrides();
      const targetPath = resolveTargetSptIdsFile(
        folder,
        docPath,
        workspaceContext.getLoadedSptIdsFiles(),
        openOverrides
      );
      try {
        const result = await applySafeWorkspaceJsoncEdit(
          targetPath,
          folder,
          (existing) => upsertSptIdsEntry(existing, id, label.trim()),
          { maxBytes: MAX_SPTIDS_FILE_BYTES }
        );
        if (result.status === 'applied') {
          await workspaceContext.refresh();
          const fileName = basename(targetPath);
          void vscode.window
            .showInformationMessage(
              `SPT ID Lens: Added "${label.trim()}" (${id}) to ${fileName}.`,
              'Open File'
            )
            .then((choice) => {
              if (choice === 'Open File') {
                void openFileSafely(targetPath);
              }
            });
        } else if (result.status === 'failed') {
          void vscode.window.showErrorMessage(
            `SPT ID Lens: Failed to save ${basename(targetPath)}.`
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(`SPT ID Lens: Failed to update .sptids: ${msg}`);
      }
    }
  );

  const updateWatchProfileArray = async (
    docUri: vscode.Uri,
    target: WatchProfileArrayKey,
    id: string
  ): Promise<void> => {
    const folder = resolveTargetFolder(docUri, workspaceContext);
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
      const editResult = await applySafeWorkspaceJsoncEdit(targetPath, folder, (existing) => {
        const result =
          target === 'ignoredIds'
            ? addIgnoredIdToWatchProfile(existing, id)
            : addWatchedTargetToWatchProfile(existing, target, id);
        return result.alreadyPresent ? null : result.updatedText;
      });
      if (editResult.status === 'applied') {
        await workspaceContext.refresh();
        const fileName = basename(targetPath);
        void vscode.window
          .showInformationMessage(
            `SPT ID Lens: Added "${id}" to ${target} in ${fileName}.`,
            'Open File'
          )
          .then((choice) => {
            if (choice === 'Open File') {
              void openFileSafely(targetPath);
            }
          });
      } else if (editResult.status === 'failed') {
        void vscode.window.showErrorMessage(
          `SPT ID Lens: Failed to save ${basename(targetPath)}.`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      void vscode.window.showErrorMessage(
        `SPT ID Lens: Failed to update mod.watch.jsonc: ${msg}`
      );
    }
  };

  return [
    addSptIdDisposable,
    vscode.commands.registerCommand(INTERNAL_CMD_IGNORE_WATCH, (docUri: vscode.Uri, id: string) =>
      updateWatchProfileArray(docUri, 'ignoredIds', id)
    ),
    vscode.commands.registerCommand(
      INTERNAL_CMD_ADD_WATCHED_ID,
      (docUri: vscode.Uri, id: string) => updateWatchProfileArray(docUri, 'watchedIds', id)
    ),
    vscode.commands.registerCommand(
      INTERNAL_CMD_ADD_WATCHED_PARENT,
      (docUri: vscode.Uri, id: string) => updateWatchProfileArray(docUri, 'watchedParents', id)
    ),
  ];
}
