import { join } from 'node:path';
import * as vscode from 'vscode';
import { isSafeLocaleCode } from '../core/sptLoader.js';
import type { IndexClient } from './indexClient.js';
import { getWorkspaceFolderPaths, readSettings } from './onboarding.js';

export interface McpConfigBuildOptions {
  mcpScriptPath: string;
  dataSource?: string;
  locale?: string;
  workspaceFolders?: readonly string[];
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
  client: IndexClient
): Promise<string> {
  const settings = readSettings();
  const activeIndex = client.getIndex();
  const dataSource = activeIndex?.summary.source.rootPath || settings.dataSource || undefined;
  const locale = activeIndex?.summary.locale || settings.locale || 'en';
  const workspaceFolders = vscode.workspace.isTrusted ? getWorkspaceFolderPaths() : [];

  const mcpScriptPath = join(extensionPath, 'dist', 'mcp-server.js');
  const json = buildMcpServerConfigJson({
    mcpScriptPath,
    dataSource,
    locale,
    workspaceFolders,
  });

  await vscode.env.clipboard.writeText(json);
  void vscode.window.showInformationMessage(
    'SPT ID Lens: Copied offline MCP server config JSON to clipboard.'
  );
  return json;
}
