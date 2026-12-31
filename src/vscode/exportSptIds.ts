import { basename, dirname, resolve } from 'node:path';
import * as vscode from 'vscode';
import {
  isPathContainedInRoot,
  isSafeExternalDirectory,
  isUncOrDevicePath,
  normalizePathKey,
} from '../core/fsSecurity.js';
import { resolveInstalledModsDir } from '../core/paths.js';
import {
  exportModToSptIdsJsonc,
  MAX_SPTIDS_FILE_BYTES,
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
  installedModsDir?: string;
  targetPath?: string;
  overwriteExisting?: boolean;
}

export interface ExportSptIdsSummary extends Omit<ExportModSptIdsResult, 'text'> {
  targetPath: string;
  warnings?: readonly string[];
}

interface PickedExportSource {
  mode: 'single-mod' | 'installed-mods';
  dir: string;
}

function isInstalledModsDirectory(
  dirPath: string,
  activeInstalledModsDir: string | null
): boolean {
  const resolved = resolve(dirPath);
  if (
    activeInstalledModsDir &&
    normalizePathKey(resolved) === normalizePathKey(resolve(activeInstalledModsDir))
  ) {
    return true;
  }
  return (
    basename(resolved).toLowerCase() === 'mods' &&
    basename(dirname(resolved)).toLowerCase() === 'user'
  );
}

async function pickExportSource(
  activeInstalledModsDir: string | null,
  arg?: ExportSptIdsFromModArgs
): Promise<PickedExportSource | undefined> {
  if (arg?.installedModsDir && arg.installedModsDir.trim().length > 0) {
    return { mode: 'installed-mods', dir: resolve(arg.installedModsDir.trim()) };
  }
  if (arg?.modDir && arg.modDir.trim().length > 0) {
    const dir = resolve(arg.modDir.trim());
    return {
      mode: isInstalledModsDirectory(dir, activeInstalledModsDir)
        ? 'installed-mods'
        : 'single-mod',
      dir,
    };
  }

  const wsFolders = vscode.workspace.workspaceFolders ?? [];
  if (wsFolders.length >= 1 || activeInstalledModsDir) {
    const items: Array<vscode.QuickPickItem & { source?: PickedExportSource }> = wsFolders.map(
      (f) => ({
        label: `$(root-folder) ${f.name}`,
        description: f.uri.fsPath,
        source: {
          mode: isInstalledModsDirectory(f.uri.fsPath, activeInstalledModsDir)
            ? 'installed-mods'
            : 'single-mod',
          dir: f.uri.fsPath,
        },
      })
    );

    const activeKey = activeInstalledModsDir
      ? normalizePathKey(resolve(activeInstalledModsDir))
      : null;
    const alreadyInWs =
      activeKey !== null &&
      wsFolders.some((f) => normalizePathKey(resolve(f.uri.fsPath)) === activeKey);

    if (activeInstalledModsDir && !alreadyInWs) {
      items.push({
        label: '$(extensions) Installed Mods (user/mods/)',
        description: activeInstalledModsDir,
        detail: 'Scan up to 100 installed mods (3,000 files) and write .sptids.jsonc in user/mods/',
        source: { mode: 'installed-mods', dir: activeInstalledModsDir },
      });
    }

    items.push({
      label: '$(folder-opened) Browse for another mod folder...',
      description: 'Select any external mod or user/mods/ folder',
    });

    const picked = await vscode.window.showQuickPick(items, {
      title: 'Export .sptids.jsonc from Mod',
      placeHolder: 'Choose a workspace folder, installed user/mods/, or browse for a mod folder',
    });
    if (!picked) {
      return undefined;
    }
    if (picked.source) {
      return picked.source;
    }
  }

  const chosen = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    openLabel: 'Select Mod Folder',
  });
  const selected = chosen?.[0]?.fsPath;
  if (!selected) {
    return undefined;
  }
  return {
    mode: isInstalledModsDirectory(selected, activeInstalledModsDir)
      ? 'installed-mods'
      : 'single-mod',
    dir: selected,
  };
}

function resolveExportTargetRoot(targetPath: string, source: PickedExportSource): string {
  const targetParent = dirname(resolve(targetPath));
  if (isPathContainedInRoot(targetParent, source.dir)) {
    return source.dir;
  }
  if (source.mode === 'installed-mods') {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const wsPath = folder.uri.fsPath;
      if (isPathContainedInRoot(targetParent, wsPath)) {
        return wsPath;
      }
    }
  }
  return source.dir;
}

function resolveValidatedExportTargetPath(
  initialPath: string,
  allowedRoot: string
): string | null {
  try {
    const initialState = inspectSafeWorkspaceJsoncFile(initialPath, allowedRoot, {
      maxBytes: MAX_SPTIDS_FILE_BYTES,
    });
    // Never corrupt a legacy nested .sptids file: route writes to sibling .sptids.jsonc.
    const writablePath = resolveWritableSptIdsTarget(initialPath, initialState.text);
    if (writablePath !== initialPath) {
      inspectSafeWorkspaceJsoncFile(writablePath, allowedRoot, {
        maxBytes: MAX_SPTIDS_FILE_BYTES,
      });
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

  const currentIndex = client.getIndex();
  const activeInstalledModsDir =
    currentIndex?.summary.source.kind === 'spt-data'
      ? resolveInstalledModsDir(currentIndex.summary.source.rootPath)
      : null;

  const source = await pickExportSource(activeInstalledModsDir, arg);
  if (!source) {
    return null;
  }
  if (!isSafeExternalDirectory(source.dir)) {
    void vscode.window.showErrorMessage(
      `SPT ID Lens: Cannot scan "${source.dir}" (UNC paths, symlinks, and inaccessible folders are blocked).`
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
    ? resolve(source.dir, rawTarget)
    : resolve(source.dir, '.sptids.jsonc');
  const targetRoot = resolveExportTargetRoot(initialTargetPath, source);

  // Fail fast before scanning if the target path is invalid or a symlink.
  if (!resolveValidatedExportTargetPath(initialTargetPath, targetRoot)) {
    return null;
  }

  const effectiveLocale = readSettings().locale;
  let indexed: ExternalModsWorkerResult;
  try {
    indexed = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title:
          source.mode === 'installed-mods'
            ? 'SPT ID Lens: Scanning installed user/mods/ for custom IDs...'
            : 'SPT ID Lens: Scanning mod folder for custom IDs...',
        cancellable: false,
      },
      () =>
        source.mode === 'installed-mods'
          ? client.indexExternalMods([], source.dir, [], effectiveLocale)
          : client.indexExternalMods([source.dir], null, [source.dir], effectiveLocale)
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
  const targetPath = resolveValidatedExportTargetPath(initialTargetPath, targetRoot);
  if (!targetPath) {
    return null;
  }

  const vanillaIndex = client.getIndex();
  const captured: { result: ExportModSptIdsResult | null } = { result: null };
  let editStatus: 'applied' | 'unchanged' | 'failed' = 'failed';

  try {
    const editResult = await applySafeWorkspaceJsoncEdit(
      targetPath,
      targetRoot,
      (existingText) => {
        const next = exportModToSptIdsJsonc({
          existingText,
          extracted: indexed.entities,
          vanillaCatalogHasId: vanillaIndex ? (id) => vanillaIndex.hasCatalogId(id) : undefined,
          resolveVanillaEntity: vanillaIndex ? (id) => vanillaIndex.get(id) : undefined,
          overwriteExisting: arg?.overwriteExisting ?? false,
        });
        captured.result = next;
        if (next.addedCount === 0 && next.updatedCount === 0) {
          return null;
        }
        return next.text;
      },
      { maxBytes: MAX_SPTIDS_FILE_BYTES }
    );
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

  const hasWarnings = indexed.warnings.length > 0;
  const warningSuffix = hasWarnings
    ? ` (${indexed.warnings.length} scan warning(s) — see Output)`
    : '';

  if (exportedResult.addedCount === 0 && exportedResult.updatedCount === 0) {
    const hint =
      exportedResult.skippedExistingCount === 0 && exportedResult.skippedVanillaCount === 0
        ? ' Scans WTT db/*, JSON/JSONC templates, C# NewItemFromCloneDetails, and .sptids* files (not compiled .dlls).'
        : '';
    const msg = `SPT ID Lens: No new custom IDs to export (${exportedResult.skippedExistingCount} existing, ${exportedResult.skippedVanillaCount} vanilla skipped).${warningSuffix}${hint}`;
    if (hasWarnings) {
      void vscode.window.showWarningMessage(msg, 'Show Output').then((choice) => {
        if (choice === 'Show Output') {
          output.show(true);
        }
      });
    } else {
      void vscode.window.showInformationMessage(msg);
    }
    return {
      targetPath,
      addedCount: 0,
      updatedCount: 0,
      skippedExistingCount: exportedResult.skippedExistingCount,
      skippedVanillaCount: exportedResult.skippedVanillaCount,
      warnings: indexed.warnings,
    };
  }

  if (editStatus === 'failed') {
    void vscode.window.showErrorMessage(`SPT ID Lens: Failed to write ${targetPath}.`);
    return null;
  }

  await workspaceContext.refresh();

  const summaryMsg = `SPT ID Lens: Exported ${exportedResult.addedCount} added, ${exportedResult.updatedCount} updated custom ID(s) to .sptids.jsonc (${exportedResult.skippedExistingCount} existing, ${exportedResult.skippedVanillaCount} vanilla skipped).${warningSuffix}`;
  const toastPromise = hasWarnings
    ? vscode.window.showWarningMessage(summaryMsg, 'Open .sptids.jsonc', 'Show Output')
    : vscode.window.showInformationMessage(summaryMsg, 'Open .sptids.jsonc');
  void toastPromise.then((choice) => {
    if (choice === 'Open .sptids.jsonc') {
      void openFileSafely(targetPath);
    } else if (choice === 'Show Output') {
      output.show(true);
    }
  });

  return {
    targetPath,
    addedCount: exportedResult.addedCount,
    updatedCount: exportedResult.updatedCount,
    skippedExistingCount: exportedResult.skippedExistingCount,
    skippedVanillaCount: exportedResult.skippedVanillaCount,
    warnings: indexed.warnings,
  };
}
