import { join } from 'node:path';
import * as vscode from 'vscode';
import { isSafeLocaleCode } from '../core/sptLoader.js';
import type { IndexClient } from './indexClient.js';
import { getWorkspaceFolderPaths, readSettings } from './onboarding.js';

export type McpConfigFormat = 'mcpServers' | 'vscode';

export interface McpConfigBuildOptions {
  mcpScriptPath: string;
  dataSource?: string;
  locale?: string;
  workspaceFolders?: readonly string[];
  format?: McpConfigFormat;
}

export interface CopyMcpConfigArgs {
  format?: McpConfigFormat;
}

export function buildMcpServerConfigJson(options: McpConfigBuildOptions): string {
  const args: string[] = [options.mcpScriptPath];
  const dataSource = options.dataSource?.trim();
  if (dataSource && dataSource.length > 0) {
    args.push('--data-source', dataSource);
  }
  const locale = options.locale?.trim();
  if (locale && locale.length > 0 && locale !== 'en' && isSafeLocaleCode(locale)) {
    args.push('--locale', locale);
  }
  for (const folder of options.workspaceFolders ?? []) {
    const clean = folder.trim();
    if (clean.length > 0) {
      args.push('--workspace', clean);
    }
  }

  if (options.format === 'vscode') {
    return `${JSON.stringify(
      {
        servers: {
          'spt-id-lens': {
            type: 'stdio',
            command: 'node',
            args,
          },
        },
      },
      null,
      2
    )}\n`;
  }

  return `${JSON.stringify(
    {
      mcpServers: {
        'spt-id-lens': {
          command: 'node',
          args,
        },
      },
    },
    null,
    2
  )}\n`;
}

export async function runCopyMcpConfig(
  extensionPath: string,
  client: IndexClient,
  arg?: CopyMcpConfigArgs
): Promise<string> {
  const settings = readSettings();
  const activeIndex = client.getIndex();
  const dataSource = activeIndex?.summary.source.rootPath || settings.dataSource || undefined;
  const locale = activeIndex?.summary.locale || settings.locale || 'en';
  const workspaceFolders = vscode.workspace.isTrusted ? getWorkspaceFolderPaths() : [];
  const format: McpConfigFormat = arg?.format === 'vscode' ? 'vscode' : 'mcpServers';

  const mcpScriptPath = join(extensionPath, 'dist', 'mcp-server.js');
  const buildOpts: McpConfigBuildOptions = {
    mcpScriptPath,
    dataSource,
    locale,
    workspaceFolders,
    format,
  };
  const json = buildMcpServerConfigJson(buildOpts);

  await vscode.env.clipboard.writeText(json);
  const notes: string[] = [];
  if (!dataSource) {
    notes.push('--data-source omitted (select a data source or add it manually)');
  }
  if (workspaceFolders.length === 0) {
    notes.push(
      vscode.workspace.isTrusted
        ? '--workspace omitted (no workspace folder open)'
        : '--workspace omitted (Restricted Mode)'
    );
  }
  const suffix = notes.length > 0 ? ` Note: ${notes.join('; ')}.` : '';
  if (format === 'vscode') {
    void vscode.window.showInformationMessage(
      `SPT ID Lens: Copied VS Code .vscode/mcp.json config ("servers") to clipboard. Re-copy after extension updates.${suffix}`
    );
  } else {
    void vscode.window
      .showInformationMessage(
        `SPT ID Lens: Copied MCP config ("mcpServers" for Claude/Cursor/Antigravity). Re-copy after extension updates.${suffix}`,
        'Copy for VS Code (.vscode/mcp.json)'
      )
      .then((choice) => {
        if (choice === 'Copy for VS Code (.vscode/mcp.json)') {
          const vsJson = buildMcpServerConfigJson({ ...buildOpts, format: 'vscode' });
          void vscode.env.clipboard.writeText(vsJson).then(() => {
            vscode.window.setStatusBarMessage(
              'SPT ID Lens: Copied VS Code .vscode/mcp.json config ("servers")',
              3000
            );
          });
        }
      });
  }
  return json;
}
