import {
  BULK_PARENT_KINDS,
  STRUCTURAL_KINDS,
  buildParentChildrenMap,
  findTransitiveDescendants,
  parseSearchQuery,
  searchEntities,
} from './search.js';
import { ENTITY_KIND_LABELS, type CompactEntity, type EntityKind } from './types.js';

export type BrowserMode = 'nodes' | 'handbook' | 'kinds';

export const BROWSER_PAGE_SIZE = 200;

export type BrowserNode =
  | {
      type: 'entity';
      id: string;
      entity: CompactEntity;
      mode: BrowserMode;
      leafCount: number;
      hasChildren: boolean;
      filtered?: boolean;
    }
  | {
      type: 'kindGroup';
      kind: EntityKind;
      label: string;
      totalCount: number;
    }
  | {
      type: 'uncategorized';
      label: string;
      totalCount: number;
    }
  | {
      type: 'more';
      parentKey: string;
      mode: BrowserMode;
      offset: number;
      remaining: number;
      parentNode?: BrowserNode;
    };

export interface BrowserRootOptions {
  mode: BrowserMode;
  filter?: string;
  showStructural?: boolean;
  offset?: number;
  pageSize?: number;
}

export interface BrowserChildrenOptions {
  offset?: number;
  pageSize?: number;
}

const TEMPLATE_CONTAINER_KINDS = new Set<EntityKind>(['node', 'customizationNode']);

function compareEntitiesContainersFirst(a: CompactEntity, b: CompactEntity): number {
  const aIsContainer = BULK_PARENT_KINDS.has(a.kind);
  const bIsContainer = BULK_PARENT_KINDS.has(b.kind);
  if (aIsContainer !== bIsContainer) {
    return aIsContainer ? -1 : 1;
  }
  const aUnnamed = a.name.toLowerCase() === a.id.toLowerCase();
  const bUnnamed = b.name.toLowerCase() === b.id.toLowerCase();
  if (aUnnamed !== bUnnamed) {
    return aUnnamed ? 1 : -1;
  }
  const cmp = a.name.localeCompare(b.name);
  return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
}

/**
 * Pure, cycle-safe, paginated category & hierarchy tree model over `CompactEntity[]`.
 * Precomputes parent->children buckets and memoized leaf counts once per index revision.
 */
export class HierarchyBrowserModel {
  private readonly allEntities: readonly CompactEntity[];
  private readonly entityById = new Map<string, CompactEntity>();
  private readonly parentChildrenMap: Map<string, CompactEntity[]>;
  private readonly templateChildren = new Map<string, CompactEntity[]>();
  private readonly templateRoots: CompactEntity[] = [];
  private readonly handbookChildren = new Map<string, CompactEntity[]>();
  private readonly handbookRoots: CompactEntity[] = [];
  private readonly uncategorizedItems: CompactEntity[] = [];
  private readonly byKind = new Map<EntityKind, CompactEntity[]>();
  private readonly templateLeafCounts = new Map<string, number>();
  private readonly handbookLeafCounts = new Map<string, number>();
  private cachedContainers: Array<{ entity: CompactEntity; leafCount: number }> | null = null;

  public constructor(entities: readonly CompactEntity[]) {
    this.allEntities = entities;
    for (const e of entities) {
      this.entityById.set(e.id, e);
      let kindBucket = this.byKind.get(e.kind);
      if (!kindBucket) {
        kindBucket = [];
        this.byKind.set(e.kind, kindBucket);
      }
      kindBucket.push(e);
    }

    for (const list of this.byKind.values()) {
      list.sort(compareEntitiesContainersFirst);
    }

    this.parentChildrenMap = buildParentChildrenMap(entities);

    const handbookCategoryIds = new Set<string>();
    for (const e of entities) {
      if (e.kind === 'handbookCategory') {
        handbookCategoryIds.add(e.id);
      }
    }

    for (const e of entities) {
      // 1. Template Node tree (nodes + items + customizationNodes + customizations + node-parented custom items)
      if (
        e.kind === 'node' ||
        e.kind === 'item' ||
        e.kind === 'customizationNode' ||
        e.kind === 'customization' ||
        e.kind === 'custom'
      ) {
        const parentKey = e.parentId?.toLowerCase();
        const parentEntity = parentKey ? this.entityById.get(parentKey) : undefined;
        if (
          parentEntity &&
          (e.kind !== 'custom' || TEMPLATE_CONTAINER_KINDS.has(parentEntity.kind))
        ) {
          let bucket = this.templateChildren.get(parentKey!);
          if (!bucket) {
            bucket = [];
            this.templateChildren.set(parentKey!, bucket);
          }
          bucket.push(e);
        } else if (TEMPLATE_CONTAINER_KINDS.has(e.kind)) {
          this.templateRoots.push(e);
        }
      }

      // 2. Handbook Category tree (handbookCategories via parentId + items via handbookCategoryId)
      if (e.kind === 'handbookCategory') {
        const parentKey = e.parentId?.toLowerCase();
        if (parentKey && handbookCategoryIds.has(parentKey)) {
          let bucket = this.handbookChildren.get(parentKey);
          if (!bucket) {
            bucket = [];
            this.handbookChildren.set(parentKey, bucket);
          }
          bucket.push(e);
        } else {
          this.handbookRoots.push(e);
        }
      } else if (e.kind === 'item') {
        const hbKey = e.handbookCategoryId?.toLowerCase();
        if (hbKey && handbookCategoryIds.has(hbKey)) {
          let bucket = this.handbookChildren.get(hbKey);
          if (!bucket) {
            bucket = [];
            this.handbookChildren.set(hbKey, bucket);
          }
          bucket.push(e);
        } else {
          this.uncategorizedItems.push(e);
        }
      }
    }

    this.templateRoots.sort(compareEntitiesContainersFirst);
    this.handbookRoots.sort(compareEntitiesContainersFirst);
    this.uncategorizedItems.sort(compareEntitiesContainersFirst);
    for (const list of this.templateChildren.values()) {
      list.sort(compareEntitiesContainersFirst);
    }
    for (const list of this.handbookChildren.values()) {
      list.sort(compareEntitiesContainersFirst);
    }

    // Precompute cycle-safe memoized leaf counts for container nodes
    for (const e of entities) {
      if (TEMPLATE_CONTAINER_KINDS.has(e.kind)) {
        this.computeLeafCount(e.id, this.templateChildren, this.templateLeafCounts, new Set());
      } else if (e.kind === 'handbookCategory') {
        this.computeLeafCount(e.id, this.handbookChildren, this.handbookLeafCounts, new Set());
      }
    }
  }

  private computeLeafCount(
    nodeId: string,
    childrenMap: ReadonlyMap<string, readonly CompactEntity[]>,
    memo: Map<string, number>,
    visiting: Set<string>
  ): number {
    const cached = memo.get(nodeId);
    if (cached !== undefined) {
      return cached;
    }
    if (visiting.has(nodeId)) {
      return 0;
    }
    visiting.add(nodeId);
    let total = 0;
    const children = childrenMap.get(nodeId);
    if (children) {
      for (const child of children) {
        if (BULK_PARENT_KINDS.has(child.kind)) {
          total += this.computeLeafCount(child.id, childrenMap, memo, visiting);
        } else {
          total += 1;
        }
      }
    }
    visiting.delete(nodeId);
    memo.set(nodeId, total);
    return total;
  }

  private toEntityNode(
    entity: CompactEntity,
    mode: BrowserMode,
    options: { flat?: boolean } = {}
  ): BrowserNode {
    const childrenMap = options.flat
      ? undefined
      : mode === 'handbook'
        ? this.handbookChildren
        : mode === 'nodes'
          ? this.templateChildren
          : undefined;
    const directChildren = childrenMap?.get(entity.id) ?? [];
    // Resolve real descendant count from entity.kind regardless of active mode or filter
    const leafCount =
      entity.kind === 'handbookCategory'
        ? (this.handbookLeafCounts.get(entity.id) ?? 0)
        : TEMPLATE_CONTAINER_KINDS.has(entity.kind)
          ? (this.templateLeafCounts.get(entity.id) ?? 0)
          : 0;

    return {
      type: 'entity',
      id: entity.id,
      entity,
      mode,
      leafCount,
      hasChildren: !options.flat && directChildren.length > 0,
      filtered: options.flat ? true : undefined,
    };
  }

  private paginateEntities(
    items: readonly CompactEntity[],
    mode: BrowserMode,
    parentKey: string,
    parentNode: BrowserNode | undefined,
    offset = 0,
    pageSize = BROWSER_PAGE_SIZE,
    flat = false
  ): BrowserNode[] {
    const safeOffset = Math.max(0, offset);
    const slice = items.slice(safeOffset, safeOffset + pageSize);
    const nodes: BrowserNode[] = slice.map((e) => this.toEntityNode(e, mode, { flat }));
    const remaining = items.length - (safeOffset + slice.length);
    if (remaining > 0) {
      nodes.push({
        type: 'more',
        parentKey,
        mode,
        offset: safeOffset + slice.length,
        remaining,
        parentNode,
      });
    }
    return nodes;
  }

  public getRoots(options: BrowserRootOptions): BrowserNode[] {
    const pageSize = options.pageSize ?? BROWSER_PAGE_SIZE;
    const offset = options.offset ?? 0;
    const rawFilter = options.filter?.trim().toLowerCase() ?? '';

    if (rawFilter.length > 0) {
      const parsed = parseSearchQuery(rawFilter);
      const usesStructuredPrefix =
        parsed.kindFilter !== null ||
        parsed.includeCustomSource ||
        parsed.parentFilters.length > 0 ||
        parsed.hasEmptyParentFilter;

      let matches: CompactEntity[];
      if (usesStructuredPrefix) {
        const res = searchEntities(this.allEntities, rawFilter, {
          limit: Math.max(1, this.allEntities.length),
          parentChildrenMap: this.parentChildrenMap,
          includeStructural: options.showStructural ? true : undefined,
        });
        matches = [...res.hits];
      } else {
        const tokens = rawFilter.split(/\s+/).filter((t) => t.length > 0);
        matches = [];
        for (const entity of this.allEntities) {
          if (!options.showStructural && STRUCTURAL_KINDS.has(entity.kind)) {
            continue;
          }
          const hay = `${entity.name} ${entity.shortName ?? ''} ${entity.id} ${entity.parentName ?? ''}`.toLowerCase();
          if (tokens.every((t) => hay.includes(t))) {
            matches.push(entity);
          }
        }
      }
      matches.sort(compareEntitiesContainersFirst);
      // Filtered results stay flat (hasChildren: false) so parent + matched children never collide on TreeItem.id
      return this.paginateEntities(
        matches,
        options.mode,
        `filter:${rawFilter}`,
        undefined,
        offset,
        pageSize,
        true
      );
    }

    if (options.mode === 'nodes') {
      return this.paginateEntities(this.templateRoots, 'nodes', 'roots:nodes', undefined, offset, pageSize);
    }

    if (options.mode === 'handbook') {
      const nodes = this.paginateEntities(
        this.handbookRoots,
        'handbook',
        'roots:handbook',
        undefined,
        offset,
        pageSize
      );
      if (offset === 0 && this.uncategorizedItems.length > 0) {
        nodes.push({
          type: 'uncategorized',
          label: 'Uncategorized Items',
          totalCount: this.uncategorizedItems.length,
        });
      }
      return nodes;
    }

    // 'kinds' mode: hide structural kinds by default unless showStructural === true
    const groups: BrowserNode[] = [];
    for (const [kind, list] of this.byKind.entries()) {
      if (list.length === 0) {
        continue;
      }
      if (!options.showStructural && STRUCTURAL_KINDS.has(kind)) {
        continue;
      }
      groups.push({
        type: 'kindGroup',
        kind,
        label: ENTITY_KIND_LABELS[kind] ?? kind,
        totalCount: list.length,
      });
    }
    groups.sort((a, b) => {
      const aCount = a.type === 'kindGroup' ? a.totalCount : 0;
      const bCount = b.type === 'kindGroup' ? b.totalCount : 0;
      return bCount - aCount;
    });
    return groups;
  }

  public getChildren(parent: BrowserNode, options: BrowserChildrenOptions = {}): BrowserNode[] {
    const offset = options.offset ?? 0;
    const pageSize = options.pageSize ?? BROWSER_PAGE_SIZE;

    if (parent.type === 'uncategorized') {
      return this.paginateEntities(
        this.uncategorizedItems,
        'handbook',
        'uncategorized',
        parent,
        offset,
        pageSize
      );
    }

    if (parent.type === 'kindGroup') {
      const list = this.byKind.get(parent.kind) ?? [];
      return this.paginateEntities(
        list,
        'kinds',
        `kind:${parent.kind}`,
        parent,
        offset,
        pageSize
      );
    }

    if (parent.type === 'entity') {
      const childrenMap =
        parent.mode === 'handbook'
          ? this.handbookChildren
          : parent.mode === 'nodes'
            ? this.templateChildren
            : undefined;
      const children = childrenMap?.get(parent.id) ?? [];
      return this.paginateEntities(
        children,
        parent.mode,
        `entity:${parent.mode}:${parent.id}`,
        parent,
        offset,
        pageSize
      );
    }

    return [];
  }

  public getDescendants(entityId: string): CompactEntity[] {
    return findTransitiveDescendants(this.allEntities, entityId, this.parentChildrenMap);
  }

  public getEntity(entityId: string): CompactEntity | undefined {
    return this.entityById.get(entityId.toLowerCase());
  }

  public getContainerEntries(): readonly { entity: CompactEntity; leafCount: number }[] {
    if (this.cachedContainers) {
      return this.cachedContainers;
    }

    const visited = new Set<string>();
    const entries: Array<{ entity: CompactEntity; leafCount: number }> = [];
    const walk = (nodes: readonly BrowserNode[]): void => {
      for (const node of nodes) {
        if (node.type !== 'entity' || !BULK_PARENT_KINDS.has(node.entity.kind)) {
          continue;
        }
        if (visited.has(node.entity.id)) {
          continue;
        }
        visited.add(node.entity.id);
        if (node.leafCount > 0) {
          entries.push({ entity: node.entity, leafCount: node.leafCount });
        }
        if (node.hasChildren) {
          walk(this.getChildren(node, { offset: 0, pageSize: Number.MAX_SAFE_INTEGER }));
        }
      }
    };

    walk(this.getRoots({ mode: 'handbook', offset: 0, pageSize: Number.MAX_SAFE_INTEGER }));
    walk(this.getRoots({ mode: 'nodes', offset: 0, pageSize: Number.MAX_SAFE_INTEGER }));

    entries.sort((a, b) => {
      if (a.entity.kind !== b.entity.kind) {
        if (a.entity.kind === 'handbookCategory') {
          return -1;
        }
        if (b.entity.kind === 'handbookCategory') {
          return 1;
        }
      }
      const nameCmp = a.entity.name.localeCompare(b.entity.name);
      return nameCmp !== 0 ? nameCmp : a.entity.id.localeCompare(b.entity.id);
    });

    this.cachedContainers = entries;
    return entries;
  }

  public resolveContainerParentId(candidateId: string): string | null {
    const entity = this.getEntity(candidateId);
    if (!entity) {
      return null;
    }
    if (BULK_PARENT_KINDS.has(entity.kind)) {
      return entity.id;
    }
    if (entity.parentId) {
      const parent = this.getEntity(entity.parentId);
      if (parent && BULK_PARENT_KINDS.has(parent.kind)) {
        return parent.id;
      }
    }
    if (entity.handbookCategoryId) {
      const hbParent = this.getEntity(entity.handbookCategoryId);
      if (hbParent && BULK_PARENT_KINDS.has(hbParent.kind)) {
        return hbParent.id;
      }
    }
    return null;
  }
}
