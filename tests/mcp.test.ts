import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DiscoverOptions } from '../src/core/paths.js';
import type { LoadIndexOptions } from '../src/core/indexFacade.js';

const testHooks: {
  discoverOverride: ((opts: DiscoverOptions) => DiscoverOptions) | null;
  onLoadIndex: ((opts: LoadIndexOptions) => void) | null;
} = {
  discoverOverride: null,
  onLoadIndex: null,
};

vi.mock('../src/core/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../src/core/paths.js')>(
    '../src/core/paths.js'
  );
  return {
    ...actual,
    discoverSptInstalls: (options: DiscoverOptions = {}) => {
      const effective = testHooks.discoverOverride ? testHooks.discoverOverride(options) : options;
      return actual.discoverSptInstalls(effective);
    },
  };
});

vi.mock('../src/core/indexFacade.js', async () => {
  const actual = await vi.importActual<typeof import('../src/core/indexFacade.js')>(
    '../src/core/indexFacade.js'
  );
  return {
    ...actual,
    loadIndex: async (options: LoadIndexOptions) => {
      testHooks.onLoadIndex?.(options);
      return actual.loadIndex(options);
    },
  };
});

import { createTempDirTracker } from './helpers.js';
import { CompactIndex } from '../src/core/compactIndex.js';
import {
  discoverScannableWorkspaceFiles,
  scanWorkspaceFoldersForDiagnostics,
} from '../src/core/diagnosticsEngine.js';
import {
  extractRawEntityCached,
  loadIndex,
  SnapshotObjectCache,
} from '../src/core/indexFacade.js';
import { isRecord, type JsonRecord } from '../src/core/json.js';
import {
  attachNdjsonStdio,
  MAX_MCP_LINE_BYTES,
  MCP_PROTOCOL_VERSION,
  McpServerCore,
  NdjsonLineDecoder,
  type JsonRpcResponse,
} from '../src/mcp/protocol.js';
import { parseMcpCliArgs, type ParsedCliArgs } from '../src/mcp/server.js';
import { createSptMcpTools } from '../src/mcp/tools.js';

const fixtureSpt50 = resolve(process.cwd(), 'tests', 'fixtures', 'spt50');
const makeTempDir = createTempDirTracker();

afterEach(() => {
  testHooks.discoverOverride = null;
  testHooks.onLoadIndex = null;
});

function parseToolCallResult(resp: JsonRpcResponse | null): {
  isError: boolean;
  text: string;
  json: JsonRecord | null;
} {
  if (!resp || !isRecord(resp.result)) {
    throw new Error('Expected JSON-RPC response with object result.');
  }
  const content = resp.result['content'];
  if (!Array.isArray(content) || content.length === 0 || !isRecord(content[0])) {
    throw new Error('Expected MCP tool result content array.');
  }
  const rawText = content[0]['text'];
  const text = typeof rawText === 'string' ? rawText : '';
  const isError = resp.result['isError'] === true;
  let json: JsonRecord | null = null;
  if (!isError) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) {
        json = parsed;
      }
    } catch {
      json = null;
    }
  }
  return { isError, text, json };
}

function createJsonLineCollector(): {
  stream: Writable;
  lines: string[];
  waitForCount: (count: number) => Promise<void>;
} {
  const lines: string[] = [];
  const waiters: Array<{ count: number; resolve: () => void }> = [];
  let remainder = '';

  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      remainder += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nlIdx = remainder.indexOf('\n');
      while (nlIdx !== -1) {
        const line = remainder.slice(0, nlIdx);
        remainder = remainder.slice(nlIdx + 1);
        if (line.length > 0) {
          lines.push(line);
        }
        nlIdx = remainder.indexOf('\n');
      }
      for (let i = waiters.length - 1; i >= 0; i--) {
        const w = waiters[i];
        if (w && lines.length >= w.count) {
          waiters.splice(i, 1);
          w.resolve();
        }
      }
      callback();
    },
  });

  const waitForCount = (count: number): Promise<void> => {
    if (lines.length >= count) {
      return Promise.resolve();
    }
    return new Promise<void>((res) => {
      waiters.push({ count, resolve: res });
    });
  };

  return { stream, lines, waitForCount };
}

describe('Phase 5.1: Shared indexFacade & zero-dep NDJSON stdio MCP server', () => {
  it('loads live SPT_Data and caches raw snapshot extraction via shared indexFacade', async () => {
    const cacheDir = makeTempDir('spt-id-lens-facade-cache-');
    const cold = await loadIndex({
      sourcePath: fixtureSpt50,
      locale: 'en',
      cacheDir,
    });
    expect(cold.summary.fromCache).toBe(false);
    expect(cold.summary.entityCount).toBeGreaterThan(10);

    const cached = await loadIndex({
      sourcePath: fixtureSpt50,
      locale: 'en',
      cacheDir,
    });
    expect(cached.summary.fromCache).toBe(true);

    const snapDir = makeTempDir('spt-id-lens-facade-snap-');
    const snapPath = join(snapDir, 'mini.v2.json.gz');
    writeFileSync(
      snapPath,
      gzipSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            locales: { '100000000000000000000002 Name': 'Facade Snap Rifle' },
            items: {
              '100000000000000000000002': {
                id: '100000000000000000000002',
                name: 'Facade_Snap_Rifle',
                type: 'Item',
                props: {},
              },
            },
            economy: { handbookCategories: {}, handbookItems: {}, fleaPrices: {} },
          })
        )
      )
    );

    const snapCache = new SnapshotObjectCache();
    try {
      const raw1 = await extractRawEntityCached({
        sourcePath: snapPath,
        id: '100000000000000000000002',
        kind: 'item',
        snapshotCache: snapCache,
      });
      expect(raw1.found).toBe(true);
      expect(raw1.rawJson).toContain('Facade_Snap_Rifle');
    } finally {
      snapCache.clear();
    }
  });

  it('decodes NDJSON chunks cleanly and rejects lines exceeding MAX_MCP_LINE_BYTES', () => {
    const lines: string[] = [];
    const oversized: number[] = [];
    const decoder = new NdjsonLineDecoder(
      (line) => lines.push(line),
      (bytes) => oversized.push(bytes),
      64
    );

    decoder.push(Buffer.from('{"jsonrpc":"2.0",', 'utf8'));
    decoder.push(Buffer.from('"id":1}\r\n{"jsonrpc":"2.0","id":2}\n', 'utf8'));
    expect(lines).toEqual(['{"jsonrpc":"2.0","id":1}', '{"jsonrpc":"2.0","id":2}']);

    decoder.push(Buffer.from(`${'a'.repeat(100)}\n{"ok":true}\n`, 'utf8'));
    expect(oversized).toHaveLength(1);
    expect(lines).toEqual([
      '{"jsonrpc":"2.0","id":1}',
      '{"jsonrpc":"2.0","id":2}',
      '{"ok":true}',
    ]);
    expect(MAX_MCP_LINE_BYTES).toBe(4 * 1024 * 1024);
  });

  it('handles MCP JSON-RPC lifecycle and all 8 read-only tools offline', async () => {
    const wsDir = makeTempDir('spt-id-lens-mcp-ws-');
    writeFileSync(
      join(wsDir, '.sptids.jsonc'),
      JSON.stringify({ schemaVersion: 1, cccccccccccc000000000001: 'MCP Custom Item' }, null, 2)
    );
    writeFileSync(
      join(wsDir, 'mod.jsonc'),
      JSON.stringify({
        known: '100000000000000000000002',
        custom: 'cccccccccccc000000000001',
        unknown: 'deadbeefdeadbeefdeadbeef',
      })
    );

    const runtime = createSptMcpTools({
      dataSource: fixtureSpt50,
      locale: 'en',
      allowedWorkspaces: [wsDir],
    });
    const server = new McpServerCore({
      name: 'spt-id-lens',
      version: '1.0.0',
      tools: runtime.tools,
    });

    try {
      // 1. initialize + notification + ping + tools/list
      const initResp = await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
      );
      expect(initResp?.result).toMatchObject({
        serverInfo: { name: 'spt-id-lens', version: '1.0.0' },
      });

      const notifResp = await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
      );
      expect(notifResp).toBeNull();

      const pingResp = await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })
      );
      expect(pingResp?.result).toEqual({});

      const listResp = await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' })
      );
      const listedNames = (
        listResp?.result as { tools: Array<{ name: string }> }
      ).tools.map((t) => t.name);
      expect(listedNames).toEqual([
        'spt_lookup_id',
        'spt_search_entities',
        'spt_get_raw_entity',
        'spt_list_descendants',
        'spt_scan_workspace',
        'spt_generate_mongoid',
        'spt_annotate_text',
        'spt_get_index_summary',
      ]);

      const callTool = async (name: string, args: Record<string, unknown>) => {
        const resp = await server.handleLine(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 10,
            method: 'tools/call',
            params: { name, arguments: args },
          })
        );
        const result = resp?.result as {
          content: Array<{ type: string; text: string }>;
          isError?: boolean;
        };
        const text = result.content[0]?.text ?? '';
        let json: Record<string, unknown> | null = null;
        if (!result.isError) {
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = null;
          }
        }
        return {
          isError: Boolean(result.isError),
          text,
          json,
        };
      };

      // 2. spt_lookup_id (vanilla + custom .sptids)
      const lookup = await callTool('spt_lookup_id', {
        ids: ['100000000000000000000002', 'cccccccccccc000000000001'],
      });
      expect(lookup.isError).toBe(false);
      expect(lookup.text).toContain('Test Carbines Mk1');
      expect(lookup.text).toContain('MCP Custom Item');

      // 3. spt_search_entities
      const search = await callTool('spt_search_entities', { query: 'Carbines' });
      expect(search.isError).toBe(false);
      expect(search.text).toContain('100000000000000000000002');

      // 4. spt_get_raw_entity
      const raw = await callTool('spt_get_raw_entity', { id: '100000000000000000000002' });
      expect(raw.isError).toBe(false);
      expect(raw.text).toContain('Synthetic_Rifle');

      // 5. spt_list_descendants (both Template Node and Handbook Category)
      const desc = await callTool('spt_list_descendants', {
        parentId: '200000000000000000000001',
        format: 'snippet',
      });
      expect(desc.isError).toBe(false);
      expect(desc.text).toContain('100000000000000000000002');

      // 6. spt_scan_workspace (confined to allowedWorkspaces)
      const scan = await callTool('spt_scan_workspace', {});
      expect(scan.isError).toBe(false);
      expect(scan.json?.['totalDiagnostics']).toBe(1);
      expect(scan.text).toContain('deadbeefdeadbeefdeadbeef');

      // 7. spt_generate_mongoid
      const gen = await callTool('spt_generate_mongoid', { count: 3 });
      expect(gen.isError).toBe(false);
      expect((gen.json?.['ids'] as string[]).length).toBe(3);

      // 8. spt_annotate_text
      const ann = await callTool('spt_annotate_text', {
        text: '"100000000000000000000002"',
        ext: '.jsonc',
      });
      expect(ann.isError).toBe(false);
      expect(ann.text).toContain('Test Carbines Mk1');

      // 9. spt_get_index_summary
      const summary = await callTool('spt_get_index_summary', {});
      expect(summary.isError).toBe(false);
      expect(summary.json?.['locale']).toBe('en');

      // Security: path traversal & UNC escapes on spt_scan_workspace MUST be rejected
      const escapeDir = makeTempDir('spt-id-lens-mcp-outside-');
      const outsideRes = await callTool('spt_scan_workspace', { path: escapeDir });
      expect(outsideRes.isError).toBe(true);
      expect(outsideRes.text).toContain('outside allowed --workspace');

      const uncRes = await callTool('spt_scan_workspace', {
        path: '\\\\evil-server\\share\\mod',
      });
      expect(uncRes.isError).toBe(true);

      const dotdotRes = await callTool('spt_scan_workspace', {
        path: join(wsDir, '..', '..'),
      });
      expect(dotdotRes.isError).toBe(true);

      // Security: regular file path inside workspace must be rejected (must be a directory)
      const fileTargetRes = await callTool('spt_scan_workspace', {
        path: join(wsDir, 'mod.jsonc'),
      });
      expect(fileTargetRes.isError).toBe(true);
      expect(fileTargetRes.text).toContain('existing directory');

      // Relative subfolder path resolves against allowedWorkspaces[0] (not process.cwd())
      const subDir = join(wsDir, 'submod');
      mkdirSync(subDir, { recursive: true });
      writeFileSync(
        join(subDir, 'sub.jsonc'),
        JSON.stringify({ unknown: 'feedfacefeedfacefeedface' })
      );
      const relSubRes = await callTool('spt_scan_workspace', { path: 'submod' });
      expect(relSubRes.isError).toBe(false);
      expect(relSubRes.text).toContain('feedfacefeedfacefeedface');

      // Unknown method & invalid JSON return proper JSON-RPC errors
      const badMethod = await server.handleLine(
        JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'nonexistent/method' })
      );
      expect(badMethod?.error?.code).toBe(-32601);

      const badJson = await server.handleLine('{broken json');
      expect(badJson?.error?.code).toBe(-32700);
    } finally {
      runtime.dispose();
    }
  });

  it('prevents SnapshotObjectCache.clear() races, rejects UNC cacheDir, and caps scan traversal via maxFiles', async () => {
    // 1. Reject UNC --cache-dir
    expect(() =>
      createSptMcpTools({
        dataSource: fixtureSpt50,
        cacheDir: '\\\\evil-server\\share\\cache',
      })
    ).toThrow(/UNC/);

    // 2. SnapshotObjectCache.clear() during an in-flight parse must not resurrect cached state
    const snapDir = makeTempDir('spt-id-lens-cache-race-');
    const snapPath = join(snapDir, 'race.v2.json.gz');
    writeFileSync(
      snapPath,
      gzipSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            locales: {},
            items: {},
            economy: { handbookCategories: {}, handbookItems: {}, fleaPrices: {} },
          })
        )
      )
    );
    const raceCache = new SnapshotObjectCache(60_000);
    const inFlight = raceCache.getOrParse(snapPath);
    raceCache.clear();
    await inFlight;
    expect(raceCache.hasCached()).toBe(false);

    // 3. maxFiles cap stops traversal early and reports truncatedByFileCap
    const capWs = makeTempDir('spt-id-lens-scan-cap-');
    for (let i = 0; i < 6; i++) {
      writeFileSync(
        join(capWs, `file${i}.jsonc`),
        JSON.stringify({ id: `deadbeef000000000000000${i}` })
      );
    }
    const cappedList = discoverScannableWorkspaceFiles(capWs, { maxFiles: 3 });
    expect(cappedList).toHaveLength(3);

    const payload = await loadIndex({ sourcePath: fixtureSpt50, locale: 'en' });
    const index = new CompactIndex(payload);
    const cappedScan = scanWorkspaceFoldersForDiagnostics([capWs], index, { maxFiles: 3 });
    expect(cappedScan.filesScanned).toBe(3);
    expect(cappedScan.truncatedByFileCap).toBe(true);

    const fullScan = scanWorkspaceFoldersForDiagnostics([capWs], index, { maxFiles: 10 });
    expect(fullScan.filesScanned).toBe(6);
    expect(fullScan.truncatedByFileCap).toBe(false);
  });

  it('guards MCP against prototype-chain bypasses, oversized queries, and invalid JSON-RPC shapes', async () => {
    const runtime = createSptMcpTools({ dataSource: fixtureSpt50 });
    const server = new McpServerCore({ name: 'test-mcp', version: '1.0.0', tools: runtime.tools });

    // Invalid id type -> -32600
    const badId = await server.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id: true, method: 'ping' })
    );
    expect(badId?.error?.code).toBe(-32600);

    // Missing method without id -> -32600
    const missingMethod = await server.handleLine(JSON.stringify({ jsonrpc: '2.0' }));
    expect(missingMethod?.error?.code).toBe(-32600);

    // Unknown protocolVersion negotiates back to MCP_PROTOCOL_VERSION
    const initResp = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '9999-99-99' },
      })
    );
    expect((initResp?.result as { protocolVersion: string }).protocolVersion).toBe(
      MCP_PROTOCOL_VERSION
    );

    // Non-object params.arguments -> -32602
    const badArgs = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'spt_search_entities', arguments: 'not-an-object' },
      })
    );
    expect(badArgs?.error?.code).toBe(-32602);

    // Prototype-chain kind in spt_get_raw_entity must not crash with TypeError
    const protoKind = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'spt_get_raw_entity',
          arguments: { id: 'ffffffffffffffffffffffff', kind: 'constructor' },
        },
      })
    );
    const protoKindResult = protoKind?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(protoKindResult.isError).toBe(true);
    expect(protoKindResult.content[0]?.text).not.toMatch(/TypeError|Cannot read/i);

    // Prototype-chain @constructor and oversized query in spt_search_entities
    const protoSearch = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'spt_search_entities', arguments: { query: '@constructor' } },
      })
    );
    expect((protoSearch?.result as { isError?: boolean }).isError).toBeUndefined();

    const longQuery = await server.handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'spt_search_entities', arguments: { query: 'a'.repeat(600) } },
      })
    );
    expect((longQuery?.result as { isError?: boolean }).isError).toBe(true);
  });

  it('skips workspace .env SPT_DATA_DIR by default in createSptMcpTools when dataSource is omitted', async () => {
    const isolatedFixture = makeTempDir('spt-mcp-dotenv-fixture-');
    cpSync(fixtureSpt50, isolatedFixture, { recursive: true });
    const wsDir = makeTempDir('spt-mcp-dotenv-ws-');
    writeFileSync(join(wsDir, '.env'), `SPT_DATA_DIR="${isolatedFixture}"\n`, 'utf8');

    const capturedOptions: DiscoverOptions[] = [];
    testHooks.discoverOverride = (opts) => {
      capturedOptions.push(opts);
      return { ...opts, skipDriveProbe: true };
    };

    const prevEnvDataDir = process.env['SPT_DATA_DIR'];
    delete process.env['SPT_DATA_DIR'];
    const runtime = createSptMcpTools({ allowedWorkspaces: [wsDir] });
    const server = new McpServerCore({ name: 'test-mcp', version: '1.2.0', tools: runtime.tools });

    try {
      const resp = await server.handleLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'spt_get_index_summary', arguments: {} },
        })
      );
      const result = parseToolCallResult(resp);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/No SPT data source configured/i);
      expect(capturedOptions).toHaveLength(1);
      expect(capturedOptions[0]?.allowWorkspaceDotEnv).toBe(false);
    } finally {
      runtime.dispose();
      if (prevEnvDataDir !== undefined) {
        process.env['SPT_DATA_DIR'] = prevEnvDataDir;
      } else {
        delete process.env['SPT_DATA_DIR'];
      }
    }
  });

  it('enforces attachNdjsonStdio backpressure pause/resume at 16 pending requests, FIFO ordering, EOF flush, and oversized-line -32600 errors', async () => {
    // 1. Backpressure: pause() at 16 pending requests and resume() once stalled write drains
    const bpServer = new McpServerCore({ name: 'bp-test', version: '1.0.0', tools: [] });
    const bpInput = new PassThrough();
    const pauseSpy = vi.spyOn(bpInput, 'pause');
    const resumeSpy = vi.spyOn(bpInput, 'resume');

    const writtenLines: string[] = [];
    const pendingCallbacks: Array<() => void> = [];
    let firstWriteQueued: (() => void) | null = null;
    const firstWriteReady = new Promise<void>((res) => {
      firstWriteQueued = res;
    });

    const slowOutput = new Writable({
      highWaterMark: 1,
      write(chunk: Buffer | string, _encoding, callback) {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        writtenLines.push(text.trim());
        pendingCallbacks.push(callback);
        if (firstWriteQueued) {
          const notify = firstWriteQueued;
          firstWriteQueued = null;
          notify();
        }
      },
    });

    attachNdjsonStdio(bpServer, bpInput, slowOutput);

    const sixteenRequests = Array.from({ length: 16 }, (_, idx) =>
      JSON.stringify({ jsonrpc: '2.0', id: idx + 1, method: 'ping' })
    ).join('\n') + '\n';
    bpInput.write(sixteenRequests);

    // All 16 lines enqueue synchronously, triggering input.pause() at 16 pending
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    const resumeCountBeforeDrain = resumeSpy.mock.calls.length;

    await firstWriteReady;
    expect(writtenLines).toHaveLength(1);

    // Drain each stalled write; resuming happens as soon as pending drops below 16
    let drained = 0;
    while (drained < 16) {
      const cb = pendingCallbacks.shift();
      if (cb) {
        cb();
        drained++;
      }
      await new Promise<void>((res) => setTimeout(res, 0));
    }

    expect(resumeSpy.mock.calls.length).toBeGreaterThan(resumeCountBeforeDrain);
    expect(writtenLines).toHaveLength(16);
    const parsedIds = writtenLines.map((line) => {
      const obj: unknown = JSON.parse(line);
      return isRecord(obj) ? obj['id'] : null;
    });
    expect(parsedIds).toEqual(Array.from({ length: 16 }, (_, i) => i + 1));

    // 2. FIFO response order under out-of-order async tools
    const fifoServer = new McpServerCore({
      name: 'fifo-test',
      version: '1.0.0',
      tools: [
        {
          name: 'delayed_echo',
          description: 'Resolves after delayMs',
          inputSchema: { type: 'object', properties: {} },
          handler: async (args) => {
            const delayMs = typeof args['delayMs'] === 'number' ? args['delayMs'] : 0;
            const tag = typeof args['tag'] === 'string' ? args['tag'] : '';
            if (delayMs > 0) {
              await new Promise<void>((res) => setTimeout(res, delayMs));
            }
            return { content: [{ type: 'text', text: tag }] };
          },
        },
      ],
    });
    const fifoInput = new PassThrough();
    const fifoCollector = createJsonLineCollector();
    attachNdjsonStdio(fifoServer, fifoInput, fifoCollector.stream);

    fifoInput.write(
      [
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'slow-1',
          method: 'tools/call',
          params: { name: 'delayed_echo', arguments: { delayMs: 25, tag: 'first' } },
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'fast-2',
          method: 'tools/call',
          params: { name: 'delayed_echo', arguments: { delayMs: 0, tag: 'second' } },
        }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'fast-3',
          method: 'tools/call',
          params: { name: 'delayed_echo', arguments: { delayMs: 0, tag: 'third' } },
        }),
      ].join('\n') + '\n'
    );
    await fifoCollector.waitForCount(3);
    const fifoIds = fifoCollector.lines.map((line) => {
      const obj: unknown = JSON.parse(line);
      return isRecord(obj) ? obj['id'] : null;
    });
    expect(fifoIds).toEqual(['slow-1', 'fast-2', 'fast-3']);

    // 3. EOF flush of trailing normal line (without trailing newline)
    const eofServer = new McpServerCore({ name: 'eof-test', version: '1.0.0', tools: [] });
    const eofInput = new PassThrough();
    const eofCollector = createJsonLineCollector();
    attachNdjsonStdio(eofServer, eofInput, eofCollector.stream);

    eofInput.end(JSON.stringify({ jsonrpc: '2.0', id: 'eof-normal', method: 'ping' }));
    await eofCollector.waitForCount(1);
    const eofParsed: unknown = JSON.parse(eofCollector.lines[0] ?? '{}');
    expect(isRecord(eofParsed) ? eofParsed['id'] : null).toBe('eof-normal');

    // 4. Oversized line (> MAX_MCP_LINE_BYTES) newline-terminated + subsequent valid ping + EOF oversized flush
    const overServer = new McpServerCore({ name: 'over-test', version: '1.0.0', tools: [] });
    const overInput = new PassThrough();
    const overCollector = createJsonLineCollector();
    attachNdjsonStdio(overServer, overInput, overCollector.stream);

    const oversizedBuf = Buffer.alloc(MAX_MCP_LINE_BYTES + 16, 0x61);
    overInput.write(oversizedBuf);
    overInput.write('\n');
    overInput.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'after-oversized', method: 'ping' })}\n`);
    overInput.end(oversizedBuf);

    await overCollector.waitForCount(3);

    const err1: unknown = JSON.parse(overCollector.lines[0] ?? '{}');
    const okAfter: unknown = JSON.parse(overCollector.lines[1] ?? '{}');
    const errEof: unknown = JSON.parse(overCollector.lines[2] ?? '{}');

    expect(isRecord(err1) && isRecord(err1['error']) ? err1['error']['code'] : null).toBe(-32600);
    expect(isRecord(err1) ? err1['id'] : undefined).toBeNull();
    expect(isRecord(okAfter) ? okAfter['id'] : null).toBe('after-oversized');
    expect(isRecord(errEof) && isRecord(errEof['error']) ? errEof['error']['code'] : null).toBe(
      -32600
    );
    expect(isRecord(errEof) ? errEof['id'] : undefined).toBeNull();
  });

  it('parses MCP CLI flags, env fallbacks, help/version flags, and rejects missing values or unknown options', () => {
    const empty: ParsedCliArgs = parseMcpCliArgs([], {});
    expect(empty).toEqual({
      dataSource: undefined,
      locale: 'en',
      cacheDir: undefined,
      allowedWorkspaces: [],
      showHelp: false,
      showVersion: false,
    });

    const envDataSource = resolve('spt-env-source');
    const envCacheDir = resolve('spt-env-cache');
    const envModA = resolve('spt-env-modA');
    const envModB = resolve('spt-env-modB');
    const fromEnv = parseMcpCliArgs([], {
      SPT_DATA_DIR: `  ${envDataSource}  `,
      SPT_ID_LENS_LOCALE: ' fr ',
      SPT_ID_LENS_WORKSPACE: `${envModA}${delimiter}  ${delimiter}${envModB}`,
      SPT_ID_LENS_CACHE_DIR: ` ${envCacheDir} `,
    });
    expect(fromEnv).toEqual({
      dataSource: envDataSource,
      locale: 'fr',
      cacheDir: envCacheDir,
      allowedWorkspaces: [envModA, envModB],
      showHelp: false,
      showVersion: false,
    });

    const cliDataSource = resolve('spt-cli-source');
    const cliCacheDir = resolve('spt-cli-cache');
    const cliWs1 = resolve('spt-cli-ws1');
    const cliWs2 = resolve('spt-cli-ws2');
    const oldDataSource = resolve('spt-old-source');
    const oldCacheDir = resolve('spt-old-cache');
    const envWs = resolve('spt-env-ws');
    const fromCli = parseMcpCliArgs(
      [
        '--data-source',
        cliDataSource,
        '--locale',
        'de',
        '--workspace',
        cliWs1,
        '--workspace',
        cliWs2,
        '--cache-dir',
        cliCacheDir,
      ],
      {
        SPT_DATA_DIR: oldDataSource,
        SPT_ID_LENS_LOCALE: 'ru',
        SPT_ID_LENS_WORKSPACE: envWs,
        SPT_ID_LENS_CACHE_DIR: oldCacheDir,
      }
    );
    expect(fromCli).toEqual({
      dataSource: cliDataSource,
      locale: 'de',
      cacheDir: cliCacheDir,
      allowedWorkspaces: [envWs, cliWs1, cliWs2],
      showHelp: false,
      showVersion: false,
    });

    expect(parseMcpCliArgs(['--help'], {}).showHelp).toBe(true);
    expect(parseMcpCliArgs(['-h'], {}).showHelp).toBe(true);
    expect(parseMcpCliArgs(['--version'], {}).showVersion).toBe(true);
    expect(parseMcpCliArgs(['-v'], {}).showVersion).toBe(true);

    expect(() => parseMcpCliArgs(['--data-source'], {})).toThrow(/Missing path after --data-source/);
    expect(() => parseMcpCliArgs(['--locale'], {})).toThrow(/Missing locale code after --locale/);
    expect(() => parseMcpCliArgs(['--workspace'], {})).toThrow(/Missing directory path after --workspace/);
    expect(() => parseMcpCliArgs(['--cache-dir'], {})).toThrow(/Missing directory path after --cache-dir/);
    expect(() => parseMcpCliArgs(['--bogus'], {})).toThrow(/Unknown CLI option: --bogus/);
  });

  it('enforces MCP tool caps, JSON schemas, error branches, and concurrent ensureIndex coalescing', async () => {
    // Build a tiny v2 snapshot with 3 items under one parent node to test descendants truncation & limit clamps
    const snapDir = makeTempDir('spt-mcp-caps-snap-');
    const snapPath = join(snapDir, 'caps.v2.json.gz');
    const parentNodeId = '200000000000000000000010';
    const itemA = '100000000000000000000011';
    const itemB = '100000000000000000000012';
    const itemC = '100000000000000000000013';

    writeFileSync(
      snapPath,
      gzipSync(
        Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            locales: {
              [`${parentNodeId} Name`]: 'Cap Parent Node',
              [`${itemA} Name`]: 'Alpha Carbine',
              [`${itemA} ShortName`]: 'AC',
              [`${itemB} Name`]: 'Beta Carbine',
              [`${itemB} ShortName`]: 'BC',
              [`${itemC} Name`]: 'Gamma Carbine',
              [`${itemC} ShortName`]: 'GC',
            },
            items: {
              [parentNodeId]: { id: parentNodeId, name: 'Cap_Node', type: 'Node', props: {} },
              [itemA]: { id: itemA, name: 'Alpha', parentId: parentNodeId, type: 'Item', props: {} },
              [itemB]: { id: itemB, name: 'Beta', parentId: parentNodeId, type: 'Item', props: {} },
              [itemC]: { id: itemC, name: 'Gamma', parentId: parentNodeId, type: 'Item', props: {} },
            },
            economy: { handbookCategories: {}, handbookItems: {}, fleaPrices: {} },
          })
        )
      )
    );

    let loadIndexCalls = 0;
    testHooks.onLoadIndex = () => {
      loadIndexCalls++;
    };

    const runtime = createSptMcpTools({
      dataSource: snapPath,
      locale: 'en',
      allowedWorkspaces: [],
    });
    const server = new McpServerCore({ name: 'caps-mcp', version: '1.2.0', tools: runtime.tools });

    const callTool = async (name: string, args: Record<string, unknown>, id = 1) => {
      const resp = await server.handleLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        })
      );
      return parseToolCallResult(resp);
    };

    try {
      // 1. Concurrent ensureIndex() coalescing across parallel initial tool calls
      const concurrent = await Promise.all([
        callTool('spt_get_index_summary', {}, 1),
        callTool('spt_get_index_summary', {}, 2),
        callTool('spt_lookup_id', { id: itemA }, 3),
        callTool('spt_search_entities', { query: 'Carbine' }, 4),
      ]);
      for (const res of concurrent) {
        expect(res.isError).toBe(false);
      }
      expect(loadIndexCalls).toBe(1);

      // 2. spt_lookup_id: empty input, invalid ID reason, unknown ID, and MAX_LOOKUP_IDS = 50 cap
      const emptyLookup = await callTool('spt_lookup_id', {});
      expect(emptyLookup.isError).toBe(true);
      expect(emptyLookup.text).toMatch(/Provide either "id" or a non-empty "ids" array/i);

      const emptyArrLookup = await callTool('spt_lookup_id', { ids: [] });
      expect(emptyArrLookup.isError).toBe(true);

      const mixedLookup = await callTool('spt_lookup_id', {
        ids: [itemA, 'not-a-mongoid', 'deadbeefdeadbeefdeadbeef'],
      });
      expect(mixedLookup.isError).toBe(false);
      expect(mixedLookup.json?.['count']).toBe(3);
      const mixedResults = mixedLookup.json?.['results'];
      expect(Array.isArray(mixedResults)).toBe(true);
      if (Array.isArray(mixedResults)) {
        const first = mixedResults[0];
        const second = mixedResults[1];
        const third = mixedResults[2];
        expect(isRecord(first) ? first['found'] : null).toBe(true);
        expect(isRecord(first) && isRecord(first['entity']) ? first['entity']['name'] : null).toBe(
          'Alpha Carbine'
        );
        expect(isRecord(second) ? second['found'] : null).toBe(false);
        expect(isRecord(second) ? second['reason'] : null).toMatch(/Invalid 24-hex MongoId/i);
        expect(isRecord(third) ? third['found'] : null).toBe(false);
        expect(isRecord(third) ? third['id'] : null).toBe('deadbeefdeadbeefdeadbeef');
      }

      const sixtyIds = Array.from({ length: 60 }, (_, idx) =>
        `99000000000000000000${idx.toString(16).padStart(4, '0')}`
      );
      const cappedLookup = await callTool('spt_lookup_id', { ids: sixtyIds });
      expect(cappedLookup.isError).toBe(false);
      expect(cappedLookup.json?.['count']).toBe(50);
      const cappedResults = cappedLookup.json?.['results'];
      expect(Array.isArray(cappedResults) ? cappedResults.length : -1).toBe(50);

      // 3. spt_list_descendants: JSON schema + limit clamps (0, -5, 1, 999)
      const descLimited = await callTool('spt_list_descendants', {
        parentId: parentNodeId,
        format: 'json',
        limit: 1,
      });
      expect(descLimited.isError).toBe(false);
      expect(descLimited.json?.['parentId']).toBe(parentNodeId);
      expect(descLimited.json?.['parentName']).toBe('Cap Parent Node');
      expect(descLimited.json?.['totalCount']).toBe(3);
      expect(descLimited.json?.['truncated']).toBe(true);
      const limitedArr = descLimited.json?.['descendants'];
      expect(Array.isArray(limitedArr) ? limitedArr.length : -1).toBe(1);

      const descZeroClamp = await callTool('spt_list_descendants', {
        parentId: parentNodeId,
        format: 'json',
        limit: 0,
      });
      expect(descZeroClamp.isError).toBe(false);
      expect(descZeroClamp.json?.['truncated']).toBe(true);
      const zeroArr = descZeroClamp.json?.['descendants'];
      expect(Array.isArray(zeroArr) ? zeroArr.length : -1).toBe(1);

      const descHighClamp = await callTool('spt_list_descendants', {
        parentId: parentNodeId,
        format: 'json',
        limit: 999,
      });
      expect(descHighClamp.isError).toBe(false);
      expect(descHighClamp.json?.['totalCount']).toBe(3);
      expect(descHighClamp.json?.['truncated']).toBe(false);
      const highArr = descHighClamp.json?.['descendants'];
      expect(Array.isArray(highArr) ? highArr.length : -1).toBe(3);

      // 4. spt_generate_mongoid count clamps (0, -5, 999 -> 1, 1, 50)
      for (const [requested, expectedCount] of [
        [0, 1],
        [-5, 1],
        [999, 50],
      ] as const) {
        const gen = await callTool('spt_generate_mongoid', { count: requested });
        expect(gen.isError).toBe(false);
        expect(gen.json?.['count']).toBe(expectedCount);
        const ids = gen.json?.['ids'];
        expect(Array.isArray(ids) ? ids.length : -1).toBe(expectedCount);
      }

      // 5. spt_annotate_text >256 KB rejection + valid parsed JSON
      const tooBig = 'a'.repeat(256 * 1024 + 1);
      const bigRes = await callTool('spt_annotate_text', { text: tooBig, ext: '.jsonc' });
      expect(bigRes.isError).toBe(true);
      expect(bigRes.text).toMatch(/262144 byte limit/);

      const okAnn = await callTool('spt_annotate_text', { text: `"${itemA}"`, ext: '.jsonc' });
      expect(okAnn.isError).toBe(false);
      expect(okAnn.json?.['annotatedCount']).toBe(1);
      expect(okAnn.json?.['text']).toBe(`"${itemA}" /* Alpha Carbine */`);

      // 6. spt_scan_workspace disabled when allowedWorkspaces is empty
      const disabledScan = await callTool('spt_scan_workspace', {});
      expect(disabledScan.isError).toBe(true);
      expect(disabledScan.text).toMatch(/Workspace scanning is disabled/);

      // 7. spt_get_raw_entity rejects kind: 'custom'
      const customRaw = await callTool('spt_get_raw_entity', { id: itemA, kind: 'custom' });
      expect(customRaw.isError).toBe(true);
      expect(customRaw.text).toMatch(/not found in the vanilla SPT catalog/i);
    } finally {
      runtime.dispose();
    }
  });
});
