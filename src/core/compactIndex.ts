import { ENTITY_KIND_LABELS, type CompactEntity, type IndexSummary, type SerializedIndexPayload } from './types.js';
import { normalizeMongoId } from './json.js';

export class CompactIndex {
  public readonly summary: IndexSummary;
  private readonly entitiesById: Map<string, CompactEntity>;
  private readonly catalogIds: Set<string>;
  private readonly allEntities: CompactEntity[];

  public constructor(payload: SerializedIndexPayload) {
    this.summary = payload.summary;
    this.allEntities = payload.entities;
    this.entitiesById = new Map<string, CompactEntity>();
    for (const entity of payload.entities) {
      this.entitiesById.set(entity.id, entity);
    }
    this.catalogIds = new Set<string>(payload.catalogIds);
    for (const entity of payload.entities) {
      this.catalogIds.add(entity.id);
    }
  }

  public get(id: string): CompactEntity | undefined {
    const normalized = normalizeMongoId(id);
    if (!normalized) {
      return undefined;
    }
    return this.entitiesById.get(normalized);
  }

  public hasCatalogId(id: string): boolean {
    const normalized = normalizeMongoId(id);
    if (!normalized) {
      return false;
    }
    return this.catalogIds.has(normalized);
  }

  public getAllEntities(): readonly CompactEntity[] {
    return this.allEntities;
  }

  public getEntityCount(): number {
    return this.entitiesById.size;
  }

  public getCatalogIdCount(): number {
    return this.catalogIds.size;
  }

  public getCatalogIds(): string[] {
    return Array.from(this.catalogIds);
  }
}

export function isAbstractNodeEntity(entity: Pick<CompactEntity, 'kind'>): boolean {
  return entity.kind === 'node' || entity.kind === 'customizationNode';
}

export function getDisplayableShortName(
  entity: Pick<CompactEntity, 'kind' | 'name' | 'shortName'>
): string | undefined {
  const shortName = entity.shortName?.trim();
  if (!shortName || shortName === entity.name) {
    return undefined;
  }
  if (isAbstractNodeEntity(entity) && shortName === 'Item') {
    return undefined;
  }
  return shortName;
}

export function formatInlineLabel(entity: CompactEntity): string {
  return getDisplayableShortName(entity) ?? entity.name;
}

export interface HoverActionOptions {
  openRawJsonCommand?: string;
  copyIdCommand?: string;
  peekDescendantsCommand?: string;
  parentEntity?: Pick<CompactEntity, 'id' | 'kind' | 'name'>;
  customSourceLabel?: string;
  canJumpToCustomDeclaration?: boolean;
  isSelfId?: boolean;
}

export function encodeCommandUri(commandId: string, args: readonly unknown[]): string {
  const encoded = encodeURIComponent(JSON.stringify(args))
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');
  return `command:${commandId}?${encoded}`;
}

export function formatHoverMarkdown(
  entity: CompactEntity,
  options: { isSnapshot?: boolean; locale?: string; actions?: HoverActionOptions } = {}
): string {
  const isSelfId = Boolean(options.actions?.isSelfId);
  const kindLabel = sanitizeCodeSpan(
    isSelfId ? 'Workspace Self-ID' : (ENTITY_KIND_LABELS[entity.kind] ?? entity.kind)
  );
  const lines: string[] = [];

  const isAbstractNode = isAbstractNodeEntity(entity);
  const displayShortName = getDisplayableShortName(entity);
  const title = displayShortName
    ? `**${escapeMdSingleLine(entity.name)}** (${escapeMdSingleLine(displayShortName)})`
    : `**${escapeMdSingleLine(entity.name)}**`;
  lines.push(`${title}  `);

  const badges: string[] = [`\`${kindLabel}\``, `\`${sanitizeCodeSpan(entity.id)}\``];
  if (isSelfId) {
    if (options.actions?.customSourceLabel) {
      const safeSource = sanitizeCodeSpan(options.actions.customSourceLabel);
      if (safeSource) {
        badges.push(`\`${safeSource}\``);
      }
    }
  } else if (entity.source === 'sptids' || entity.kind === 'custom') {
    const safeSource = sanitizeCodeSpan(options.actions?.customSourceLabel ?? '') || '.sptids';
    badges.push(`\`${safeSource}\``);
  } else if (options.isSnapshot) {
    badges.push('`Snapshot (English display names)`');
  } else if (options.locale && options.locale !== 'en') {
    badges.push(`\`locale: ${sanitizeCodeSpan(options.locale)}\``);
  }
  lines.push(badges.join(' · '));

  if (options.actions) {
    const actionLinks: string[] = [];
    if (
      options.actions.openRawJsonCommand &&
      !isSelfId &&
      entity.source !== 'sptids' &&
      entity.kind !== 'custom'
    ) {
      actionLinks.push(
        `[Inspect Raw JSON](${encodeCommandUri(options.actions.openRawJsonCommand, [
          { id: entity.id, kind: entity.kind },
        ])})`
      );
    } else if (
      options.actions.openRawJsonCommand &&
      options.actions.canJumpToCustomDeclaration &&
      (isSelfId || entity.source === 'sptids' || entity.kind === 'custom')
    ) {
      actionLinks.push(
        `[Go to Declaration](${encodeCommandUri(options.actions.openRawJsonCommand, [
          { id: entity.id, kind: entity.kind },
        ])})`
      );
    }
    if (options.actions.copyIdCommand) {
      actionLinks.push(
        `[Copy ID](${encodeCommandUri(options.actions.copyIdCommand, [entity.id])})`
      );
    }
    if (options.actions.peekDescendantsCommand) {
      actionLinks.push(
        `[Peek Descendants](${encodeCommandUri(options.actions.peekDescendantsCommand, [
          { id: entity.id },
        ])})`
      );
    }
    const parent = options.actions.parentEntity;
    if (
      options.actions.openRawJsonCommand &&
      parent &&
      parent.kind !== 'custom'
    ) {
      actionLinks.push(
        `[Inspect Parent](${encodeCommandUri(options.actions.openRawJsonCommand, [
          { id: parent.id, kind: parent.kind },
        ])})`
      );
    }
    if (actionLinks.length > 0) {
      lines.push('');
      lines.push(actionLinks.join(' | '));
    }
  }

  const detailRows: string[] = [];
  const resolvedParentName = entity.parentName || options.actions?.parentEntity?.name;
  const resolvedParentId = entity.parentId || options.actions?.parentEntity?.id;
  if (resolvedParentName || resolvedParentId) {
    const safeParentId = sanitizeCodeSpan(resolvedParentId ?? '');
    const safeParentName = resolvedParentName ? escapeMdSingleLine(resolvedParentName) : '';
    if (safeParentName && safeParentId) {
      detailRows.push(`**Parent:** ${safeParentName} (\`${safeParentId}\`)`);
    } else if (safeParentName) {
      detailRows.push(`**Parent:** ${safeParentName}`);
    } else if (safeParentId) {
      detailRows.push(`**Parent:** \`${safeParentId}\``);
    }
  }

  if (entity.meta) {
    const hasBothPrices =
      Object.hasOwn(entity.meta, 'Handbook') && Object.hasOwn(entity.meta, 'Flea');
    const hasSizeAndWeight =
      !isAbstractNode &&
      Object.hasOwn(entity.meta, 'Size') &&
      Object.hasOwn(entity.meta, 'Weight');
    let emittedPrice = false;
    let emittedSizeWeight = false;

    for (const [key, val] of Object.entries(entity.meta)) {
      if (isAbstractNode && key === 'Size') {
        continue;
      }
      if (entity.kind === 'quest' && key === 'Trader' && entity.parentName === String(val)) {
        continue;
      }
      if (hasBothPrices && (key === 'Handbook' || key === 'Flea')) {
        if (!emittedPrice) {
          emittedPrice = true;
          detailRows.push(
            `**Price:** Handbook ${escapeMdSingleLine(String(entity.meta['Handbook']))} · Flea ${escapeMdSingleLine(String(entity.meta['Flea']))}`
          );
        }
        continue;
      }
      if (hasSizeAndWeight && (key === 'Size' || key === 'Weight')) {
        if (!emittedSizeWeight) {
          emittedSizeWeight = true;
          detailRows.push(
            `**Size:** ${escapeMdSingleLine(String(entity.meta['Size']))} · ${escapeMdSingleLine(String(entity.meta['Weight']))}`
          );
        }
        continue;
      }
      const displayKey = key === 'MapKey' ? 'Map Key' : key;
      detailRows.push(`**${escapeMdSingleLine(displayKey)}:** ${escapeMdSingleLine(String(val))}`);
    }
  }

  if (detailRows.length > 0) {
    lines.push('');
    lines.push(detailRows.join('  \n'));
  }

  if (
    entity.description &&
    entity.description.trim().length > 0 &&
    !(isAbstractNode && entity.description.trim() === 'Item')
  ) {
    const cleanDesc = entity.description.trim();
    const truncated = cleanDesc.length > 320 ? `${cleanDesc.slice(0, 317)}...` : cleanDesc;
    lines.push('');
    lines.push(escapeMd(truncated));
  }

  return lines.join('\n');
}

function escapeMd(text: string): string {
  return text.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, '\\$&');
}

function escapeMdSingleLine(text: string): string {
  return escapeMd(text.replace(/[\r\n]+/g, ' ').trim());
}

function sanitizeCodeSpan(text: string): string {
  return text.replace(/[\r\n`]+/g, ' ').trim();
}

const HEX_CHAR_RE = /[0-9a-fA-F]/;
const WORD_CHAR_RE = /[A-Za-z0-9_]/;

export interface ExtractedToken {
  id: string;
  startCol: number;
  endCol: number;
}

/**
 * Extracts a standalone 24-hex MongoId containing `col` on `lineText`,
 * enforcing non-alphanumeric/non-underscore boundaries on both sides.
 */
export function extractMongoIdAtColumn(lineText: string, col: number): ExtractedToken | null {
  if (lineText.length < 24 || col < 0 || col > lineText.length) {
    return null;
  }

  let seed = col;
  if (seed >= lineText.length || !HEX_CHAR_RE.test(lineText.charAt(seed))) {
    seed = col - 1;
    if (seed < 0 || !HEX_CHAR_RE.test(lineText.charAt(seed))) {
      return null;
    }
  }

  let start = seed;
  while (start > 0 && WORD_CHAR_RE.test(lineText.charAt(start - 1))) {
    start--;
  }
  let end = seed + 1;
  while (end < lineText.length && WORD_CHAR_RE.test(lineText.charAt(end))) {
    end++;
  }

  if (end - start !== 24) {
    return null;
  }

  const candidate = lineText.slice(start, end);
  if (!/^[0-9a-fA-F]{24}$/.test(candidate)) {
    return null;
  }

  return {
    id: candidate.toLowerCase(),
    startCol: start,
    endCol: end,
  };
}

