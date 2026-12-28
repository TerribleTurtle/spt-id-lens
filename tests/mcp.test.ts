import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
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
import {
  MAX_MCP_LINE_BYTES,
  MCP_PROTOCOL_VERSION,
  McpServerCore,
  NdjsonLineDecoder,
} from '../src/mcp/protocol.js';
import { createSptMcpTools } from '../src/mcp/tools.js';

const fixtureSpt50 = resolve(process.cwd(), 'tests', 'fixtures', 'spt50');
const makeTempDir = createTempDirTracker();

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
      const result = resp?.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };
      if (!result.isError) {
        const parsed = JSON.parse(result.content[0]?.text ?? '{}') as { sourcePath?: string };
        const normSource = (parsed.sourcePath ?? '').toLowerCase();
        expect(normSource.startsWith(isolatedFixture.toLowerCase())).toBe(false);
      } else {
        expect(result.content[0]?.text).toMatch(/No SPT data source configured/i);
      }
    } finally {
      runtime.dispose();
      if (prevEnvDataDir !== undefined) {
        process.env['SPT_DATA_DIR'] = prevEnvDataDir;
      } else {
        delete process.env['SPT_DATA_DIR'];
      }
    }
  });
});
