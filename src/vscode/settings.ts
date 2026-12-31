import * as vscode from 'vscode';
import { hasUncOrDeviceTarget } from '../core/fsSecurity.js';
import { isSafeLocaleCode } from '../core/paths.js';
import { detectSptWorkspaceSignal } from '../core/workspaceSignal.js';
import type { DataSourceOrigin } from './indexClient.js';

const LEGACY_HIGHLIGHTER_SECTIONS = [
  'spt-id-highlighter',
  'sptushonka-id-highlighter',
] as const;

export interface ExtensionSettings {
  dataSource: string;
  locale: string;
  autoDetect: boolean;
  inlineLabelsEnabled: boolean;
  diagnosticsEnabled: boolean;
  extraIdFiles: string[];
  indexInstalledMods: boolean;
}

const RESTRICTED_WORKSPACE_SETTINGS: ReadonlySet<string> = new Set([
  'dataSource',
  'extraIdFiles',
  'indexInstalledMods',
]);

export function affectsLegacyHighlighterLocale(e: vscode.ConfigurationChangeEvent): boolean {
  return LEGACY_HIGHLIGHTER_SECTIONS.some((section) =>
    e.affectsConfiguration(`${section}.language`)
  );
}

export function formatSourceOriginHint(origin: DataSourceOrigin): string {
  switch (origin) {
    case 'env':
      return 'auto-detected: SPT_DATA_DIR';
    case 'dotenv':
      return 'auto-detected: .env';
    case 'workspace-parent':
    case 'drive-probe':
      return 'auto-detected';
    case 'configured':
    case 'unknown':
      return 'configured';
  }
}

export function getActiveConfigResource(): vscode.Uri | undefined {
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri) {
    const folder = vscode.workspace.getWorkspaceFolder(activeUri);
    if (folder) {
      return folder.uri;
    }
  }
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0]?.uri;
  }
  const isTrusted = vscode.workspace.isTrusted;
  for (const folder of folders) {
    const folderDataSource = isTrusted
      ? vscode.workspace
          .getConfiguration('sptIdLens', folder.uri)
          .inspect<string>('dataSource')
          ?.workspaceFolderValue?.trim()
      : undefined;
    if (folderDataSource && !hasUncOrDeviceTarget(folderDataSource)) {
      return folder.uri;
    }
    if (
      folder.uri.scheme === 'file' &&
      detectSptWorkspaceSignal({ workspaceFolders: [folder.uri.fsPath] }).isSptWorkspace
    ) {
      return folder.uri;
    }
  }
  return folders[0]?.uri;
}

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

function hasExplicitInspectedString(
  inspected:
    | {
        globalValue?: string;
        workspaceValue?: string;
        workspaceFolderValue?: string;
        globalLanguageValue?: string;
        workspaceLanguageValue?: string;
        workspaceFolderLanguageValue?: string;
      }
    | undefined
): boolean {
  const values = [
    inspected?.workspaceFolderLanguageValue,
    inspected?.workspaceLanguageValue,
    inspected?.globalLanguageValue,
    inspected?.workspaceFolderValue,
    inspected?.workspaceValue,
    inspected?.globalValue,
  ];
  return values.some((v) => typeof v === 'string' && v.trim().length > 0);
}

/**
 * Resolves the effective locale: explicit `sptIdLens.locale` wins; otherwise falls back
 * read-only to `spt-id-highlighter.language` (or `sptushonka-id-highlighter.language`)
 * when validated by `isSafeLocaleCode`, defaulting to `'en'`.
 */
function readEffectiveLocale(resource?: vscode.Uri): string {
  const effectiveResource = resource ?? getActiveConfigResource();
  const cfg = vscode.workspace.getConfiguration('sptIdLens', effectiveResource);
  const inspected = cfg.inspect<string>('locale');

  if (hasExplicitInspectedString(inspected)) {
    const explicit = cfg.get<string>('locale', 'en').trim();
    if (explicit.length > 0) {
      return explicit;
    }
  }

  for (const legacySection of LEGACY_HIGHLIGHTER_SECTIONS) {
    const legacyRaw = vscode.workspace
      .getConfiguration(legacySection, effectiveResource)
      .get<unknown>('language');
    if (typeof legacyRaw === 'string') {
      const candidate = legacyRaw.trim();
      if (candidate.length > 0 && isSafeLocaleCode(candidate)) {
        return candidate;
      }
    }
  }

  return cfg.get<string>('locale', 'en').trim() || 'en';
}

export function readSettings(resource?: vscode.Uri): ExtensionSettings {
  const effectiveResource = resource ?? getActiveConfigResource();
  const cfg = vscode.workspace.getConfiguration('sptIdLens', effectiveResource);
  const isTrusted = vscode.workspace.isTrusted;
  const rawExtra = cfg.get<unknown>('extraIdFiles', []);
  const extraIdFiles =
    isTrusted && Array.isArray(rawExtra)
      ? rawExtra
          .filter((v): v is string => typeof v === 'string')
          .map((v) => v.trim())
          .filter((v) => v.length > 0)
      : [];
  const inspectedDataSource = cfg.inspect<unknown>('dataSource');
  const rawDataSource: unknown = isTrusted
    ? cfg.get<unknown>('dataSource', '')
    : inspectedDataSource?.globalValue;
  return {
    dataSource: typeof rawDataSource === 'string' ? rawDataSource.trim() : '',
    locale: readEffectiveLocale(effectiveResource),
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
 * in unrelated non-SPT workspaces. Pass `{ ignoreTrust: true }` strictly for logging/notice
 * hygiene checks in Restricted Mode.
 */
export function readWorkspaceScopedDataSource(
  options: { ignoreTrust?: boolean } = {}
): string | undefined {
  if (!options.ignoreTrust && !vscode.workspace.isTrusted) {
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
