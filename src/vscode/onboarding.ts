import * as vscode from 'vscode';
import {
  discoverSptInstallsDetailed,
  formatInstallLabel,
  formatLocaleDisplayName,
  resolveInstalledModsDir,
  type DiscoveredSptInstall,
} from '../core/paths.js';
import { isUncOrDevicePath } from '../core/scanner.js';
import { isSafeLocaleCode } from '../core/sptLoader.js';
import type { DataSourceOrigin, IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

const DISMISSED_MULTI_INSTALL_KEY = 'sptIdLens.dismissedMultiInstallNotice';
const PROMPTED_ZERO_KEY = 'sptIdLens.promptedZeroInstalls';
const DISMISSED_NO_INSTALL_KEY = 'sptIdLens.dismissedNoInstallNotice';
const WARNED_STALE_ENV_KEY = 'sptIdLens.warnedStaleSptDataDir';
const DISMISSED_DUAL_INSTALL_KEY = 'sptIdLens.dismissedDualInstallNotice';

const LEGACY_CONFLICT_EXTENSIONS: ReadonlyArray<{ id: string; displayName: string }> = [
  { id: 'drakiaxyz.sptushonka-id-highlighter', displayName: 'SPTushonka ID Highlighter' },
  { id: 'refringe.spt-id-highlighter', displayName: 'SPT ID Highlighter' },
];

export type OnboardingNoticeKind =
  | 'stale-spt-data-dir'
  | 'multi-installs'
  | 'zero-installs'
  | 'dual-install'
  | 'load-error';

export interface OnboardingNoticeTracker {
  shown: OnboardingNoticeKind[];
  dualInstallNoticedInSession: boolean;
  multiInstallNoticedInSession: boolean;
  /** Tracks a user-initiated `Select Data Source` path so `onDidChangeConfiguration` surfaces load errors even outside SPT workspaces. */
  pendingExplicitDataSource?: string;
}

export function createOnboardingNoticeTracker(): OnboardingNoticeTracker {
  return {
    shown: [],
    dualInstallNoticedInSession: false,
    multiInstallNoticedInSession: false,
  };
}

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
  scope?: 'global' | 'workspace';
}

export interface SelectLocaleArgs {
  locale?: string;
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
export function readEffectiveLocale(resource?: vscode.Uri): string {
  const effectiveResource = resource ?? getActiveConfigResource();
  const cfg = vscode.workspace.getConfiguration('sptIdLens', effectiveResource);
  const inspected = cfg.inspect<string>('locale');

  if (hasExplicitInspectedString(inspected)) {
    const explicit = cfg.get<string>('locale', 'en').trim();
    if (explicit.length > 0) {
      return explicit;
    }
  }

  for (const legacySection of ['spt-id-highlighter', 'sptushonka-id-highlighter'] as const) {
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
  return {
    dataSource: cfg.get<string>('dataSource', '').trim(),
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

/**
 * Checks whether a workspace/folder-level `sptIdLens.dataSource` exists even when
 * Restricted Mode is currently blocking it (strictly for logging/notice hygiene).
 */
function hasTrustGatedWorkspaceDataSource(): boolean {
  const rootInspect = vscode.workspace
    .getConfiguration('sptIdLens')
    .inspect<string>('dataSource');
  if (rootInspect?.workspaceValue?.trim()) {
    return true;
  }
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const folderInspect = vscode.workspace
      .getConfiguration('sptIdLens', folder.uri)
      .inspect<string>('dataSource');
    if (folderInspect?.workspaceFolderValue?.trim()) {
      return true;
    }
  }
  return false;
}

export function getWorkspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
}

function maybeShowDualInstallNotice(
  context: vscode.ExtensionContext,
  isSptWorkspace: boolean,
  output: vscode.OutputChannel,
  tracker?: OnboardingNoticeTracker
): void {
  if (!isSptWorkspace || !vscode.workspace.isTrusted) {
    return;
  }
  if (tracker?.dualInstallNoticedInSession) {
    return;
  }
  if (context.globalState.get<boolean>(DISMISSED_DUAL_INSTALL_KEY, false)) {
    return;
  }

  const enabledConflicts = LEGACY_CONFLICT_EXTENSIONS.filter(
    (entry) => vscode.extensions.getExtension(entry.id) !== undefined
  );
  if (enabledConflicts.length === 0) {
    return;
  }

  const primary = enabledConflicts[0]!;
  const names = enabledConflicts.map((e) => e.displayName).join(' and ');
  output.appendLine(
    `[SPT ID Lens] Detected enabled companion highlighter extension(s): ${enabledConflicts.map((e) => e.id).join(', ')}.`
  );

  if (tracker) {
    tracker.dualInstallNoticedInSession = true;
    tracker.shown.push('dual-install');
  }

  void vscode.window
    .showInformationMessage(
      `SPT ID Lens: ${names} is also enabled. Keeping both enabled shows duplicate hovers on SPT IDs.`,
      'Show Extension',
      "Don't Show Again"
    )
    .then((choice) => {
      if (choice === 'Show Extension') {
        void vscode.commands.executeCommand(
          'workbench.extensions.search',
          `@id:${primary.id}`
        );
      } else if (choice === "Don't Show Again") {
        void context.globalState.update(DISMISSED_DUAL_INSTALL_KEY, true);
      }
    });
}

export async function initializeDataSource(
  context: vscode.ExtensionContext,
  client: IndexClient,
  output: vscode.OutputChannel,
  workspaceContext: WorkspaceContext,
  tracker?: OnboardingNoticeTracker
): Promise<void> {
  const signal = await workspaceContext.ensureSignalReady({ forceRecompute: true });
  const notifyOnError = signal.isSptWorkspace && vscode.workspace.isTrusted;
  const settings = readSettings();

  if (settings.dataSource.length > 0) {
    client.setSourceOrigin('configured');
    await loadAndReport(client, settings.dataSource, settings.locale, output, {
      notifyOnError,
      tracker,
    });
    maybeShowDualInstallNotice(context, signal.isSptWorkspace, output, tracker);
    return;
  }

  if (!settings.autoDetect) {
    client.setUnconfigured();
    await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', false);
    maybeShowDualInstallNotice(context, signal.isSptWorkspace, output, tracker);
    return;
  }

  const report = discoverSptInstallsDetailed({
    workspaceFolders: vscode.workspace.isTrusted ? getWorkspaceFolderPaths() : [],
    allowWorkspaceDotEnv: vscode.workspace.isTrusted,
  });

  // 1. Honor valid explicit SPT_DATA_DIR / trusted .env even when other drive installs exist
  if (report.explicitMatches.length >= 1 && report.explicitMatches[0]) {
    const chosen = report.explicitMatches[0];
    output.appendLine(
      `[SPT ID Lens] Using explicit SPT data source (${chosen.origin}): ${chosen.dataRoot}`
    );
    client.setSourceOrigin(chosen.origin);
    await loadAndReport(client, chosen.dataRoot, settings.locale, output, {
      notifyOnError,
      tracker,
    });
    maybeShowDualInstallNotice(context, signal.isSptWorkspace, output, tracker);
    return;
  }

  // 2. Log and warn once (in trusted SPT workspaces) on stale/invalid explicit SPT_DATA_DIR / .env
  let staleWarningShown = false;
  if (report.staleExplicitPaths.length > 0) {
    for (const stale of report.staleExplicitPaths) {
      const reason = isUncOrDevicePath(stale.rawValue)
        ? 'UNC and Windows device paths are blocked'
        : `no SPT database/ directory found at ${stale.resolvedPath}`;
      output.appendLine(
        `[SPT ID Lens] Ignoring stale ${stale.origin === 'env' ? 'SPT_DATA_DIR' : 'workspace .env SPT_DATA_DIR'}: "${stale.rawValue}" (${reason}).`
      );
    }
    if (signal.isSptWorkspace && vscode.workspace.isTrusted) {
      const firstStale = report.staleExplicitPaths[0]!;
      const staleKey = `${firstStale.origin}:${firstStale.rawValue}`;
      const lastWarned = context.workspaceState.get<string>(WARNED_STALE_ENV_KEY, '');
      if (lastWarned !== staleKey) {
        await context.workspaceState.update(WARNED_STALE_ENV_KEY, staleKey);
        staleWarningShown = true;
        tracker?.shown.push('stale-spt-data-dir');
        const sourceName =
          firstStale.origin === 'env' ? 'SPT_DATA_DIR' : 'workspace .env SPT_DATA_DIR';
        const detailMsg = isUncOrDevicePath(firstStale.rawValue)
          ? `SPT ID Lens: ${sourceName} points to blocked UNC/device path "${firstStale.rawValue}".`
          : `SPT ID Lens: ${sourceName} points to "${firstStale.rawValue}", which does not contain an SPT database/ directory.`;
        void vscode.window
          .showWarningMessage(detailMsg, 'Select Data Source')
          .then((choice) => {
            if (choice === 'Select Data Source') {
              void runSelectDataSource(client, output, report.installs, undefined, tracker);
            }
          });
      }
    }
  }

  // 3. Single auto-detected install
  if (report.installs.length === 1 && report.installs[0]) {
    const only = report.installs[0];
    output.appendLine(`[SPT ID Lens] Auto-detected SPT data source: ${only.dataRoot}`);
    client.setSourceOrigin(only.origin);
    await loadAndReport(client, only.dataRoot, settings.locale, output, {
      notifyOnError,
      tracker,
    });
    maybeShowDualInstallNotice(context, signal.isSptWorkspace, output, tracker);
    return;
  }

  // 4. Multiple auto-detected installs -> prompt once per session strictly in trusted SPT workspaces
  if (report.installs.length >= 2) {
    await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', false);
    client.setUnconfigured();
    if (signal.isSptWorkspace && vscode.workspace.isTrusted) {
      const dismissed = context.globalState.get<boolean>(DISMISSED_MULTI_INSTALL_KEY, false);
      const shownThisSession = tracker?.multiInstallNoticedInSession ?? false;
      if (!dismissed && !shownThisSession) {
        if (tracker) {
          tracker.multiInstallNoticedInSession = true;
        }
        tracker?.shown.push('multi-installs');
        void vscode.window
          .showInformationMessage(
            `SPT ID Lens found ${report.installs.length} local SPT installations. Choose which one to use.`,
            'Select Data Source',
            "Don't Show Again"
          )
          .then((choice) => {
            if (choice === 'Select Data Source') {
              void runSelectDataSource(client, output, report.installs, undefined, tracker);
            } else if (choice === "Don't Show Again") {
              void context.globalState.update(DISMISSED_MULTI_INSTALL_KEY, true);
            }
          });
      }
    }
    maybeShowDualInstallNotice(context, signal.isSptWorkspace, output, tracker);
    return;
  }

  // 5. Zero installs found -> stay quiet outside trusted SPT workspaces (and in Restricted Mode)
  client.setUnconfigured();
  await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', false);

  if (!vscode.workspace.isTrusted) {
    if (hasTrustGatedWorkspaceDataSource()) {
      output.appendLine(
        '[SPT ID Lens] Workspace sptIdLens.dataSource is disabled in Restricted Mode. Trust this workspace or configure a Global data source.'
      );
    }
    return;
  }

  if (signal.isSptWorkspace && !staleWarningShown) {
    const dismissed = context.globalState.get<boolean>(DISMISSED_NO_INSTALL_KEY, false);
    const alreadyPrompted = context.workspaceState.get<boolean>(PROMPTED_ZERO_KEY, false);
    if (!dismissed && !alreadyPrompted) {
      await context.workspaceState.update(PROMPTED_ZERO_KEY, true);
      tracker?.shown.push('zero-installs');
      void vscode.window
        .showInformationMessage(
          'SPT ID Lens: No local SPT installation was found. Select an SPT_Data folder or a portable .json.gz snapshot to enable ID hover and diagnostics.',
          'Select Data Source',
          "Don't Show Again"
        )
        .then((choice) => {
          if (choice === 'Select Data Source') {
            void runSelectDataSource(client, output, [], undefined, tracker);
          } else if (choice === "Don't Show Again") {
            void context.globalState.update(DISMISSED_NO_INSTALL_KEY, true);
          }
        });
    }
  }

  maybeShowDualInstallNotice(context, signal.isSptWorkspace, output, tracker);
}

export async function loadAndReport(
  client: IndexClient,
  sourcePath: string,
  locale: string,
  output: vscode.OutputChannel,
  options: {
    bypassCache?: boolean;
    notifyOnError?: boolean;
    tracker?: OnboardingNoticeTracker;
  } = {}
): Promise<void> {
  await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', true);
  try {
    const index = await client.load(sourcePath, locale, {
      bypassCache: options.bypassCache,
    });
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
    const status = client.getStatus();
    if (
      options.notifyOnError === false ||
      status.state !== 'error' ||
      (status.sourcePath.length > 0 && status.sourcePath !== sourcePath)
    ) {
      return;
    }
    options.tracker?.shown.push('load-error');
    void vscode.window
      .showErrorMessage(
        `SPT ID Lens: ${msg}`,
        'Select Data Source',
        'Show Output',
        'Retry'
      )
      .then((choice) => {
        if (choice === 'Select Data Source') {
          void runSelectDataSource(client, output, undefined, undefined, options.tracker);
        } else if (choice === 'Show Output') {
          output.show(true);
        } else if (choice === 'Retry') {
          void loadAndReport(client, sourcePath, locale, output, {
            bypassCache: true,
            notifyOnError: true,
            tracker: options.tracker,
          });
        }
      });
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

function formatPickerOrigin(origin: DiscoveredSptInstall['origin']): string {
  switch (origin) {
    case 'env':
      return 'SPT_DATA_DIR';
    case 'dotenv':
      return 'Workspace .env';
    case 'workspace-parent':
      return 'Workspace parent install';
    case 'drive-probe':
      return 'Auto-detected local SPT install';
  }
}

export async function runSelectDataSource(
  client: IndexClient,
  output: vscode.OutputChannel,
  preDiscovered?: readonly (string | DiscoveredSptInstall)[],
  arg?: string | SelectDataSourceArgs,
  tracker?: OnboardingNoticeTracker
): Promise<void> {
  let selectedPath = extractExplicitSourcePath(arg);
  let explicitScope: 'global' | 'workspace' | undefined =
    arg && typeof arg === 'object' ? arg.scope : undefined;

  if (!selectedPath) {
    const discovered: DiscoveredSptInstall[] = preDiscovered
      ? preDiscovered.map((entry) =>
          typeof entry === 'string'
            ? { dataRoot: entry, origin: 'drive-probe' }
            : entry
        )
      : discoverSptInstallsDetailed({
          workspaceFolders: vscode.workspace.isTrusted ? getWorkspaceFolderPaths() : [],
          allowWorkspaceDotEnv: vscode.workspace.isTrusted,
        }).installs;

    const canSaveWorkspace =
      vscode.workspace.isTrusted && (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
    const btnSaveWorkspace: vscode.QuickInputButton = {
      iconPath: new vscode.ThemeIcon('folder'),
      tooltip: 'Save for this workspace only (.vscode/settings.json)',
    };

    type PickItem = vscode.QuickPickItem & {
      action?: 'folder' | 'snapshot' | 'path';
      path?: string;
    };
    const items: PickItem[] = [];

    if (discovered.length > 0) {
      items.push({
        label: 'Detected Local SPT Installs',
        kind: vscode.QuickPickItemKind.Separator,
      });
      for (const install of discovered) {
        items.push({
          label: `$(database) ${formatInstallLabel(install.dataRoot)}`,
          description: formatPickerOrigin(install.origin),
          detail: install.dataRoot,
          action: 'path',
          path: install.dataRoot,
          buttons: canSaveWorkspace ? [btnSaveWorkspace] : undefined,
        });
      }
    }

    items.push(
      {
        label: 'Browse Manually',
        kind: vscode.QuickPickItemKind.Separator,
      },
      {
        label: '$(folder-opened) Browse for SPT folder...',
        description: 'Pick your SPT install folder or SPT_Data directory',
        action: 'folder',
        buttons: canSaveWorkspace ? [btnSaveWorkspace] : undefined,
      },
      {
        label: '$(file-zip) Browse for .json.gz snapshot...',
        description: 'Portable spt-data-diff v2 snapshot (English display names)',
        detail:
          'Generate offline from any SPT install: spt-data-diff snapshot <SPT_Data> <out.json.gz>',
        action: 'snapshot',
        buttons: canSaveWorkspace ? [btnSaveWorkspace] : undefined,
      }
    );

    const pickResult = await new Promise<{
      item: PickItem;
      scope?: 'workspace';
    } | null>((resolvePick) => {
      const qp = vscode.window.createQuickPick<PickItem>();
      qp.title = 'SPT ID Lens: Select Data Source';
      qp.placeholder =
        discovered.length > 0
          ? 'Pick a detected SPT install (saved as your default) or browse manually'
          : 'Select your local SPT install folder, SPT_Data directory, or .json.gz snapshot';
      qp.items = items;
      qp.matchOnDescription = true;
      qp.matchOnDetail = true;

      let settled = false;
      const finish = (val: { item: PickItem; scope?: 'workspace' } | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        qp.dispose();
        resolvePick(val);
      };

      qp.onDidAccept(() => {
        const chosen = qp.selectedItems[0];
        finish(chosen && chosen.action ? { item: chosen } : null);
      });
      qp.onDidTriggerItemButton((e) => {
        if (e.button === btnSaveWorkspace && e.item.action) {
          finish({ item: e.item, scope: 'workspace' });
        }
      });
      qp.onDidHide(() => finish(null));
      qp.show();
    });

    if (!pickResult) {
      return;
    }
    if (pickResult.scope) {
      explicitScope = pickResult.scope;
    }

    const picked = pickResult.item;
    if (picked.action === 'path' && picked.path) {
      selectedPath = picked.path;
    } else if (picked.action === 'folder') {
      const uris = await vscode.window.showOpenDialog({
        title: 'Select your SPT folder (e.g. C:\\SPT or SPT_Data)',
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Select SPT Folder',
      });
      selectedPath = uris?.[0]?.fsPath;
    } else if (picked.action === 'snapshot') {
      const uris = await vscode.window.showOpenDialog({
        title: 'Select an spt-data-diff .json.gz v2 snapshot',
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

  const trimmedPath = selectedPath.trim();
  const resource = getActiveConfigResource();
  const cfg = vscode.workspace.getConfiguration('sptIdLens', resource);
  const prevSource = cfg.get<string>('dataSource', '').trim();
  const target =
    explicitScope === 'global'
      ? vscode.ConfigurationTarget.Global
      : resolveSettingUpdateTarget(cfg, 'dataSource', {
          defaultToWorkspace: explicitScope === 'workspace',
          resource,
        });
  client.setSourceOrigin('configured');
  if (tracker) {
    tracker.pendingExplicitDataSource = trimmedPath;
  }
  try {
    await cfg.update('dataSource', trimmedPath, target);
  } catch (err) {
    if (tracker?.pendingExplicitDataSource === trimmedPath) {
      tracker.pendingExplicitDataSource = undefined;
    }
    throw err;
  }

  if (!vscode.workspace.isTrusted && hasTrustGatedWorkspaceDataSource()) {
    output.appendLine(
      '[SPT ID Lens] Saved data source to User Settings because this workspace is in Restricted Mode.'
    );
  }

  // Changing `sptIdLens.dataSource` fires `onDidChangeConfiguration`, which triggers `loadAndReport`.
  // Only invoke directly when the setting value did not change (e.g. re-selecting the same source).
  if (prevSource === trimmedPath) {
    if (tracker?.pendingExplicitDataSource === trimmedPath) {
      tracker.pendingExplicitDataSource = undefined;
    }
    const settings = readSettings(resource);
    await loadAndReport(client, trimmedPath, settings.locale, output, {
      notifyOnError: true,
      tracker,
    });
  }
}

export async function runSelectLocale(
  client: IndexClient,
  output: vscode.OutputChannel,
  arg?: string | SelectLocaleArgs,
  tracker?: OnboardingNoticeTracker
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
      await runSelectDataSource(client, output, undefined, undefined, tracker);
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
    const currentFriendly = formatLocaleDisplayName(currentLocale);
    const currentDisplay = currentFriendly
      ? `${currentFriendly} (${currentLocale})`
      : currentLocale;
    type LocalePickItem = vscode.QuickPickItem & { code: string };
    const picked = await vscode.window.showQuickPick<LocalePickItem>(
      locales.map((loc) => {
        const friendly = formatLocaleDisplayName(loc);
        const isActive = loc === currentLocale;
        return {
          label: friendly ?? loc,
          description: friendly
            ? isActive
              ? `${loc} · active`
              : loc
            : isActive
              ? '(active)'
              : undefined,
          code: loc,
        };
      }),
      {
        title: 'SPT ID Lens: Select Locale',
        placeHolder: `Current locale: ${currentDisplay}`,
      }
    );
    chosenLocale = picked?.code;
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
  workspaceContext?: WorkspaceContext,
  tracker?: OnboardingNoticeTracker
): Promise<void> {
  const settings = readSettings();
  const status = client.getStatus();
  const statusSourcePath =
    status.state === 'error' || status.state === 'loading'
      ? status.sourcePath.trim()
      : '';
  const currentSource =
    settings.dataSource ||
    client.getIndex()?.summary.source.rootPath ||
    statusSourcePath ||
    '';

  if (!currentSource) {
    await runSelectDataSource(client, output, undefined, undefined, tracker);
    return;
  }

  await Promise.all([
    loadAndReport(client, currentSource, settings.locale, output, {
      bypassCache: true,
      notifyOnError: true,
      tracker,
    }),
    workspaceContext
      ? workspaceContext.refresh({ forceSelfIds: true, forceExternalMods: true })
      : Promise.resolve(),
  ]);
}

export async function runToggleIndexInstalledMods(
  client: IndexClient,
  output: vscode.OutputChannel,
  tracker?: OnboardingNoticeTracker
): Promise<boolean | null> {
  if (!vscode.workspace.isTrusted) {
    output.appendLine(
      '[SPT ID Lens] Installed mod indexing requires Workspace Trust (Restricted Mode).'
    );
    void vscode.window
      .showWarningMessage(
        'SPT ID Lens: Trust this workspace to index installed user/mods/ folders.',
        'Manage Workspace Trust'
      )
      .then((action) => {
        if (action === 'Manage Workspace Trust') {
          void vscode.commands.executeCommand('workbench.trust.manage');
        }
      });
    return null;
  }

  const resource = getActiveConfigResource();
  const cfg = vscode.workspace.getConfiguration('sptIdLens', resource);
  const current = cfg.get<boolean>('indexInstalledMods', false);
  const next = !current;
  const index = client.getIndex();

  if (next && index?.summary.source.kind === 'snapshot') {
    output.appendLine(
      '[SPT ID Lens] Installed mod indexing requires a live SPT install (not a .json.gz snapshot).'
    );
    void vscode.window
      .showInformationMessage(
        'SPT ID Lens: Installed mod indexing requires a live SPT install (not a .json.gz snapshot).',
        'Select SPT Folder'
      )
      .then((action) => {
        if (action === 'Select SPT Folder') {
          void runSelectDataSource(client, output, undefined, undefined, tracker);
        }
      });
    return null;
  }

  const target = resolveSettingUpdateTarget(cfg, 'indexInstalledMods', { resource });
  await cfg.update('indexInstalledMods', next, target);

  if (next) {
    if (index?.summary.source.kind === 'spt-data') {
      const modsDir = resolveInstalledModsDir(index.summary.source.rootPath);
      if (!modsDir) {
        output.appendLine(
          `[SPT ID Lens] Enabled installed mod indexing, but no user/mods/ folder was found next to "${index.summary.source.rootPath}".`
        );
        void vscode.window.showWarningMessage(
          'SPT ID Lens: Enabled installed mod indexing, but no user/mods/ folder was found next to your SPT_Data folder.'
        );
      } else {
        output.appendLine(`[SPT ID Lens] Installed mod indexing enabled (${modsDir}).`);
        vscode.window.setStatusBarMessage(
          'SPT ID Lens: Indexing installed user/mods/...',
          3000
        );
      }
    } else {
      output.appendLine('[SPT ID Lens] Installed mod indexing enabled.');
      vscode.window.setStatusBarMessage('SPT ID Lens: Installed mod indexing enabled', 2500);
    }
  } else {
    output.appendLine('[SPT ID Lens] Installed mod indexing disabled.');
    vscode.window.setStatusBarMessage('SPT ID Lens: Installed mod indexing disabled', 2500);
  }

  return next;
}
