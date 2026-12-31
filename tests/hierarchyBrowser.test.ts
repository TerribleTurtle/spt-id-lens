import { describe, expect, it } from 'vitest';
import {
  BROWSER_PAGE_SIZE,
  HierarchyBrowserModel,
} from '../src/core/hierarchyBrowser.js';
import {
  buildParentChildrenMap,
  findTransitiveDescendants,
  searchEntities,
} from '../src/core/search.js';
import type { CompactEntity } from '../src/core/types.js';

function makeSampleCatalog(): CompactEntity[] {
  return [
    // Template node hierarchy: Root -> Weapons -> AR -> M4A1
    { id: '100000000000000000000001', kind: 'node', name: 'Item Root' },
    {
      id: '100000000000000000000002',
      kind: 'node',
      name: 'Weapon',
      parentId: '100000000000000000000001',
    },
    {
      id: '100000000000000000000003',
      kind: 'node',
      name: 'Assault Rifle',
      parentId: '100000000000000000000002',
    },
    // Handbook category hierarchy: Gear -> Rifles
    { id: '200000000000000000000001', kind: 'handbookCategory', name: 'Weapons HB' },
    {
      id: '200000000000000000000002',
      kind: 'handbookCategory',
      name: 'Assault Rifles HB',
      parentId: '200000000000000000000001',
    },
    // Items (1 categorized in handbook, 1 uncategorized)
    {
      id: '300000000000000000000001',
      kind: 'item',
      name: 'Colt M4A1',
      shortName: 'M4A1',
      parentId: '100000000000000000000003',
      handbookCategoryId: '200000000000000000000002',
    },
    {
      id: '300000000000000000000002',
      kind: 'item',
      name: 'Hidden Quest Dummy',
      parentId: '100000000000000000000003',
    },
    // Structural entity (hidden by default in kinds mode)
    {
      id: '400000000000000000000001',
      kind: 'itemSlot',
      name: 'M4A1 barrel slot',
      parentId: '300000000000000000000001',
    },
    // Non-structural non-item entity
    { id: '500000000000000000000001', kind: 'trader', name: 'Prapor' },
  ];
}

describe('Phase 4.1: HierarchyBrowserModel & Handbook descendant search', () => {
  it('dual-indexes handbookCategoryId in search.ts so handbookCategory yields leaf items', () => {
    const entities = makeSampleCatalog();
    const map = buildParentChildrenMap(entities);

    // Transitive descendants of top-level Handbook category include categorized leaf items
    const hbDesc = findTransitiveDescendants(entities, '200000000000000000000001', map);
    expect(hbDesc.map((e) => e.id)).toContain('300000000000000000000001');

    // HierarchyBrowserModel.getDescendants returns concrete leaf items only
    const model = new HierarchyBrowserModel(entities);
    expect(model.getDescendants('200000000000000000000001').map((e) => e.id)).toEqual([
      '300000000000000000000001',
    ]);

    // @parent:<handbookCategory> search filter returns categorized leaf items
    const matches = searchEntities(entities, '@parent:200000000000000000000001');
    expect(matches.hits.map((e) => e.id)).toContain('300000000000000000000001');
  });

  it('builds Template Nodes, Handbook Categories (with Uncategorized bucket), and Entity Kinds (structural hidden by default)', () => {
    const model = new HierarchyBrowserModel(makeSampleCatalog());

    // 1. Template Nodes mode
    const nodeRoots = model.getRoots({ mode: 'nodes' });
    expect(nodeRoots).toHaveLength(1);
    expect(nodeRoots[0]).toMatchObject({
      type: 'entity',
      id: '100000000000000000000001',
      leafCount: 2,
      hasChildren: true,
    });
    const weaponLevel = model.getChildren(nodeRoots[0]!);
    expect(weaponLevel[0]).toMatchObject({ id: '100000000000000000000002', leafCount: 2 });

    // 2. Handbook Categories mode + Uncategorized bucket (unnamed hex fallback categories sort below named ones)
    const modelWithUnnamed = new HierarchyBrowserModel([
      ...makeSampleCatalog(),
      { id: '000000000000000000000099', kind: 'handbookCategory', name: '000000000000000000000099' },
    ]);
    const hbOrdered = modelWithUnnamed.getRoots({ mode: 'handbook' });
    expect(hbOrdered.map((n) => (n.type === 'entity' ? n.id : n.type))).toEqual([
      '200000000000000000000001',
      '000000000000000000000099',
      'uncategorized',
    ]);

    const hbRoots = model.getRoots({ mode: 'handbook' });
    expect(hbRoots.map((n) => n.type)).toEqual(['entity', 'uncategorized']);
    expect(hbRoots[0]).toMatchObject({ id: '200000000000000000000001', leafCount: 1 });
    expect(hbRoots[1]).toMatchObject({ type: 'uncategorized', totalCount: 1 });
    const uncatChildren = model.getChildren(hbRoots[1]!);
    expect(uncatChildren).toHaveLength(1);
    expect(uncatChildren[0]?.type === 'entity' ? uncatChildren[0].id : '').toBe(
      '300000000000000000000002'
    );

    // 3. Entity Kinds mode hides structural kinds by default, reveals when showStructural=true
    const kindRootsDefault = model.getRoots({ mode: 'kinds' });
    expect(kindRootsDefault.some((n) => n.type === 'kindGroup' && n.kind === 'itemSlot')).toBe(
      false
    );
    const kindRootsAll = model.getRoots({ mode: 'kinds', showStructural: true });
    expect(kindRootsAll.some((n) => n.type === 'kindGroup' && n.kind === 'itemSlot')).toBe(true);
  });

  it('handles cyclic parent chains without infinite recursion and paginates > 200 children', () => {
    const cyclic: CompactEntity[] = [
      { id: 'aa0000000000000000000001', kind: 'node', name: 'Cycle A', parentId: 'aa0000000000000000000002' },
      { id: 'aa0000000000000000000002', kind: 'node', name: 'Cycle B', parentId: 'aa0000000000000000000001' },
      { id: 'bb0000000000000000000001', kind: 'node', name: 'Big Node' },
    ];
    for (let i = 0; i < BROWSER_PAGE_SIZE + 25; i++) {
      const hex = i.toString(16).padStart(24, '0');
      cyclic.push({
        id: hex,
        kind: 'item',
        name: `Bulk Item ${String(i).padStart(3, '0')}`,
        parentId: 'bb0000000000000000000001',
      });
    }

    const model = new HierarchyBrowserModel(cyclic);
    expect(model.getDescendants('aa0000000000000000000001')).toEqual([]);

    const bigNode = model.getRoots({ mode: 'nodes' }).find(
      (n) => n.type === 'entity' && n.id === 'bb0000000000000000000001'
    );
    expect(bigNode).toBeDefined();
    const page1 = model.getChildren(bigNode!);
    expect(page1).toHaveLength(BROWSER_PAGE_SIZE + 1);
    const moreNode = page1[page1.length - 1]!;
    expect(moreNode).toMatchObject({
      type: 'more',
      offset: BROWSER_PAGE_SIZE,
      remaining: 25,
    });

    const page2 = model.getChildren(bigNode!, { offset: BROWSER_PAGE_SIZE });
    expect(page2).toHaveLength(25);
  });

  it('filters flatly without duplicate collapsible IDs and preserves real leaf counts in kinds mode', () => {
    const model = new HierarchyBrowserModel(makeSampleCatalog());
    // Filtering for a container name returns flat results (hasChildren: false) with real leafCount
    const filtered = model.getRoots({ mode: 'nodes', filter: 'Assault Rifle' });
    expect(filtered.length).toBeGreaterThanOrEqual(1);
    for (const node of filtered) {
      expect(node.type).toBe('entity');
      if (node.type === 'entity') {
        expect(node.hasChildren).toBe(false);
        if (node.id === '100000000000000000000003') {
          expect(node.leafCount).toBe(2);
        }
      }
    }

    // Kinds mode preserves real leaf counts on Template Node and Handbook Category entries
    const kindsRoots = model.getRoots({ mode: 'kinds' });
    const nodeKind = kindsRoots.find((g) => g.type === 'kindGroup' && g.kind === 'node');
    expect(nodeKind).toBeDefined();
    const nodeChildren = model.getChildren(nodeKind!);
    const rootNodeInKinds = nodeChildren.find(
      (n) => n.type === 'entity' && n.id === '100000000000000000000001'
    );
    expect(rootNodeInKinds?.type === 'entity' ? rootNodeInKinds.leafCount : -1).toBe(2);

    // Structured @kind and @parent: filter prefixes work identically to Quick Search
    const traderFilter = model.getRoots({ mode: 'handbook', filter: '@trader prapor' });
    expect(traderFilter).toHaveLength(1);
    expect(traderFilter[0]?.type === 'entity' ? traderFilter[0].id : '').toBe(
      '500000000000000000000001'
    );

    const parentFilter = model.getRoots({
      mode: 'handbook',
      filter: '@parent:200000000000000000000001',
    });
    expect(parentFilter.map((n) => (n.type === 'entity' ? n.id : ''))).toEqual([
      '300000000000000000000001',
    ]);
  });

  it('exposes sorted memoized container entries and resolves leaf items to container parents', () => {
    const model = new HierarchyBrowserModel(makeSampleCatalog());

    const containers = model.getContainerEntries();
    expect(containers.length).toBeGreaterThanOrEqual(3);
    // Handbook categories sort ahead of template nodes
    expect(containers[0]?.entity.kind).toBe('handbookCategory');
    expect(containers.every((c) => c.leafCount > 0)).toBe(true);
    // Memoized reference equality on repeat calls
    expect(model.getContainerEntries()).toBe(containers);

    // Direct container resolves to itself
    expect(model.resolveContainerParentId('100000000000000000000003')).toBe(
      '100000000000000000000003'
    );
    // Leaf item resolves to its template node parent
    expect(model.resolveContainerParentId('300000000000000000000001')).toBe(
      '100000000000000000000003'
    );
    // Unknown ID returns null
    expect(model.resolveContainerParentId('deadbeefdeadbeefdeadbeef')).toBeNull();
  });

  it('attaches custom (.sptids) entities under Template Nodes when parentId points to a node, but not under traders or items', () => {
    const customInNodeId = '69c000000000000000000001';
    const customInTraderId = '69c000000000000000000002';
    const customInItemId = '69c000000000000000000003';

    const model = new HierarchyBrowserModel([
      ...makeSampleCatalog(),
      {
        id: customInNodeId,
        kind: 'custom',
        name: 'Legacy .sptids Rifle',
        parentId: '100000000000000000000003', // Assault Rifle node
        source: 'sptids',
      },
      {
        id: customInTraderId,
        kind: 'custom',
        name: 'Trader-Parented Custom',
        parentId: '500000000000000000000001', // Prapor (trader, not a Template Node)
        source: 'sptids',
      },
      {
        id: customInItemId,
        kind: 'custom',
        name: 'Item-Parented Custom',
        parentId: '300000000000000000000001', // M4A1 (item, not a Template Node)
        source: 'sptids',
      },
    ]);

    const rootNodes = model.getRoots({ mode: 'nodes' });
    expect(rootNodes).toHaveLength(1);
    // Leaf count increases from 2 -> 3 for the Assault Rifle node hierarchy
    expect(rootNodes[0]).toMatchObject({ id: '100000000000000000000001', leafCount: 3 });

    const arNode = model.getEntity('100000000000000000000003')!;
    const arChildren = model.getChildren({
      type: 'entity',
      id: arNode.id,
      entity: arNode,
      mode: 'nodes',
      leafCount: 3,
      hasChildren: true,
    });
    expect(arChildren.map((c) => (c.type === 'entity' ? c.id : ''))).toContain(customInNodeId);
    expect(model.getDescendants('100000000000000000000003').map((e) => e.id)).toContain(
      customInNodeId
    );
    expect(model.resolveContainerParentId(customInNodeId)).toBe('100000000000000000000003');

    // M4A1 item must NOT gain child nodes from customInItemId, and trader-parented custom stays out of Template Nodes
    const m4 = model.getEntity('300000000000000000000001')!;
    const m4Children = model.getChildren({
      type: 'entity',
      id: m4.id,
      entity: m4,
      mode: 'nodes',
      leafCount: 0,
      hasChildren: false,
    });
    expect(m4Children).toEqual([]);
    expect(model.resolveContainerParentId(customInTraderId)).toBeNull();
  });
});
