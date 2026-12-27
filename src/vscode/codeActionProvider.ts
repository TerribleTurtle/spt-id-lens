import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import * as vscode from 'vscode';
import { UNKNOWN_ID_DIAGNOSTIC_CODE } from '../core/diagnosticsEngine.js';
import { resolveTargetSptIdsFile, upsertSptIdsEntry } from '../core/sptidsLoader.js';
import {
  addIgnoredIdToWatchProfile,
  resolveTargetWatchProfileFile,
} from '../core/watchProfile.js';
import type { WorkspaceContext } from './workspaceContext.js';

export const INTERNAL_CMD_ADD_SPTID = 'sptIdLens._addCustomIdToSptIds';
export const INTERNAL_CMD_IGNORE_WATCH = 'sptIdLens._addIgnoredIdToWatchProfile';

export interface AddCustomIdOptions {
  label?: string;
}

export class SptCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [vscode.CodeActionKind.QuickFix];

  public provideCodeActions(
    document: vscode.TextDocument,
    _range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const actions: vscode.CodeAction[] = [];

    for (const diag of context.diagnostics) {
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
 */
async function applyWorkspaceJsoncUpdate(
  targetPath: string,
  transform: (existingText: string | null) => string | null
): Promise<boolean> {
  const targetUri = vscode.Uri.file(targetPath);

  if (!existsSync(targetPath)) {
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
      const targetPath = resolveTargetSptIdsFile(
        folder,
        docPath,
        workspaceContext.getLoadedSptIdsFiles()
      );
      try {
        const applied = await applyWorkspaceJsoncUpdate(targetPath, (existing) =>
          upsertSptIdsEntry(existing, id, label.trim())
        );
        if (applied) {
          await workspaceContext.refresh();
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
        const applied = await applyWorkspaceJsoncUpdate(targetPath, (existing) => {
          const { updatedText, alreadyPresent } = addIgnoredIdToWatchProfile(existing, id);
          return alreadyPresent ? null : updatedText;
        });
        if (applied) {
          await workspaceContext.refresh();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        void vscode.window.showErrorMessage(
          `SPT ID Lens: Failed to update mod.watch.jsonc: ${msg}`
        );
      }
    }
  );

  return [addSptIdDisposable, ignoreWatchDisposable];
}
