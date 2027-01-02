import { delimiter } from 'node:path';
import { attachNdjsonStdio, McpServerCore } from './protocol.js';
import { createSptMcpTools, type McpRuntimeConfig } from './tools.js';

const SERVER_NAME = 'spt-id-lens';
const SERVER_VERSION = '1.3.2';

export interface ParsedCliArgs extends McpRuntimeConfig {
  showHelp?: boolean;
  showVersion?: boolean;
}

export function parseMcpCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env
): ParsedCliArgs {
  let dataSource = env['SPT_DATA_DIR']?.trim() || undefined;
  let locale = env['SPT_ID_LENS_LOCALE']?.trim() || 'en';
  let cacheDir = env['SPT_ID_LENS_CACHE_DIR']?.trim() || undefined;
  const allowedWorkspaces: string[] = [];

  const envWorkspaces = env['SPT_ID_LENS_WORKSPACE']?.trim();
  if (envWorkspaces) {
    for (const part of envWorkspaces.split(delimiter)) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        allowedWorkspaces.push(trimmed);
      }
    }
  }

  let showHelp = false;
  let showVersion = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      showHelp = true;
    } else if (arg === '--version' || arg === '-v') {
      showVersion = true;
    } else if (arg === '--data-source') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Missing path after --data-source');
      }
      dataSource = next;
    } else if (arg === '--locale') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Missing locale code after --locale');
      }
      locale = next;
    } else if (arg === '--workspace') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Missing directory path after --workspace');
      }
      allowedWorkspaces.push(next);
    } else if (arg === '--cache-dir') {
      const next = argv[++i];
      if (!next) {
        throw new Error('Missing directory path after --cache-dir');
      }
      cacheDir = next;
    } else {
      throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  return {
    dataSource,
    locale,
    cacheDir,
    allowedWorkspaces,
    showHelp,
    showVersion,
  };
}

function main(): void {
  const parsed = parseMcpCliArgs(process.argv.slice(2));
  if (parsed.showVersion) {
    process.stdout.write(`${SERVER_NAME} ${SERVER_VERSION}\n`);
    return;
  }
  if (parsed.showHelp) {
    process.stderr.write(
      [
        `Usage: spt-id-lens-mcp [options]`,
        ``,
        `Offline NDJSON stdio MCP server over SPT ID Lens pure core.`,
        ``,
        `Options:`,
        `  --data-source <path>   SPT install root, SPT_Data folder, or .json.gz v2 snapshot (env: SPT_DATA_DIR)`,
        `  --locale <code>        Locale code for live SPT_Data (default: en, env: SPT_ID_LENS_LOCALE)`,
        `  --workspace <dir>      Allowed workspace root for spt_scan_workspace (repeatable, env: SPT_ID_LENS_WORKSPACE)`,
        `  --cache-dir <dir>      Optional disk cache directory (env: SPT_ID_LENS_CACHE_DIR)`,
        `  --version, -v          Print version and exit`,
        `  --help, -h             Print help and exit`,
        ``,
      ].join('\n')
    );
    return;
  }

  const runtime = createSptMcpTools(parsed);
  const server = new McpServerCore({
    name: SERVER_NAME,
    version: SERVER_VERSION,
    tools: runtime.tools,
  });

  process.on('SIGINT', () => {
    runtime.dispose();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    runtime.dispose();
    process.exit(0);
  });

  attachNdjsonStdio(server, process.stdin, process.stdout);
}

// Run automatically when executed as the CLI entrypoint
if (
  typeof require !== 'undefined' &&
  typeof module !== 'undefined' &&
  require.main === module
) {
  try {
    main();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[spt-id-lens-mcp] Fatal: ${msg}\n`);
    process.exit(1);
  }
}
