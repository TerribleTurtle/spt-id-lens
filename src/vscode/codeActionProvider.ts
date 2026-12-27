import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { UNKNOWN_ID_DIAGNOSTIC_CODE } from '../core/diagnosticsEngine.js';
import { findPreferredSptIdsFile, upsertSptIdsEntry } from '../core/sptidsLoader.js';
import { addIgnoredIdToWatchProfile, WATCH_PROFILE_FILENAME } from '../core/watchProfile.js';
import type { WorkspaceContext } from './workspaceContext.js';

export const INTERNAL_CMD_ADD_SPTID = 'sptIdLens._addCustomIdToSptIds';
export const INTERNAL_CMD_IGNORE_WATCH = 'sptIdLens._addIgnoredIdToWatchProfile';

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

export function registerQuickFixCommands(
  workspaceContext: WorkspaceContext
): vscode.Disposable[] {
  const addSptIdDisposable = vscode.commands.registerCommand(
    INTERNAL_CMD_ADD_SPTID,
    async (docUri: vscode.Uri, id: string) => {
      const folder = resolveTargetFolder(docUri);
      if (!folder) {
        void vscode.window.showWarningMessage(
          'SPT ID Lens: Open a workspace folder to save custom IDs in .sptids.jsonc.'
        );
        return;
      }

      const label = await vscode.window.showInputBox({
        title: 'SPT ID Lens: Custom ID Label',
        prompt: `Display name for ${id} in .sptids.jsonc`,
        value: `Custom ID ${id.slice(0, 8)}`,
        validateInput: (val) => (val.trim().length === 0 ? 'Label cannot be empty' : undefined),
      });
      if (!label) {
        return;
      }

      const targetPath = findPreferredSptIdsFile(folder);
      const existing = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null;
      const updated = upsertSptIdsEntry(existing, id, label.trim());
      writeFileSync(targetPath, updated, 'utf8');
      workspaceContext.refresh();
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

      const targetPath = join(folder, WATCH_PROFILE_FILENAME);
      const existing = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : null;
      const { updatedText, alreadyPresent } = addIgnoredIdToWatchProfile(existing, id);
      if (!alreadyPresent) {
        writeFileSync(targetPath, updatedText, 'utf8');
        workspaceContext.refresh();
      }
    }
  );

  return [addSptIdDisposable, ignoreWatchDisposable];
}
