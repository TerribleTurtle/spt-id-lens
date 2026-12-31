import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import {
  hasUncOrDeviceTarget,
  isSafeExternalDirectory,
  isSafeExternalFile,
} from '../core/fsSecurity.js';
import {
  discoverSptInstallsDetailed,
  formatInstallLabel,
  formatLocaleDisplayName,
  resolveInstalledModsDir,
  type DiscoveredSptInstall,
} from '../core/paths.js';
import type { IndexClient } from './indexClient.js';
import type { OnboardingNoticeTracker } from './onboarding.js';
import {
  getActiveConfigResource,
  getWorkspaceFolderPaths,
  readSettings,
  readWorkspaceScopedDataSource,
  resolveSettingUpdateTarget,
} from './settings.js';
import { requireWorkspaceTrust } from './vscodeUtils.js';
import type { WorkspaceContext } from './workspaceContext.js';

export interface SelectDataSourceArgs {
  sourcePath?: string;
  scope?: 'global' | 'workspace';
}

export interface SelectLocaleArgs {
  locale?: string;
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

/**
 * Resolves a safe local directory URI to seed `showOpenDialog({ defaultUri })` from
 * trust-filtered `sptIdLens.dataSource` (or its parent directory), strictly rejecting
 * UNC/device paths, symlinks, junctions, and inaccessible folders.
 */
export function resolveSafeBrowseDefaultUri(
  rawSourcePath = readSettings().dataSource
): vscode.Uri | undefined {
  const trimmed = rawSourcePath.trim();
  if (trimmed.length === 0 || !isAbsolute(trimmed) || hasUncOrDeviceTarget(trimmed)) {
    return undefined;
  }
  const candidate = resolve(trimmed);
  if (isSafeExternalDirectory(candidate)) {
    return vscode.Uri.file(candidate);
  }

  let existsOnDisk = false;
  try {
    const st = lstatSync(candidate);
    if (st.isSymbolicLink()) {
      return undefined;
    }
    existsOnDisk = true;
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
        ? err.code
        : undefined;
    if (code !== 'ENOENT') {
      return undefined;
    }
  }

  if (existsOnDisk && !isSafeExternalFile(candidate)) {
    return undefined;
  }

  const parentDir = dirname(candidate);
  if (
    parentDir !== candidate &&
    !hasUncOrDeviceTarget(parentDir) &&
    isSafeExternalDirectory(parentDir)
  ) {
    return vscode.Uri.file(parentDir);
  }
  return undefined;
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
      const defaultUri = resolveSafeBrowseDefaultUri();
      const uris = await vscode.window.showOpenDialog({
        title: 'Select your SPT folder (e.g. C:\\SPT or SPT_Data)',
        defaultUri,
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: 'Select SPT Folder',
      });
      selectedPath = uris?.[0]?.fsPath;
    } else if (picked.action === 'snapshot') {
      const defaultUri = resolveSafeBrowseDefaultUri();
      const uris = await vscode.window.showOpenDialog({
        title: 'Select an spt-data-diff .json.gz v2 snapshot',
        defaultUri,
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

  if (!vscode.workspace.isTrusted && readWorkspaceScopedDataSource({ ignoreTrust: true })) {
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
  if (
    !requireWorkspaceTrust(
      'SPT ID Lens: Trust this workspace to index installed user/mods/ folders.',
      {
        output,
        outputMessage:
          '[SPT ID Lens] Installed mod indexing requires Workspace Trust (Restricted Mode).',
      }
    )
  ) {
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
