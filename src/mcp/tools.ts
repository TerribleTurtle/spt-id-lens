import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { annotateTextWithNames } from '../core/annotateSelection.js';
import { CompactIndex } from '../core/compactIndex.js';
import { scanWorkspaceFoldersForDiagnostics } from '../core/diagnosticsEngine.js';
import { HierarchyBrowserModel } from '../core/hierarchyBrowser.js';
import {
  extractRawEntityCached,
  loadIndex,
  SnapshotObjectCache,
} from '../core/indexFacade.js';
import {
  hasUncOrDeviceTarget,
  isPathContainedInRoot,
  isUncOrDevicePath,
  normalizePathKey,
} from '../core/fsSecurity.js';
import {
  getArray,
  getBoolean,
  getNonEmptyString,
  getNumber,
  normalizeMongoId,
  type JsonRecord,
} from '../core/json.js';
import { generateMongoId } from '../core/mongoId.js';
import { discoverSptInstalls, isSafeLocaleCode } from '../core/paths.js';
import { formatRawEntityDocument } from '../core/rawEntityExtractor.js';
import {
  buildParentChildrenMap,
  collectCombinedEntities,
  formatBulkDescendantsSnippet,
  MAX_SEARCH_QUERY_CHARS,
  searchEntities,
} from '../core/search.js';
import { loadWorkspaceSptIds } from '../core/sptidsLoader.js';
import {
  isValidEntityKind,
  type CompactEntity,
  type EntityKind,
} from '../core/types.js';
import type { McpToolCallResult, McpToolSpec } from './protocol.js';

const MAX_LOOKUP_IDS = 50;
const MAX_SEARCH_LIMIT = 100;
const MAX_DESCENDANTS_LIMIT = 500;
const MAX_MONGOID_COUNT = 50;
const MAX_ANNOTATE_BYTES = 256 * 1024;
const MAX_MCP_SCAN_RESULTS = 200;
const MAX_MCP_SCAN_FILES = 2000;

interface LoadedMcpState {
  index: CompactIndex;
  customEntities: ReadonlyMap<string, CompactEntity>;
  combinedEntities: readonly CompactEntity[];
  parentChildrenMap: ReadonlyMap<string, readonly CompactEntity[]>;
  browserModel: HierarchyBrowserModel;
}

export interface McpRuntimeConfig {
  /** Startup-locked SPT install root, SPT_Data folder, or .json.gz v2 snapshot (never per-call overridable). */
  dataSource?: string;
  locale?: string;
  cacheDir?: string;
  /** Startup-locked workspace roots allowed for `spt_scan_workspace` and `.sptids*` loading. */
  allowedWorkspaces?: readonly string[];
}

export interface SptMcpRuntime {
  readonly tools: readonly McpToolSpec[];
  dispose(): void;
}

function okJson(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function okText(text: string): McpToolCallResult {
  return {
    content: [{ type: 'text', text }],
  };
}

function errorText(message: string): McpToolCallResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

export function createSptMcpTools(config: McpRuntimeConfig): SptMcpRuntime {
  const requestedLocale = config.locale?.trim() || 'en';
  const locale = isSafeLocaleCode(requestedLocale) ? requestedLocale : 'en';
  const cacheDir = config.cacheDir?.trim() || undefined;
  if (cacheDir && hasUncOrDeviceTarget(cacheDir)) {
    throw new Error(`UNC and Windows device paths are blocked for --cache-dir: ${cacheDir}`);
  }

  // Canonicalize and freeze allowed workspace roots strictly at startup (non-UNC real dirs)
  const allowedWorkspaces: string[] = [];
  const seenWorkspaces = new Set<string>();
  for (const rawWs of config.allowedWorkspaces ?? []) {
    const trimmed = rawWs.trim();
    if (trimmed.length === 0 || hasUncOrDeviceTarget(trimmed)) {
      continue;
    }
    try {
      const realWs = realpathSync(resolve(trimmed));
      if (isUncOrDevicePath(realWs) || !statSync(realWs).isDirectory()) {
        continue;
      }
      const dedupeKey = normalizePathKey(realWs);
      if (!seenWorkspaces.has(dedupeKey)) {
        seenWorkspaces.add(dedupeKey);
        allowedWorkspaces.push(realWs);
      }
    } catch {
      continue;
    }
  }

  // Freeze startup data source (auto-discover once if omitted; never overridable by tool arguments)
  let startupDataSource = config.dataSource?.trim() || '';
  if (startupDataSource.length > 0 && hasUncOrDeviceTarget(startupDataSource)) {
    throw new Error(`UNC and Windows device paths are blocked for --data-source: ${startupDataSource}`);
  }

  const snapshotCache = new SnapshotObjectCache();
  let loadedState: LoadedMcpState | null = null;
  let loadPromise: Promise<LoadedMcpState> | null = null;

  const ensureIndex = async (): Promise<LoadedMcpState> => {
    if (loadedState) {
      return loadedState;
    }

    if (!loadPromise) {
      loadPromise = (async (): Promise<LoadedMcpState> => {
        let candidateSource = startupDataSource;
        if (candidateSource.length === 0) {
          const discovered = discoverSptInstalls({
            workspaceFolders: allowedWorkspaces,
            allowWorkspaceDotEnv: false,
          });
          if (discovered.length === 0 || !discovered[0]) {
            throw new Error(
              'No SPT data source configured or auto-detected. Pass --data-source <path> or set SPT_DATA_DIR.'
            );
          }
          candidateSource = discovered[0];
        }

        const payload = await loadIndex({
          sourcePath: candidateSource,
          locale,
          cacheDir,
        });
        startupDataSource = candidateSource;
        const idx = new CompactIndex(payload);
        const sptids =
          allowedWorkspaces.length > 0
            ? loadWorkspaceSptIds(allowedWorkspaces, undefined, locale)
            : { entities: new Map<string, CompactEntity>() };
        const combined = collectCombinedEntities(idx, sptids.entities);
        const parentChildrenMap = buildParentChildrenMap(combined);

        const state: LoadedMcpState = {
          index: idx,
          customEntities: sptids.entities,
          combinedEntities: combined,
          parentChildrenMap,
          browserModel: new HierarchyBrowserModel(combined),
        };
        loadedState = state;
        return state;
      })().finally(() => {
        loadPromise = null;
      });
    }

    return loadPromise;
  };

  const resolveAllowedScanTargets = (rawPath?: string): string[] | string => {
    if (allowedWorkspaces.length === 0) {
      return 'Workspace scanning is disabled because no --workspace root was configured at server startup.';
    }
    if (!rawPath || rawPath.trim().length === 0) {
      return allowedWorkspaces;
    }
    const trimmed = rawPath.trim();
    if (isUncOrDevicePath(trimmed)) {
      return `Blocked UNC/device path in spt_scan_workspace: ${trimmed}`;
    }
    const primaryRoot = allowedWorkspaces[0];
    const candidate = isAbsolute(trimmed)
      ? resolve(trimmed)
      : resolve(primaryRoot ?? '.', trimmed);
    if (hasUncOrDeviceTarget(candidate)) {
      return `Blocked UNC/device path in spt_scan_workspace: ${trimmed}`;
    }
    const contained = allowedWorkspaces.some((root) => isPathContainedInRoot(candidate, root));
    if (!contained) {
      return `Path "${trimmed}" is outside allowed --workspace root(s).`;
    }
    try {
      const realCandidate = realpathSync(candidate);
      if (!statSync(realCandidate).isDirectory()) {
        return `Path "${trimmed}" must be an existing directory inside allowed --workspace root(s).`;
      }
      return [realCandidate];
    } catch {
      return `Path "${trimmed}" must be an existing directory inside allowed --workspace root(s).`;
    }
  };

  const tools: McpToolSpec[] = [
    {
      name: 'spt_lookup_id',
      description:
        'Resolve one or more 24-hex SPT MongoIds offline to their entity kind, name, shortName, parent, handbook category, and item/quest/hideout stats.',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Single 24-hex MongoId to resolve.' },
          ids: {
            type: 'array',
            items: { type: 'string' },
            description: 'Up to 50 24-hex MongoIds to resolve in one call.',
          },
        },
        additionalProperties: false,
      },
      handler: async (args: JsonRecord) => {
        const rawIds: string[] = [];
        const single = getNonEmptyString(args, 'id');
        if (single) {
          rawIds.push(single);
        }
        const list = getArray(args, 'ids');
        if (list) {
          for (const el of list) {
            if (rawIds.length >= MAX_LOOKUP_IDS) {
              break;
            }
            if (typeof el === 'string' && el.trim().length > 0) {
              rawIds.push(el.trim());
            }
          }
        }
        if (rawIds.length === 0) {
          return errorText('Provide either "id" or a non-empty "ids" array of 24-hex MongoIds.');
        }

        const { index, customEntities } = await ensureIndex();
        const results = rawIds.slice(0, MAX_LOOKUP_IDS).map((raw) => {
          const id = normalizeMongoId(raw);
          if (!id) {
            return { query: raw, found: false, reason: 'Invalid 24-hex MongoId format.' };
          }
          const entity = index.get(id) ?? customEntities.get(id);
          if (!entity) {
            return { query: raw, id, found: false };
          }
          return { query: raw, found: true, entity };
        });

        return okJson({ count: results.length, results });
      },
    },
    {
      name: 'spt_search_entities',
      description:
        'Search SPT entities offline by name, shortName, ID, or filters (@item, @quest, @trader, @location, @hideout, @preset, @achievement, @suit, @customization, @handbook, @parent:<node>, @custom).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query or filter expression.' },
          limit: { type: 'integer', description: 'Max results to return (1-100, default 25).' },
          includeStructural: {
            type: 'boolean',
            description: 'Include structural IDs (slots, prototypes, quest conditions).',
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      handler: async (args: JsonRecord) => {
        const query = getNonEmptyString(args, 'query') ?? '';
        if (query.length > MAX_SEARCH_QUERY_CHARS) {
          return errorText(`Search query exceeds maximum length (${MAX_SEARCH_QUERY_CHARS} chars).`);
        }
        const rawLimit = getNumber(args, 'limit') ?? 25;
        const limit = Math.max(1, Math.min(Math.trunc(rawLimit), MAX_SEARCH_LIMIT));
        const includeStructural = getBoolean(args, 'includeStructural') ?? false;

        const { combinedEntities, parentChildrenMap } = await ensureIndex();
        const result = searchEntities(combinedEntities, query, {
          limit,
          includeStructural,
          parentChildrenMap,
        });

        return okJson({
          query,
          totalMatches: result.totalMatches,
          hasMore: result.hasMore,
          hits: result.hits,
        });
      },
    },
    {
      name: 'spt_get_raw_entity',
      description:
        'Extract the raw SPT JSON object for a vanilla 24-hex entity ID (full live SPT_Data entry or pruned v2 snapshot entry).',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '24-hex MongoId of a vanilla SPT entity.' },
          kind: { type: 'string', description: 'Optional EntityKind hint if known.' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      handler: async (args: JsonRecord) => {
        const rawId = getNonEmptyString(args, 'id');
        const id = normalizeMongoId(rawId);
        if (!id) {
          return errorText('Expected a valid 24-hex MongoId in "id".');
        }

        const { index } = await ensureIndex();
        const entity = index.get(id);
        const rawKind = getNonEmptyString(args, 'kind');
        const kind: EntityKind | undefined =
          rawKind && isValidEntityKind(rawKind) ? rawKind : entity?.kind;
        if (!kind || kind === 'custom') {
          return errorText(`Entity "${id}" was not found in the vanilla SPT catalog.`);
        }

        const extracted = await extractRawEntityCached({
          sourcePath: index.summary.source.rootPath,
          id,
          kind,
          hint: entity
            ? {
                parentId: entity.parentId,
                mapKey:
                  typeof entity.meta?.['MapKey'] === 'string'
                    ? entity.meta['MapKey']
                    : undefined,
                configFile:
                  typeof entity.meta?.['Config'] === 'string'
                    ? entity.meta['Config']
                    : undefined,
              }
            : undefined,
          snapshotCache,
        });

        if (!extracted.found) {
          return errorText(extracted.reason ?? `Raw JSON not found for ${kind}/${id}.`);
        }

        return okText(
          formatRawEntityDocument({
            id,
            kind,
            entityName: entity?.name,
            result: extracted,
          })
        );
      },
    },
    {
      name: 'spt_list_descendants',
      description:
        'List all transitive leaf item descendants of an SPT Template Node, Customization Node, or Handbook Category ID.',
      inputSchema: {
        type: 'object',
        properties: {
          parentId: { type: 'string', description: '24-hex ID of the parent Node or Handbook Category.' },
          format: {
            type: 'string',
            enum: ['json', 'snippet'],
            description: 'Return structured JSON array or commented JSONC snippet lines.',
          },
          limit: { type: 'integer', description: 'Max descendants to return (1-500, default 200).' },
        },
        required: ['parentId'],
        additionalProperties: false,
      },
      handler: async (args: JsonRecord) => {
        const parentId = normalizeMongoId(getNonEmptyString(args, 'parentId'));
        if (!parentId) {
          return errorText('Expected a valid 24-hex MongoId in "parentId".');
        }
        const format = getNonEmptyString(args, 'format') === 'snippet' ? 'snippet' : 'json';
        const rawLimit = getNumber(args, 'limit') ?? 200;
        const limit = Math.max(1, Math.min(Math.trunc(rawLimit), MAX_DESCENDANTS_LIMIT));

        const { browserModel } = await ensureIndex();
        const parent = browserModel.getEntity(parentId);
        const all = browserModel.getDescendants(parentId);
        const slice = all.slice(0, limit);

        if (format === 'snippet') {
          return okText(formatBulkDescendantsSnippet(slice));
        }

        return okJson({
          parentId,
          parentName: parent?.name ?? parentId,
          totalCount: all.length,
          truncated: all.length > slice.length,
          descendants: slice.map((e) => ({
            id: e.id,
            kind: e.kind,
            name: e.name,
            shortName: e.shortName,
          })),
        });
      },
    },
    {
      name: 'spt_scan_workspace',
      description:
        'Scan an allowed startup --workspace directory (or subfolder inside it) for unrecognized 24-hex SPT IDs and .sptids vanilla-shadow warnings.',
      inputSchema: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: 'Optional subfolder path inside the startup-allowed --workspace root(s).',
          },
          includeTests: {
            type: 'boolean',
            description: 'Include tests/ directories in the scan (default false).',
          },
        },
        additionalProperties: false,
      },
      handler: async (args: JsonRecord) => {
        const targetOrError = resolveAllowedScanTargets(getNonEmptyString(args, 'path'));
        if (typeof targetOrError === 'string') {
          return errorText(targetOrError);
        }

        const includeTests = getBoolean(args, 'includeTests') ?? false;
        const { index } = await ensureIndex();
        const scan = scanWorkspaceFoldersForDiagnostics(targetOrError, index, {
          includeTests,
          maxFiles: MAX_MCP_SCAN_FILES,
          preferredLocale: locale,
        });

        const cappedResults = scan.results.slice(0, MAX_MCP_SCAN_RESULTS);
        return okJson({
          scannedRoots: targetOrError,
          filesScanned: scan.filesScanned,
          totalDiagnostics: scan.totalDiagnostics,
          filesWithDiagnostics: scan.results.length,
          truncatedByFileCap: scan.truncatedByFileCap,
          truncatedFiles: scan.results.length > cappedResults.length,
          results: cappedResults,
        });
      },
    },
    {
      name: 'spt_generate_mongoid',
      description: 'Generate 1 to 50 fresh monotonic 24-hex BSON MongoIds for new custom SPT entities.',
      inputSchema: {
        type: 'object',
        properties: {
          count: { type: 'integer', description: 'Number of MongoIds to generate (1-50, default 1).' },
        },
        additionalProperties: false,
      },
      handler: (args: JsonRecord) => {
        const rawCount = getNumber(args, 'count') ?? 1;
        const count = Math.max(1, Math.min(Math.trunc(rawCount), MAX_MONGOID_COUNT));
        const ids: string[] = [];
        for (let i = 0; i < count; i++) {
          ids.push(generateMongoId());
        }
        return okJson({ count: ids.length, ids });
      },
    },
    {
      name: 'spt_annotate_text',
      description:
        'Annotate all recognized 24-hex SPT IDs in a code, JSONC, or log snippet with their resolved display names.',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text snippet to annotate (max 256 KB).' },
          ext: {
            type: 'string',
            description: 'Optional file extension controlling style (e.g. ".jsonc", ".cs", ".log").',
          },
        },
        required: ['text'],
        additionalProperties: false,
      },
      handler: async (args: JsonRecord) => {
        const text = typeof args['text'] === 'string' ? args['text'] : '';
        if (Buffer.byteLength(text, 'utf8') > MAX_ANNOTATE_BYTES) {
          return errorText(`Input text exceeds ${MAX_ANNOTATE_BYTES} byte limit.`);
        }
        const ext = getNonEmptyString(args, 'ext') ?? '.jsonc';
        const { index, customEntities } = await ensureIndex();
        const res = annotateTextWithNames({
          text,
          ext,
          lookup: (id) => index.get(id) ?? customEntities.get(id),
        });
        return okJson({
          annotatedCount: res.annotatedCount,
          text: res.text,
        });
      },
    },
    {
      name: 'spt_get_index_summary',
      description:
        'Return the active offline SPT data source summary, locale, entity counts by kind, warnings, and allowed workspace roots.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      handler: async () => {
        const { index, customEntities } = await ensureIndex();
        return okJson({
          sourceKind: index.summary.source.kind,
          sourcePath: index.summary.source.rootPath,
          locale: index.summary.locale,
          availableLocales: index.summary.availableLocales,
          entityCount: index.summary.entityCount,
          catalogIdCount: index.summary.catalogIdCount,
          customSptIdsCount: customEntities.size,
          countsByKind: index.summary.countsByKind,
          fromCache: index.summary.fromCache,
          elapsedMs: index.summary.elapsedMs,
          warnings: index.summary.warnings,
          allowedWorkspaces,
        });
      },
    },
  ];

  return {
    tools,
    dispose: () => {
      snapshotCache.clear();
    },
  };
}
