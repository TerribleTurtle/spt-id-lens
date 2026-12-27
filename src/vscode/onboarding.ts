import * as vscode from 'vscode';
import { discoverSptInstalls } from '../core/paths.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

const PROMPTED_MULTI_KEY = 'sptIdLens.promptedMultiInstalls';

export interface ExtensionSettings {
  dataSource: string;
  locale: string;
  autoDetect: boolean;
  inlineLabelsEnabled: boolean;
  diagnosticsEnabled: boolean;
  extraIdFiles: string[];
  indexInstalledMods: boolean;
}

export interface SelectDataSourceArgs {
  sourcePath?: string;
}

export interface SelectLocaleArgs {
  locale?: string;
}

export function getActiveConfigResource(): vscode.Uri | undefined {
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri) {
    const folder = vscode.workspace.getWorkspaceFolder(activeUri);
    if (folder) {
      return folder.uri;
    }
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri;
}

const RESTRICTED_WORKSPACE_SETTINGS: ReadonlySet<string> = new Set([
  'dataSource',
  'extraIdFiles',
  'indexInstalledMods',
]);

export function resolveSettingUpdateTarget(
  cfg: vscode.WorkspaceConfiguration,
  key: string,
  options: { defaultToWorkspace?: boolean; resource?: vscode.Uri } = {}
): vscode.ConfigurationTarget {
  // Restricted settings are ignored at Workspace/WorkspaceFolder scope in Restricted Mode.
  if (!vscode.workspace.isTrusted && RESTRICTED_WORKSPACE_SETTINGS.has(key)) {
    return vscode.ConfigurationTarget.Global;
  }
  const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
  const inspected = cfg.inspect(key);

  if (hasWorkspace && options.resource && inspected?.workspaceFolderValue !== undefined) {
    return vscode.ConfigurationTarget.WorkspaceFolder;
  }
  if (hasWorkspace && inspected?.workspaceValue !== undefined) {
    return vscode.ConfigurationTarget.Workspace;
  }
  if (options.defaultToWorkspace && hasWorkspace) {
    return vscode.ConfigurationTarget.Workspace;
  }
  return vscode.ConfigurationTarget.Global;
}

export function readSettings(resource?: vscode.Uri): ExtensionSettings {
  const cfg = vscode.workspace.getConfiguration('sptIdLens', resource ?? getActiveConfigResource());
  const isTrusted = vscode.workspace.isTrusted;
  const rawExtra = cfg.get<unknown>('extraIdFiles', []);
  const extraIdFiles =
    isTrusted && Array.isArray(rawExtra)
      ? rawExtra
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter((v) => v.length > 0)
      : [];
  return {
    dataSource: cfg.get<string>('dataSource', '').trim(),
    locale: cfg.get<string>('locale', 'en').trim() || 'en',
    autoDetect: cfg.get<boolean>('autoDetect', true),
    inlineLabelsEnabled: cfg.get<boolean>('inlineLabels.enabled', true),
    diagnosticsEnabled: cfg.get<boolean>('diagnostics.enabled', true),
    extraIdFiles,
    indexInstalledMods: isTrusted && cfg.get<boolean>('indexInstalledMods', false),
  };
}

/**
 * Reads `sptIdLens.dataSource` strictly from Workspace or that specific WorkspaceFolder scope
 * (never Global/User scope and never a sibling folder's `workspaceFolderValue`).
 */
export function readWorkspaceDataSourceForFolder(folderUri: vscode.Uri): string | undefined {
  if (!vscode.workspace.isTrusted) {
    return undefined;
  }
  const folderInspect = vscode.workspace
    .getConfiguration('sptIdLens', folderUri)
    .inspect<string>('dataSource');
  const folderVal = folderInspect?.workspaceFolderValue?.trim();
  if (folderVal) {
    return folderVal;
  }
  const wsVal = folderInspect?.workspaceValue?.trim();
  if (wsVal) {
    return wsVal;
  }
  return undefined;
}

/**
 * Reads `sptIdLens.dataSource` strictly from Workspace or WorkspaceFolder scopes
 * (never Global/User scope) so a user-wide data source never turns on SPT diagnostics
 * in unrelated non-SPT workspaces.
 */
export function readWorkspaceScopedDataSource(): string | undefined {
  if (!vscode.workspace.isTrusted) {
    return undefined;
  }
  const rootInspect = vscode.workspace
    .getConfiguration('sptIdLens')
    .inspect<string>('dataSource');
  const wsVal = rootInspect?.workspaceValue?.trim();
  if (wsVal) {
    return wsVal;
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const folderInspect = vscode.workspace
      .getConfiguration('sptIdLens', folder.uri)
      .inspect<string>('dataSource');
    const val = folderInspect?.workspaceFolderValue?.trim();
    if (val) {
      return val;
    }
  }
  return undefined;
}

export function getWorkspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

export async function initializeDataSource(
  context: vscode.ExtensionContext,
  client: IndexClient,
  output: vscode.OutputChannel
): Promise<void> {
  const settings = readSettings();

  if (settings.dataSource.length > 0) {
    await loadAndReport(client, settings.dataSource, settings.locale, output);
    return;
  }

  if (!settings.autoDetect) {
    client.setUnconfigured();
    await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', false);
    return;
  }

  const discovered = discoverSptInstalls({
    workspaceFolders: vscode.workspace.isTrusted ? getWorkspaceFolderPaths() : [],
    allowWorkspaceDotEnv: vscode.workspace.isTrusted,
  });

  if (discovered.length === 1 && discovered[0]) {
    output.appendLine(`[SPT ID Lens] Auto-detected SPT data source: ${discovered[0]}`);
    await loadAndReport(client, discovered[0], settings.locale, output);
    return;
  }

  if (discovered.length >= 2) {
    await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', false);
    client.setUnconfigured();
    const alreadyPrompted = context.workspaceState.get<boolean>(PROMPTED_MULTI_KEY, false);
    if (!alreadyPrompted) {
      await context.workspaceState.update(PROMPTED_MULTI_KEY, true);
      const choice = await vscode.window.showInformationMessage(
        `SPT ID Lens found ${discovered.length} local SPT installations. Choose which one to index.`,
        'Select Data Source'
      );
      if (choice === 'Select Data Source') {
        await runSelectDataSource(client, output, discovered);
      }
    }
    return;
  }

  client.setUnconfigured();
  await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', false);
}

export async function loadAndReport(
  client: IndexClient,
  sourcePath: string,
  locale: string,
  output: vscode.OutputChannel,
  options: { bypassCache?: boolean } = {}
): Promise<void> {
  await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', true);
  try {
    const index = await client.load(sourcePath, locale, options);
    const s = index.summary;
    output.appendLine(
      `[SPT ID Lens] Loaded ${s.entityCount} entities (${s.catalogIdCount} catalog IDs) from ${s.source.kind} (${s.source.rootPath}) in ${s.elapsedMs} ms (cache=${s.fromCache}, locale=${s.locale}).`
    );
    for (const w of s.warnings) {
      output.appendLine(`[SPT ID Lens] Warning: ${w}`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    output.appendLine(`[SPT ID Lens] Load error: ${msg}`);
    void vscode.window.showErrorMessage(`SPT ID Lens: ${msg}`);
  }
}

function extractExplicitSourcePath(
  arg?: string | SelectDataSourceArgs
): string | undefined {
  if (typeof arg === 'string') {
    const trimmed = arg.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (arg && typeof arg === 'object' && typeof arg.sourcePath === 'string') {
    const trimmed = arg.sourcePath.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function extractExplicitLocale(arg?: string | SelectLocaleArgs): string | undefined {
  if (typeof arg === 'string') {
    const trimmed = arg.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (arg && typeof arg === 'object' && typeof arg.locale === 'string') {
    const trimmed = arg.locale.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

export async function runSelectDataSource(
  client: IndexClient,
  output: vscode.OutputChannel,
  preDiscovered?: readonly string[],
  arg?: string | SelectDataSourceArgs
): Promise<void> {
  let selectedPath = extractExplicitSourcePath(arg);

  if (!selectedPath) {
    const discovered =
      preDiscovered ??
      discoverSptInstalls({
        workspaceFolders: vscode.workspace.isTrusted ? getWorkspaceFolderPaths() : [],
        allowWorkspaceDotEnv: vscode.workspace.isTrusted,
      });

    type PickItem = vscode.QuickPickItem & {
      action: 'folder' | 'snapshot' | 'path';
      path?: string;
    };
    const items: PickItem[] = [
      {
        label: '$(folder-opened) Browse for SPT / SPT_Data folder...',
        description: 'Live SPT installation or SPT_Data directory',
        action: 'folder',
      },
      {
        label: '$(file-zip) Browse for spt-data-diff .json.gz snapshot...',
        description: 'Portable compressed v2 snapshot (English display names)',
        action: 'snapshot',
      },
    ];

    for (const path of discovered) {
      items.push({
        label: `$(database) ${path}`,
        description: 'Auto-detected local SPT installation',
        action: 'path',
        path,
      });
    }

    const picked = await vscode.window.showQuickPick(items, {
      title: 'SPT ID Lens: Select Data Source',
      placeHolder: 'Choose an SPT installation folder, SPT_Data directory, or .json.gz snapshot',
    });
    if (!picked) {
      return;
    }

    if (picked.action === 'path' && picked.path) {
      selectedPath = picked.path;
    } else if (picked.action === 'folder') {
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Select SPT Folder',
      });
      selectedPath = uris?.[0]?.fsPath;
    } else if (picked.action === 'snapshot') {
      const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { 'SPT Snapshot (.json.gz)': ['gz'] },
        openLabel: 'Select Snapshot',
      });
      selectedPath = uris?.[0]?.fsPath;
    }
  }

  if (!selectedPath) {
    return;
  }

  const resource = getActiveConfigResource();
  const cfg = vscode.workspace.getConfiguration('sptIdLens', resource);
  const prevSource = cfg.get<string>('dataSource', '').trim();
  const target = resolveSettingUpdateTarget(cfg, 'dataSource', {
    defaultToWorkspace: true,
    resource,
  });
  await cfg.update('dataSource', selectedPath, target);

  // Changing `sptIdLens.dataSource` fires `onDidChangeConfiguration`, which triggers `loadAndReport`.
  // Only invoke directly when the setting value did not change (e.g. re-selecting the same source).
  if (prevSource === selectedPath.trim()) {
    const settings = readSettings(resource);
    await loadAndReport(client, selectedPath, settings.locale, output);
  }
}

export async function runSelectLocale(
  client: IndexClient,
  output: vscode.OutputChannel,
  arg?: string | SelectLocaleArgs
): Promise<void> {
  const index = client.getIndex();
  if (!index) {
    void vscode.window.showInformationMessage(
      'SPT ID Lens: Select a data source first to choose a locale.'
    );
    return;
  }

  const explicitLocale = extractExplicitLocale(arg);

  if (index.summary.source.kind === 'snapshot') {
    if (explicitLocale) {
      output.appendLine(
        `[SPT ID Lens] Ignored programmatic locale "${explicitLocale}" because active source is a snapshot (English only).`
      );
      return;
    }
    const action = await vscode.window.showInformationMessage(
      'Snapshots store English display names only. Switch to a live SPT_Data folder to use other locales.',
      'Select SPT_Data Folder'
    );
    if (action === 'Select SPT_Data Folder') {
      await runSelectDataSource(client, output);
    }
    return;
  }

  const locales = index.summary.availableLocales;
  if (locales.length === 0) {
    void vscode.window.showWarningMessage(
      'SPT ID Lens: No locale files found under database/locales/global/.'
    );
    return;
  }

  const currentLocale = index.summary.locale;
  let chosenLocale: string | undefined;

  if (explicitLocale) {
    chosenLocale = locales.find((loc) => loc.toLowerCase() === explicitLocale.toLowerCase());
    if (!chosenLocale) {
      output.appendLine(
        `[SPT ID Lens] Locale "${explicitLocale}" is not available (available: ${locales.join(', ')}).`
      );
      return;
    }
  } else {
    const picked = await vscode.window.showQuickPick(
      locales.map((loc) => ({
        label: loc,
        description: loc === currentLocale ? '(active)' : undefined,
      })),
      {
        title: 'SPT ID Lens: Select Locale',
        placeHolder: `Current locale: ${currentLocale}`,
      }
    );
    chosenLocale = picked?.label;
  }

  if (!chosenLocale) {
    return;
  }

  const resource = getActiveConfigResource();
  const cfg = vscode.workspace.getConfiguration('sptIdLens', resource);
  const prevLocale = cfg.get<string>('locale', 'en').trim() || 'en';
  const target = resolveSettingUpdateTarget(cfg, 'locale', { resource });
  await cfg.update('locale', chosenLocale, target);

  // `onDidChangeConfiguration` triggers the reload when the locale changes.
  if (prevLocale === chosenLocale) {
    await loadAndReport(client, index.summary.source.rootPath, chosenLocale, output);
  }
}

export async function runReloadDatabase(
  client: IndexClient,
  output: vscode.OutputChannel,
  workspaceContext?: WorkspaceContext
): Promise<void> {
  const settings = readSettings();
  const currentSource =
    settings.dataSource ||
    client.getIndex()?.summary.source.rootPath ||
    '';

  if (!currentSource) {
    await runSelectDataSource(client, output);
    return;
  }

  await Promise.all([
    loadAndReport(client, currentSource, settings.locale, output, { bypassCache: true }),
    workspaceContext
      ? workspaceContext.refresh({ forceSelfIds: true, forceExternalMods: true })
      : Promise.resolve(),
  ]);
}
