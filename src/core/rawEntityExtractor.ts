import { normalizeMongoId, type JsonRecord } from './json.js';
import { detectDataSource } from './paths.js';
import { notFoundResult, type RawEntityExtractionResult } from './rawEntityHelpers.js';
import { extractRawEntityFromSnapshot } from './rawEntitySnapshot.js';
import { extractRawEntityFromSptData } from './rawEntitySptData.js';
import { MAX_SNAPSHOT_INFLATED_BYTES } from './snapshotLoader.js';
import {
  ENTITY_KIND_LABELS,
  isValidEntityKind,
  type EntityKind,
  type ExtractRawEntityHint,
} from './types.js';

export type { RawEntityExtractionResult } from './rawEntityHelpers.js';

export const RAW_ENTITY_SCHEME = 'spt-id-lens';
export const RAW_ENTITY_AUTHORITY = 'entity';
export const SNAPSHOT_PRUNED_BANNER =
  '// Pruned snapshot entry — switch to live SPT_Data for full raw JSON';

const VIRTUAL_URI_PATH_RE = /^\/([a-zA-Z]+)\/([0-9a-fA-F]{24})\.jsonc$/;

export function buildRawEntityUriString(kind: EntityKind, id: string): string | null {
  if (!isValidEntityKind(kind) || kind === 'custom') {
    return null;
  }
  const normalized = normalizeMongoId(id);
  if (!normalized) {
    return null;
  }
  return `${RAW_ENTITY_SCHEME}://${RAW_ENTITY_AUTHORITY}/${kind}/${normalized}.jsonc`;
}

export function parseRawEntityUriParts(
  authority: string,
  uriPath: string
): { kind: EntityKind; id: string } | null {
  if (authority !== RAW_ENTITY_AUTHORITY) {
    return null;
  }
  const match = VIRTUAL_URI_PATH_RE.exec(uriPath);
  if (!match) {
    return null;
  }
  const rawKind = match[1];
  const rawId = match[2];
  if (!rawKind || !rawId || !isValidEntityKind(rawKind) || rawKind === 'custom') {
    return null;
  }
  const normalized = normalizeMongoId(rawId);
  if (!normalized) {
    return null;
  }
  return { kind: rawKind, id: normalized };
}

export async function extractRawEntity(
  sourcePath: string,
  rawId: string,
  kind: EntityKind,
  hint?: ExtractRawEntityHint,
  preParsedSnapshot?: JsonRecord
): Promise<RawEntityExtractionResult> {
  const source = detectDataSource(sourcePath);
  if (source.kind === 'snapshot') {
    return extractRawEntityFromSnapshot(
      source.rootPath,
      rawId,
      kind,
      hint,
      MAX_SNAPSHOT_INFLATED_BYTES,
      preParsedSnapshot
    );
  }
  if (!source.resolvedDataRoot || !source.resolvedDatabasePath) {
    return notFoundResult(
      'spt-data',
      `Could not resolve SPT database/ directory under: ${source.rootPath}`
    );
  }
  return extractRawEntityFromSptData(
    { dataRoot: source.resolvedDataRoot, databaseDir: source.resolvedDatabasePath },
    rawId,
    kind,
    hint
  );
}

function sanitizeCommentLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').trim();
}

export function formatRawEntityDocument(params: {
  id: string;
  kind: EntityKind;
  entityName?: string;
  result: RawEntityExtractionResult;
}): string {
  const kindLabel = ENTITY_KIND_LABELS[params.kind] ?? params.kind;
  const normalizedId = normalizeMongoId(params.id) ?? sanitizeCommentLine(params.id);
  const namePrefix = params.entityName
    ? `${sanitizeCommentLine(params.entityName)} (${kindLabel})`
    : kindLabel;

  if (!params.result.found || !params.result.rawJson) {
    const reason = sanitizeCommentLine(
      params.result.reason ?? 'Entry not available in the active SPT data source.'
    );
    return [
      `// Raw SPT JSON not found for ${namePrefix} · ${normalizedId}`,
      `// ${reason}`,
      '{}',
      '',
    ].join('\n');
  }

  const sourceLabel = sanitizeCommentLine(params.result.sourceRelPath ?? 'unknown');
  if (params.result.sourceKind === 'snapshot') {
    return [
      SNAPSHOT_PRUNED_BANNER,
      `// ${namePrefix} · ${normalizedId} · ${sourceLabel}`,
      params.result.rawJson,
      '',
    ].join('\n');
  }

  return [
    `// SPT_Data: ${sourceLabel}`,
    `// ${namePrefix} · ${normalizedId}`,
    params.result.rawJson,
    '',
  ].join('\n');
}
