import * as vscode from 'vscode';
import { isUncOrDevicePath } from '../core/fsSecurity.js';
import { discoverSptInstallsDetailed, selectAutoDetectedInstall } from '../core/paths.js';
import { loadAndReport, runSelectDataSource } from './dataSourceCommands.js';
import type { IndexClient } from './indexClient.js';
import {
  getWorkspaceFolderPaths,
  readSettings,
  readWorkspaceScopedDataSource,
} from './settings.js';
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
  const resolution = selectAutoDetectedInstall(report);

  // 1. Honor valid explicit SPT_DATA_DIR / trusted .env even when other drive installs exist
  if (resolution.kind === 'selected' && resolution.reason === 'explicit') {
    const chosen = resolution.install;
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

  // 3. Unique workspace-parent install or single auto-detected install
  if (resolution.kind === 'selected') {
    const chosen = resolution.install;
    output.appendLine(
      resolution.reason === 'workspace-parent'
        ? `[SPT ID Lens] Auto-detected enclosing workspace SPT data source: ${chosen.dataRoot}`
        : `[SPT ID Lens] Auto-detected SPT data source: ${chosen.dataRoot}`
    );
    client.setSourceOrigin(chosen.origin);
    await loadAndReport(client, chosen.dataRoot, settings.locale, output, {
      notifyOnError,
      tracker,
    });
    maybeShowDualInstallNotice(context, signal.isSptWorkspace, output, tracker);
    return;
  }

  // 4. Multiple ambiguous auto-detected installs -> prompt once per session strictly in trusted SPT workspaces
  if (resolution.kind === 'ambiguous') {
    await vscode.commands.executeCommand('setContext', 'sptIdLens.hasDataSource', false);
    client.setUnconfigured({ discoveredInstallCount: resolution.installs.length });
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
            `SPT ID Lens found ${resolution.installs.length} local SPT installations. Choose which one to use.`,
            'Select Data Source',
            "Don't Show Again"
          )
          .then((choice) => {
            if (choice === 'Select Data Source') {
              void runSelectDataSource(client, output, resolution.installs, undefined, tracker);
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
    if (readWorkspaceScopedDataSource({ ignoreTrust: true })) {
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
          'SPT ID Lens: No local SPT installation was found. Select your SPT install folder (or a portable .json.gz snapshot) to enable item names, hover stats, and unknown-ID checks.',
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
