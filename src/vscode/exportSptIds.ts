import { lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import * as vscode from 'vscode';
import { exportModToSptIdsJsonc, type ExportModSptIdsResult } from '../core/modIndexer.js';
import {
  isPathContainedInRoot,
  isSafeExternalDirectory,
  isUncOrDevicePath,
  readUtf8FileCapped,
} from '../core/scanner.js';
import { resolveWritableSptIdsTarget } from '../core/sptidsLoader.js';
import type { ExternalModsWorkerResult, IndexClient } from './indexClient.js';
import { readSettings } from './onboarding.js';
import type { WorkspaceContext } from './workspaceContext.js';

const MAX_EXPORT_TARGET_BYTES = 2 * 1024 * 1024;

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

export async function runExportSptIdsFromMod(
  client: IndexClient,
  workspaceContext: WorkspaceContext,
  output: vscode.OutputChannel,
  arg?: ExportSptIdsFromModArgs
): Promise<ExportSptIdsSummary | null> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window
      .showWarningMessage(
        'SPT ID Lens: Trust this workspace before exporting .sptids.jsonc from a mod folder.',
        'Manage Workspace Trust'
      )
      .then((choice) => {
        if (choice === 'Manage Workspace Trust') {
          void vscode.commands.executeCommand('workbench.trust.manage');
        }
      });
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
  const inspectTargetFile = (
    candidatePath: string
  ): { exists: boolean; openDoc: vscode.TextDocument | undefined; text: string | null } | null => {
    let exists = false;
    try {
      const st = lstatSync(candidatePath);
      if (st.isSymbolicLink() || !st.isFile() || !isPathContainedInRoot(candidatePath, modDir)) {
        void vscode.window.showErrorMessage(
          `SPT ID Lens: Refusing to overwrite symlink or non-file "${candidatePath}".`
        );
        return null;
      }
      exists = true;
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
          ? err.code
          : undefined;
      if (code !== 'ENOENT') {
        void vscode.window.showErrorMessage(
          `SPT ID Lens: Cannot inspect export target "${candidatePath}".`
        );
        return null;
      }
    }

    const openDoc = vscode.workspace.textDocuments.find(
      (d) =>
        d.uri.scheme === 'file' &&
        (process.platform === 'win32'
          ? d.uri.fsPath.toLowerCase() === candidatePath.toLowerCase()
          : d.uri.fsPath === candidatePath)
    );
    let text: string | null = null;
    if (openDoc) {
      text = openDoc.getText();
    } else if (exists) {
      text = readUtf8FileCapped(candidatePath, MAX_EXPORT_TARGET_BYTES);
      if (text === null) {
        void vscode.window.showErrorMessage(
          `SPT ID Lens: Cannot read export target "${candidatePath}" (unreadable, symlink, or exceeds 2 MB limit).`
        );
        return null;
      }
    }
    return { exists, openDoc, text };
  };

  const resolveTargetState = (
    initialPath: string
  ): {
    targetPath: string;
    targetState: { exists: boolean; openDoc: vscode.TextDocument | undefined; text: string | null };
  } | null => {
    let resolvedPath = initialPath;
    if (
      isUncOrDevicePath(resolvedPath) ||
      !isPathContainedInRoot(dirname(resolvedPath), modDir)
    ) {
      void vscode.window.showErrorMessage(
        `SPT ID Lens: Export target "${resolvedPath}" must stay inside the selected mod folder.`
      );
      return null;
    }
    let state = inspectTargetFile(resolvedPath);
    if (!state) {
      return null;
    }

    // Never corrupt a legacy nested .sptids file: route writes to sibling .sptids.jsonc.
    const writablePath = resolveWritableSptIdsTarget(resolvedPath, state.text);
    if (writablePath !== resolvedPath) {
      if (
        isUncOrDevicePath(writablePath) ||
        !isPathContainedInRoot(dirname(writablePath), modDir)
      ) {
        void vscode.window.showErrorMessage(
          `SPT ID Lens: Export target "${writablePath}" must stay inside the selected mod folder.`
        );
        return null;
      }
      resolvedPath = writablePath;
      state = inspectTargetFile(resolvedPath);
      if (!state) {
        return null;
      }
    }
    return { targetPath: resolvedPath, targetState: state };
  };

  const initialTargetPath = rawTarget
    ? resolve(modDir, rawTarget)
    : resolve(modDir, '.sptids.jsonc');

  // Fail fast before scanning if the target path is invalid or a symlink.
  if (!resolveTargetState(initialTargetPath)) {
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

  // Re-inspect the target file after async worker scanning so concurrent edits or file
  // replacements during the scan are never overwritten with stale content.
  const freshTarget = resolveTargetState(initialTargetPath);
  if (!freshTarget) {
    return null;
  }
  const { targetPath, targetState } = freshTarget;
  const targetUri = vscode.Uri.file(targetPath);
  const { openDoc, text: existingText } = targetState;

  const vanillaIndex = client.getIndex();
  let exported: ExportModSptIdsResult;
  try {
    exported = exportModToSptIdsJsonc({
      existingText,
      extracted: indexed.entities,
      vanillaCatalogHasId: vanillaIndex ? (id) => vanillaIndex.hasCatalogId(id) : undefined,
      overwriteExisting: arg?.overwriteExisting ?? false,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    void vscode.window.showErrorMessage(`SPT ID Lens: Failed to export .sptids.jsonc: ${msg}`);
    return null;
  }

  if (exported.addedCount === 0 && exported.updatedCount === 0) {
    const hint =
      exported.skippedExistingCount === 0 && exported.skippedVanillaCount === 0
        ? ' Scans WTT db/*, JSON/JSONC templates, C# NewItemFromCloneDetails, and .sptids* files (not compiled .dlls).'
        : '';
    void vscode.window.showInformationMessage(
      `SPT ID Lens: No new custom IDs to export (${exported.skippedExistingCount} existing, ${exported.skippedVanillaCount} vanilla skipped).${hint}`
    );
    return {
      targetPath,
      addedCount: 0,
      updatedCount: 0,
      skippedExistingCount: exported.skippedExistingCount,
      skippedVanillaCount: exported.skippedVanillaCount,
    };
  }

  const wasDirty = openDoc?.isDirty ?? false;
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
  if (!wasDirty) {
    await doc.save();
  }
  await workspaceContext.refresh();

  void vscode.window
    .showInformationMessage(
      `SPT ID Lens: Exported ${exported.addedCount} added, ${exported.updatedCount} updated custom ID(s) to .sptids.jsonc (${exported.skippedExistingCount} existing, ${exported.skippedVanillaCount} vanilla skipped).`,
      'Open .sptids.jsonc'
    )
    .then((choice) => {
      if (choice === 'Open .sptids.jsonc') {
        void Promise.resolve(vscode.window.showTextDocument(doc)).catch(() => {
          void vscode.window.showWarningMessage(
            `SPT ID Lens: Could not open "${targetPath}" (the file may have been moved or deleted).`
          );
        });
      }
    });

  return {
    targetPath,
    addedCount: exported.addedCount,
    updatedCount: exported.updatedCount,
    skippedExistingCount: exported.skippedExistingCount,
    skippedVanillaCount: exported.skippedVanillaCount,
  };
}
