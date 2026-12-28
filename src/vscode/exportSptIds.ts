import { resolve } from 'node:path';
import * as vscode from 'vscode';
import { isSafeExternalDirectory, isUncOrDevicePath } from '../core/fsSecurity.js';
import {
  exportModToSptIdsJsonc,
  resolveWritableSptIdsTarget,
  type ExportModSptIdsResult,
} from '../core/sptidsLoader.js';
import type { ExternalModsWorkerResult, IndexClient } from './indexClient.js';
import { readSettings } from './settings.js';
import {
  applySafeWorkspaceJsoncEdit,
  inspectSafeWorkspaceJsoncFile,
  openFileSafely,
  requireWorkspaceTrust,
} from './vscodeUtils.js';
import type { WorkspaceContext } from './workspaceContext.js';

export interface ExportSptIdsFromModArgs {
  modDir?: string;
  targetPath?: string;
  overwriteExisting?: boolean;
}

export interface ExportSptIdsSummary extends Omit<ExportModSptIdsResult, 'text'> {
  targetPath: string;
}

async function pickModDirectory(arg?: ExportSptIdsFromModArgs): Promise<string | undefined> {
  if (arg?.modDir && arg.modDir.trim().length > 0) {
    return resolve(arg.modDir.trim());
  }

  const wsFolders = vscode.workspace.workspaceFolders ?? [];
  if (wsFolders.length >= 1) {
    const items: Array<vscode.QuickPickItem & { fsPath?: string }> = [
      ...wsFolders.map((f) => ({
        label: `$(root-folder) ${f.name}`,
        description: f.uri.fsPath,
        fsPath: f.uri.fsPath,
      })),
      {
        label: '$(folder-opened) Browse for another mod folder...',
        description: 'Select any external or installed SPT mod folder',
      },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Export .sptids.jsonc from Mod',
      placeHolder: 'Choose a workspace folder or browse for an external mod folder',
    });
    if (!picked) {
      return undefined;
    }
    if (picked.fsPath) {
      return picked.fsPath;
    }
  }

  const chosen = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Select Mod Folder',
  });
  return chosen?.[0]?.fsPath;
}

function resolveValidatedExportTargetPath(initialPath: string, modDir: string): string | null {
  try {
    const initialState = inspectSafeWorkspaceJsoncFile(initialPath, modDir);
    // Never corrupt a legacy nested .sptids file: route writes to sibling .sptids.jsonc.
    const writablePath = resolveWritableSptIdsTarget(initialPath, initialState.text);
    if (writablePath !== initialPath) {
      inspectSafeWorkspaceJsoncFile(writablePath, modDir);
    }
    return writablePath;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`SPT ID Lens: ${msg}`);
    return null;
  }
}

export async function runExportSptIdsFromMod(
  client: IndexClient,
  workspaceContext: WorkspaceContext,
  output: vscode.OutputChannel,
  arg?: ExportSptIdsFromModArgs
): Promise<ExportSptIdsSummary | null> {
  if (
    !requireWorkspaceTrust(
      'SPT ID Lens: Trust this workspace before exporting .sptids.jsonc from a mod folder.'
    )
  ) {
    return null;
  }

  const modDir = await pickModDirectory(arg);
  if (!modDir) {
    return null;
  }
  if (!isSafeExternalDirectory(modDir)) {
    void vscode.window.showErrorMessage(
      `SPT ID Lens: Cannot scan "${modDir}" (UNC paths, symlinks, and inaccessible folders are blocked).`
    );
    return null;
  }

  const rawTarget = arg?.targetPath?.trim();
  if (rawTarget && isUncOrDevicePath(rawTarget)) {
    void vscode.window.showErrorMessage(
      `SPT ID Lens: Export target "${rawTarget}" cannot be a UNC/device path.`
    );
    return null;
  }

  const initialTargetPath = rawTarget
    ? resolve(modDir, rawTarget)
    : resolve(modDir, '.sptids.jsonc');

  // Fail fast before scanning if the target path is invalid or a symlink.
  if (!resolveValidatedExportTargetPath(initialTargetPath, modDir)) {
    return null;
  }

  const effectiveLocale = readSettings().locale;
  let indexed: ExternalModsWorkerResult;
  try {
    indexed = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'SPT ID Lens: Scanning mod folder for custom IDs...',
        cancellable: false,
      },
      () => client.indexExternalMods([modDir], null, [modDir], effectiveLocale)
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    output.appendLine(`[SPT ID Lens] Export scan failed: ${msg}`);
    void vscode.window.showErrorMessage(`SPT ID Lens: Failed to scan mod folder: ${msg}`);
    return null;
  }
  for (const w of indexed.warnings) {
    output.appendLine(`[SPT ID Lens] ${w}`);
  }

  // Re-validate after async worker scanning so concurrent edits or file replacements
  // during the scan are never overwritten with stale content.
  const targetPath = resolveValidatedExportTargetPath(initialTargetPath, modDir);
  if (!targetPath) {
    return null;
  }

  const vanillaIndex = client.getIndex();
  const captured: { result: ExportModSptIdsResult | null } = { result: null };
  let editStatus: 'applied' | 'unchanged' | 'failed' = 'failed';

  try {
    const editResult = await applySafeWorkspaceJsoncEdit(targetPath, modDir, (existingText) => {
      const next = exportModToSptIdsJsonc({
        existingText,
        extracted: indexed.entities,
        vanillaCatalogHasId: vanillaIndex ? (id) => vanillaIndex.hasCatalogId(id) : undefined,
        overwriteExisting: arg?.overwriteExisting ?? false,
      });
      captured.result = next;
      if (next.addedCount === 0 && next.updatedCount === 0) {
        return null;
      }
      return next.text;
    });
    editStatus = editResult.status;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`SPT ID Lens: Failed to export .sptids.jsonc: ${msg}`);
    return null;
  }

  const exportedResult = captured.result;
  if (!exportedResult) {
    return null;
  }

  if (exportedResult.addedCount === 0 && exportedResult.updatedCount === 0) {
    const hint =
      exportedResult.skippedExistingCount === 0 && exportedResult.skippedVanillaCount === 0
        ? ' Scans WTT db/*, JSON/JSONC templates, C# NewItemFromCloneDetails, and .sptids* files (not compiled .dlls).'
        : '';
    void vscode.window.showInformationMessage(
      `SPT ID Lens: No new custom IDs to export (${exportedResult.skippedExistingCount} existing, ${exportedResult.skippedVanillaCount} vanilla skipped).${hint}`
    );
    return {
      targetPath,
      addedCount: 0,
      updatedCount: 0,
      skippedExistingCount: exportedResult.skippedExistingCount,
      skippedVanillaCount: exportedResult.skippedVanillaCount,
    };
  }

  if (editStatus === 'failed') {
    void vscode.window.showErrorMessage(`SPT ID Lens: Failed to write ${targetPath}.`);
    return null;
  }

  await workspaceContext.refresh();

  void vscode.window
    .showInformationMessage(
      `SPT ID Lens: Exported ${exportedResult.addedCount} added, ${exportedResult.updatedCount} updated custom ID(s) to .sptids.jsonc (${exportedResult.skippedExistingCount} existing, ${exportedResult.skippedVanillaCount} vanilla skipped).`,
      'Open .sptids.jsonc'
    )
    .then((choice) => {
      if (choice === 'Open .sptids.jsonc') {
        void openFileSafely(targetPath);
      }
    });

  return {
    targetPath,
    addedCount: exportedResult.addedCount,
    updatedCount: exportedResult.updatedCount,
    skippedExistingCount: exportedResult.skippedExistingCount,
    skippedVanillaCount: exportedResult.skippedVanillaCount,
  };
}
