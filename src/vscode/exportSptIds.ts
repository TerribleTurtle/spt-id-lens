import { lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import * as vscode from 'vscode';
import { exportModToSptIdsJsonc, type ExportModSptIdsResult } from '../core/modIndexer.js';
import {
  isPathContainedInRoot,
  isSafeExternalDirectory,
  isUncOrDevicePath,
} from '../core/scanner.js';
import type { IndexClient } from './indexClient.js';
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
  if (wsFolders.length === 1 && wsFolders[0]) {
    return wsFolders[0].uri.fsPath;
  }

  if (wsFolders.length > 1) {
    const items = [
      ...wsFolders.map((f) => ({
        label: f.name,
        description: f.uri.fsPath,
        fsPath: f.uri.fsPath,
      })),
      {
        label: '$(folder-opened) Browse for Mod Folder...',
        description: 'Select any local SPT mod folder',
        fsPath: undefined as string | undefined,
      },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: 'Export .sptids.jsonc from Mod',
      placeHolder: 'Choose a mod folder to scan for custom IDs',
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

export async function runExportSptIdsFromMod(
  client: IndexClient,
  workspaceContext: WorkspaceContext,
  output: vscode.OutputChannel,
  arg?: ExportSptIdsFromModArgs
): Promise<ExportSptIdsSummary | null> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage(
      'SPT ID Lens: Trust this workspace before exporting .sptids.jsonc from a mod folder.'
    );
    return null;
  }

  const modDir = await pickModDirectory(arg);
  if (!modDir) {
    return null;
  }
  if (isUncOrDevicePath(modDir) || !isSafeExternalDirectory(modDir)) {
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
  const targetPath = rawTarget ? resolve(modDir, rawTarget) : resolve(modDir, '.sptids.jsonc');
  if (
    isUncOrDevicePath(targetPath) ||
    !isPathContainedInRoot(dirname(targetPath), modDir)
  ) {
    void vscode.window.showErrorMessage(
      `SPT ID Lens: Export target "${targetPath}" must stay inside the selected mod folder.`
    );
    return null;
  }

  // Always check via lstatSync directly (not existsSync) so dangling symlinks are caught too
  let targetExists = false;
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile() || !isPathContainedInRoot(targetPath, modDir)) {
      void vscode.window.showErrorMessage(
        `SPT ID Lens: Refusing to overwrite symlink or non-file "${targetPath}".`
      );
      return null;
    }
    targetExists = true;
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : undefined;
    if (code !== 'ENOENT') {
      void vscode.window.showErrorMessage(
        `SPT ID Lens: Cannot inspect export target "${targetPath}".`
      );
      return null;
    }
  }

  const indexed = await client.indexExternalMods([modDir], null, [modDir]);
  for (const w of indexed.warnings) {
    output.appendLine(`[SPT ID Lens] ${w}`);
  }

  const targetUri = vscode.Uri.file(targetPath);
  const openDoc = vscode.workspace.textDocuments.find(
    (d) =>
      d.uri.scheme === 'file' &&
      (process.platform === 'win32'
        ? d.uri.fsPath.toLowerCase() === targetPath.toLowerCase()
        : d.uri.fsPath === targetPath)
  );
  const existingText = openDoc
    ? openDoc.getText()
    : targetExists
      ? readFileSync(targetPath, 'utf8')
      : null;

  const vanillaIndex = client.getIndex();
  const exported = exportModToSptIdsJsonc({
    existingText,
    extracted: indexed.entities,
    vanillaCatalogHasId: vanillaIndex ? (id) => vanillaIndex.hasCatalogId(id) : undefined,
    overwriteExisting: arg?.overwriteExisting ?? false,
  });

  if (exported.addedCount === 0 && exported.updatedCount === 0) {
    void vscode.window.showInformationMessage(
      `SPT ID Lens: No new custom IDs to export (${exported.skippedExistingCount} existing, ${exported.skippedVanillaCount} vanilla skipped).`
    );
    return {
      targetPath,
      addedCount: 0,
      updatedCount: 0,
      skippedExistingCount: exported.skippedExistingCount,
      skippedVanillaCount: exported.skippedVanillaCount,
    };
  }

  const edit = new vscode.WorkspaceEdit();
  if (openDoc) {
    const lastLine = Math.max(0, openDoc.lineCount - 1);
    const fullRange = new vscode.Range(
      0,
      0,
      lastLine,
      openDoc.lineAt(lastLine).text.length
    );
    edit.replace(targetUri, fullRange, exported.text);
  } else {
    edit.createFile(targetUri, { overwrite: true });
    edit.insert(targetUri, new vscode.Position(0, 0), exported.text);
  }

  const applied = await vscode.workspace.applyEdit(edit);
  if (!applied) {
    void vscode.window.showErrorMessage(`SPT ID Lens: Failed to write ${targetPath}.`);
    return null;
  }

  const doc = await vscode.workspace.openTextDocument(targetUri);
  await doc.save();
  await workspaceContext.refresh();

  void vscode.window.showInformationMessage(
    `SPT ID Lens: Exported ${exported.addedCount} added, ${exported.updatedCount} updated custom ID(s) to .sptids.jsonc (${exported.skippedExistingCount} existing, ${exported.skippedVanillaCount} vanilla skipped).`
  );

  return {
    targetPath,
    addedCount: exported.addedCount,
    updatedCount: exported.updatedCount,
    skippedExistingCount: exported.skippedExistingCount,
    skippedVanillaCount: exported.skippedVanillaCount,
  };
}
