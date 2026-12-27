import { isRecord, type JsonRecord } from '../core/json.js';

export const MAX_MCP_LINE_BYTES = 4 * 1024 * 1024;
export const MCP_PROTOCOL_VERSION = '2024-11-05';

export type JsonRpcId = string | number | null;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpToolContent {
  type: 'text';
  text: string;
}

export interface McpToolCallResult {
  content: McpToolContent[];
  isError?: boolean;
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputSchema: JsonRecord;
  handler: (args: JsonRecord) => Promise<McpToolCallResult> | McpToolCallResult;
}

/**
 * Byte-bounded NDJSON (`\n`-delimited) stream decoder per the official MCP stdio transport spec.
 * Rejects lines exceeding `maxLineBytes` without buffering unbounded memory.
 */
export class NdjsonLineDecoder {
  private chunks: Buffer[] = [];
  private bufferedBytes = 0;
  private skippingOversized = false;
  private skippedBytes = 0;

  public constructor(
    private readonly onLine: (line: string) => void,
    private readonly onOversized: (byteCount: number) => void,
    private readonly maxLineBytes = MAX_MCP_LINE_BYTES
  ) {}

  public push(chunk: Buffer): void {
    let start = 0;
    while (start < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, start);
      if (nlIdx === -1) {
        const tail = chunk.subarray(start);
        if (this.skippingOversized) {
          this.skippedBytes += tail.length;
        } else if (this.bufferedBytes + tail.length > this.maxLineBytes) {
          this.skippingOversized = true;
          this.skippedBytes = this.bufferedBytes + tail.length;
          this.chunks = [];
          this.bufferedBytes = 0;
        } else {
          this.chunks.push(tail);
          this.bufferedBytes += tail.length;
        }
        return;
      }

      const part = chunk.subarray(start, nlIdx);
      if (this.skippingOversized) {
        const total = this.skippedBytes + part.length;
        this.skippingOversized = false;
        this.skippedBytes = 0;
        this.onOversized(total);
      } else if (this.bufferedBytes + part.length > this.maxLineBytes) {
        const total = this.bufferedBytes + part.length;
        this.chunks = [];
        this.bufferedBytes = 0;
        this.onOversized(total);
      } else {
        this.chunks.push(part);
        const rawLine = Buffer.concat(this.chunks).toString('utf8');
        this.chunks = [];
        this.bufferedBytes = 0;
        const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (clean.trim().length > 0) {
          this.onLine(clean);
        }
      }

      start = nlIdx + 1;
    }
  }

  public flush(): void {
    if (this.skippingOversized) {
      const total = this.skippedBytes;
      this.skippingOversized = false;
      this.skippedBytes = 0;
      this.onOversized(total);
      return;
    }
    if (this.bufferedBytes > 0) {
      const rawLine = Buffer.concat(this.chunks).toString('utf8');
      this.chunks = [];
      this.bufferedBytes = 0;
      const clean = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (clean.trim().length > 0) {
        this.onLine(clean);
      }
    }
  }
}

export interface McpServerOptions {
  name: string;
  version: string;
  tools: readonly McpToolSpec[];
}

export class McpServerCore {
  private readonly toolMap = new Map<string, McpToolSpec>();
  private readonly toolList: Array<{
    name: string;
    description: string;
    inputSchema: JsonRecord;
  }>;

  public constructor(private readonly options: McpServerOptions) {
    this.toolList = options.tools.map((t) => {
      this.toolMap.set(t.name, t);
      return {
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      };
    });
  }

  public async handleLine(line: string): Promise<JsonRpcResponse | null> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON.' },
      };
    }

    if (!isRecord(parsed) || parsed['jsonrpc'] !== '2.0') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request: expected JSON-RPC 2.0 object.' },
      };
    }

    const rawId = parsed['id'];
    const hasId = 'id' in parsed && rawId !== undefined;
    let id: JsonRpcId = null;
    if (hasId) {
      if (typeof rawId === 'string' || typeof rawId === 'number' || rawId === null) {
        id = rawId;
      } else {
        return {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request: "id" must be a string, number, or null.' },
        };
      }
    }
    const method = typeof parsed['method'] === 'string' ? parsed['method'] : '';

    if (method.length === 0) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method.' },
      };
    }

    // Notifications (no id) must never emit a response
    if (!hasId) {
      return null;
    }

    if (method === 'initialize') {
      const params = isRecord(parsed['params']) ? parsed['params'] : {};
      const requestedVersion =
        typeof params['protocolVersion'] === 'string' ? params['protocolVersion'].trim() : '';
      const negotiatedVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: this.options.name,
            version: this.options.version,
          },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools: this.toolList },
      };
    }

    if (method === 'tools/call') {
      const params = isRecord(parsed['params']) ? parsed['params'] : null;
      const toolName = params && typeof params['name'] === 'string' ? params['name'] : '';
      if (params && 'arguments' in params && params['arguments'] !== undefined && !isRecord(params['arguments'])) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: "arguments" must be an object.' },
        };
      }
      const rawArgs = params && isRecord(params['arguments']) ? params['arguments'] : {};
      const tool = this.toolMap.get(toolName);
      if (!tool) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Unknown tool: ${toolName}` },
        };
      }
      try {
        const result = await tool.handler(rawArgs);
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: msg }],
            isError: true,
          },
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  }
}

const SUPPORTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
]);
const MAX_PENDING_STDIO_REQUESTS = 16;

export function attachNdjsonStdio(
  server: McpServerCore,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout
): void {
  let queue: Promise<void> = Promise.resolve();
  let pendingCount = 0;
  let paused = false;

  const writeResponse = async (resp: JsonRpcResponse): Promise<void> => {
    const ok = output.write(`${JSON.stringify(resp)}\n`);
    if (!ok) {
      await new Promise<void>((resolve) => {
        const cleanup = (): void => {
          output.off('drain', onDone);
          output.off('close', onDone);
          output.off('error', onDone);
        };
        const onDone = (): void => {
          cleanup();
          resolve();
        };
        output.once('drain', onDone);
        output.once('close', onDone);
        output.once('error', onDone);
      });
    }
  };

  const enqueue = (task: () => Promise<void>): void => {
    pendingCount++;
    if (pendingCount >= MAX_PENDING_STDIO_REQUESTS && !paused) {
      paused = true;
      input.pause();
    }
    queue = queue
      .then(task)
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[spt-id-lens-mcp] Unhandled error: ${msg}\n`);
      })
      .finally(() => {
        pendingCount = Math.max(0, pendingCount - 1);
        if (paused && pendingCount < MAX_PENDING_STDIO_REQUESTS) {
          paused = false;
          input.resume();
        }
      });
  };

  const decoder = new NdjsonLineDecoder(
    (line) => {
      enqueue(async () => {
        const resp = await server.handleLine(line);
        if (resp) {
          await writeResponse(resp);
        }
      });
    },
    (byteCount) => {
      enqueue(async () => {
        await writeResponse({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: `Request exceeded max NDJSON line limit (${byteCount} > ${MAX_MCP_LINE_BYTES} bytes).`,
          },
        });
      });
    }
  );

  input.on('data', (chunk: Buffer | string) => {
    decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'));
  });
  input.on('end', () => {
    decoder.flush();
  });
}
