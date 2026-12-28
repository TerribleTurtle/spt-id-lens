import { basename } from 'node:path';
import * as vscode from 'vscode';
import { extractMongoIdAtColumn } from '../core/compactIndex.js';
import {
  BROWSER_PAGE_SIZE,
  HierarchyBrowserModel,
  type BrowserMode,
  type BrowserNode,
} from '../core/hierarchyBrowser.js';
import { normalizeMongoId } from '../core/json.js';
import { CMD_OPEN_RAW_JSON } from '../core/rawEntityExtractor.js';
import {
  BULK_PARENT_KINDS,
  collectCombinedEntities,
} from '../core/search.js';
import { ENTITY_KIND_LABELS, type CompactEntity } from '../core/types.js';
import {
  insertOrCopyBulkDescendants,
  insertOrCopyCommentedId,
  insertOrCopyText,
  isActiveEditorStrictJson,
} from './editorInsert.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

export const INTERNAL_CMD_BROWSER_SHOW_MORE = 'sptIdLens._browserShowMore';

export interface BrowserTreeNodeSnapshot {
  readonly type: BrowserNode['type'];
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

export interface BrowserTreeSnapshot {
  readonly mode: BrowserMode;
  readonly filter: string;
  readonly showStructural: boolean;
  readonly rootCount: number;
  readonly roots: readonly BrowserTreeNodeSnapshot[];
}

export interface PeekDescendantsArgs {
  id?: string;
  mode?: 'pick' | 'insertAll' | 'list';
}

export interface PeekDescendantsListResult {
  readonly parentId: string;
  readonly parentName: string;
  readonly count: number;
  readonly ids: readonly string[];
}

const MODE_LABELS: Readonly<Record<BrowserMode, string>> = {
  nodes: 'Template Nodes',
  handbook: 'Handbook Categories',
  kinds: 'Entity Kinds',
};

export class SptBrowserViewProvider
  implements vscode.TreeDataProvider<BrowserNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<BrowserNode | undefined>();
  public readonly onDidChangeTreeData: vscode.Event<BrowserNode | undefined> =
    this.emitter.event;

  private mode: BrowserMode = 'handbook';
  private filter = '';
  private model: HierarchyBrowserModel | null = null;
  private modelDirty = true;
  private cachedContainers: Array<{ entity: CompactEntity; leafCount: number }> | null = null;
  private treeView: vscode.TreeView<BrowserNode> | undefined;
  private visibilityListener: vscode.Disposable | undefined;
  private readonly pageLimits = new Map<string, number>();
  private readonly disposables: vscode.Disposable[] = [];

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {
    this.disposables.push(
      this.emitter,
      this.client.onDidChangeStatus(() => this.invalidate()),
      this.workspaceContext.onDidChange(() => this.invalidate())
    );
  }

  public attachTreeView(treeView: vscode.TreeView<BrowserNode>): void {
    this.visibilityListener?.dispose();
    this.treeView = treeView;
    this.visibilityListener = treeView.onDidChangeVisibility((e) => {
      if (e.visible) {
        this.syncTreeViewChrome();
      }
    });
    this.syncTreeViewChrome();
    void vscode.commands.executeCommand(
      'setContext',
      'sptIdLens.browserHasFilter',
      this.filter.length > 0
    );
  }

  private updateReadyMessage(rootCount: number): void {
    if (!this.treeView) {
      return;
    }
    if (rootCount === 0) {
      this.treeView.message = this.filter
        ? `No matches for "${this.filter}".`
        : `No entries in ${MODE_LABELS[this.mode]}.`;
    } else {
      this.treeView.message = undefined;
    }
  }

  private syncTreeViewChrome(): void {
    if (!this.treeView) {
      return;
    }

    const modeLabel = MODE_LABELS[this.mode];
    this.treeView.description = this.filter
      ? `${modeLabel} · Filter: ${this.filter}`
      : modeLabel;

    const status = this.client.getStatus();
    if (status.state === 'unconfigured') {
      this.treeView.message = undefined;
      return;
    }
    if (status.state === 'loading') {
      this.treeView.message = `Indexing ${basename(status.sourcePath)}...`;
      return;
    }
    if (status.state === 'error') {
      this.treeView.message = `Load error: ${status.message}`;
      return;
    }

    if (!this.treeView.visible) {
      this.treeView.message = undefined;
      return;
    }

    const model = this.getModel();
    if (!model) {
      this.treeView.message = undefined;
      return;
    }

    const roots = model.getRoots({
      mode: this.mode,
      filter: this.filter,
      showStructural: false,
      offset: 0,
      pageSize: 1,
    });
    this.updateReadyMessage(roots.length);
  }

  public invalidate(): void {
    this.modelDirty = true;
    this.cachedContainers = null;
    this.pageLimits.clear();
    this.syncTreeViewChrome();
    this.emitter.fire(undefined);
  }

  public getMode(): BrowserMode {
    return this.mode;
  }

  public getFilter(): string {
    return this.filter;
  }

  public setMode(next: BrowserMode): void {
    if (this.mode !== next) {
      this.mode = next;
      this.pageLimits.clear();
      this.syncTreeViewChrome();
      this.emitter.fire(undefined);
    }
  }

  public setFilter(next: string): void {
    const clean = next.trim();
    if (this.filter !== clean) {
      this.filter = clean;
      this.pageLimits.clear();
      this.syncTreeViewChrome();
      void vscode.commands.executeCommand(
        'setContext',
        'sptIdLens.browserHasFilter',
        this.filter.length > 0
      );
      this.emitter.fire(undefined);
    }
  }

  public expandMore(moreNode: BrowserNode): void {
    if (moreNode.type !== 'more') {
      return;
    }
    const nextLimit = moreNode.offset + BROWSER_PAGE_SIZE;
    this.pageLimits.set(moreNode.parentKey, nextLimit);
    this.emitter.fire(moreNode.parentNode);
  }

  public getModel(): HierarchyBrowserModel | null {
    const index = this.client.getIndex();
    if (!index) {
      this.model = null;
      this.cachedContainers = null;
      this.modelDirty = false;
      return null;
    }
    if (this.modelDirty || !this.model) {
      const combined = collectCombinedEntities(
        index,
        this.workspaceContext.getCustomEntities()
      );
      this.model = new HierarchyBrowserModel(combined);
      this.cachedContainers = null;
      this.modelDirty = false;
    }
    return this.model;
  }

  public getContainerEntries(): readonly { entity: CompactEntity; leafCount: number }[] {
    const model = this.getModel();
    if (!model) {
      return [];
    }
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
          walk(model.getChildren(node, { offset: 0, pageSize: Number.MAX_SAFE_INTEGER }));
        }
      }
    };

    walk(model.getRoots({ mode: 'handbook', offset: 0, pageSize: Number.MAX_SAFE_INTEGER }));
    walk(model.getRoots({ mode: 'nodes', offset: 0, pageSize: Number.MAX_SAFE_INTEGER }));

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

  public getTreeItem(element: BrowserNode): vscode.TreeItem {
    if (element.type === 'more') {
      const item = new vscode.TreeItem(
        `Show more (${element.remaining.toLocaleString('en-US')} remaining)...`,
        vscode.TreeItemCollapsibleState.None
      );
      item.id = `more:${element.parentKey}:${element.offset}`;
      item.iconPath = new vscode.ThemeIcon('ellipsis');
      item.command = {
        command: INTERNAL_CMD_BROWSER_SHOW_MORE,
        title: 'Show more',
        arguments: [element],
      };
      return item;
    }

    if (element.type === 'kindGroup') {
      const item = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = `kind:${element.kind}`;
      item.description = element.totalCount.toLocaleString('en-US');
      item.iconPath = new vscode.ThemeIcon('symbol-class');
      return item;
    }

    if (element.type === 'uncategorized') {
      const item = new vscode.TreeItem(
        element.label,
        vscode.TreeItemCollapsibleState.Collapsed
      );
      item.id = 'handbook:uncategorized';
      item.description = element.totalCount.toLocaleString('en-US');
      item.iconPath = new vscode.ThemeIcon('question');
      return item;
    }

    const { entity, hasChildren, leafCount, filtered } = element;
    const isContainer = BULK_PARENT_KINDS.has(entity.kind);
    const isCustom = entity.source === 'sptids' || entity.kind === 'custom';
    const collapsible = hasChildren
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(entity.name, collapsible);
    item.id = `${filtered ? 'filter' : element.mode}:${entity.id}`;
    item.description = isContainer
      ? `${leafCount.toLocaleString('en-US')} items`
      : entity.shortName || ENTITY_KIND_LABELS[entity.kind] || entity.kind;
    const tooltipLines = [
      entity.name,
      `${ENTITY_KIND_LABELS[entity.kind] ?? entity.kind} · ${entity.id}`,
    ];
    if (entity.parentName) {
      tooltipLines.push(`Parent: ${entity.parentName}`);
    }
    if (!isContainer && !hasChildren) {
      tooltipLines.push(
        isCustom ? 'Click to open declaration' : 'Click to inspect raw SPT JSON'
      );
      item.command = {
        command: CMD_OPEN_RAW_JSON,
        title: isCustom ? 'Open Custom Declaration' : 'Open Raw SPT JSON',
        arguments: [element],
      };
    } else if (isContainer) {
      tooltipLines.push(
        hasChildren
          ? 'Expand or right-click to Peek Descendants'
          : 'Right-click to Peek Descendants or use inline actions'
      );
    }
    item.tooltip = tooltipLines.join('\n');
    item.contextValue = isContainer ? 'sptBrowserContainer' : 'sptBrowserItem';
    item.iconPath = new vscode.ThemeIcon(isContainer ? 'folder' : isCustom ? 'tag' : 'symbol-key');
    return item;
  }

  public getChildren(element?: BrowserNode): BrowserNode[] {
    const model = this.getModel();
    if (!model) {
      return [];
    }

    if (!element) {
      const parentKey = this.filter
        ? `filter:${this.filter.toLowerCase()}`
        : `roots:${this.mode}`;
      const limit = this.pageLimits.get(parentKey) ?? BROWSER_PAGE_SIZE;
      const roots = model.getRoots({
        mode: this.mode,
        filter: this.filter,
        showStructural: false,
        offset: 0,
        pageSize: limit,
      });
      this.updateReadyMessage(roots.length);
      return roots;
    }

    const parentKey =
      element.type === 'uncategorized'
        ? 'uncategorized'
        : element.type === 'kindGroup'
          ? `kind:${element.kind}`
          : element.type === 'entity'
            ? `entity:${element.mode}:${element.id}`
            : '';
    const limit = this.pageLimits.get(parentKey) ?? BROWSER_PAGE_SIZE;
    return model.getChildren(element, { offset: 0, pageSize: limit });
  }

  public getSnapshot(options?: {
    mode?: BrowserMode;
    filter?: string;
    showStructural?: boolean;
    limit?: number;
  }): BrowserTreeSnapshot {
    const mode = options?.mode ?? this.mode;
    const filter = options?.filter ?? this.filter;
    const showStructural = options?.showStructural ?? false;
    const limit = Math.max(1, Math.min(options?.limit ?? 50, BROWSER_PAGE_SIZE));
    const model = this.getModel();
    const roots = model
      ? model.getRoots({ mode, filter, showStructural, offset: 0, pageSize: limit })
      : [];

    const mapped: BrowserTreeNodeSnapshot[] = roots.slice(0, limit).map((node) => {
      if (node.type === 'entity') {
        return {
          type: 'entity',
          id: node.id,
          label: node.entity.name,
          description: BULK_PARENT_KINDS.has(node.entity.kind)
            ? `${node.leafCount} items`
            : node.entity.shortName,
        };
      }
      if (node.type === 'kindGroup') {
        return {
          type: 'kindGroup',
          id: `kind:${node.kind}`,
          label: node.label,
          description: String(node.totalCount),
        };
      }
      if (node.type === 'uncategorized') {
        return {
          type: 'uncategorized',
          id: 'uncategorized',
          label: node.label,
          description: String(node.totalCount),
        };
      }
      return {
        type: 'more',
        id: `more:${node.parentKey}`,
        label: `Show more (${node.remaining} remaining)...`,
      };
    });

    return {
      mode,
      filter,
      showStructural,
      rootCount: roots.length,
      roots: mapped,
    };
  }

  public dispose(): void {
    this.visibilityListener?.dispose();
    this.visibilityListener = undefined;
    this.treeView = undefined;
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

export async function runBrowserSwitchMode(
  browserView: SptBrowserViewProvider,
  arg?: BrowserMode
): Promise<BrowserMode | undefined> {
  if (arg === 'nodes' || arg === 'handbook' || arg === 'kinds') {
    browserView.setMode(arg);
    return arg;
  }
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: MODE_LABELS.handbook,
        description: 'Weapons, Ammo, Meds, Gear + Uncategorized',
        mode: 'handbook' as const,
      },
      { label: MODE_LABELS.nodes, description: 'items.json _parent hierarchy', mode: 'nodes' as const },
      {
        label: MODE_LABELS.kinds,
        description: 'Grouped by Entity Kind (Items, Quests, Traders...)',
        mode: 'kinds' as const,
      },
    ],
    {
      title: 'SPT ID Lens: Switch Browser Mode',
      placeHolder: `Current mode: ${MODE_LABELS[browserView.getMode()]}`,
    }
  );
  if (!picked) {
    return undefined;
  }
  browserView.setMode(picked.mode);
  return picked.mode;
}

export async function runBrowserFilter(
  browserView: SptBrowserViewProvider,
  arg?: string
): Promise<string | undefined> {
  const value =
    typeof arg === 'string'
      ? arg
      : await vscode.window.showInputBox({
          title: 'SPT ID Lens: Filter Category Browser',
          prompt:
            'Filter by name, ID, or prefix (@item, @quest, @trader, @custom, @parent:<node>; empty to clear)',
          value: browserView.getFilter(),
        });
  if (value === undefined) {
    return undefined;
  }
  browserView.setFilter(value);
  return browserView.getFilter();
}

export async function runBrowserInsertId(node?: BrowserNode): Promise<void> {
  if (!node || node.type !== 'entity') {
    return;
  }
  await insertOrCopyText(
    node.entity.id,
    `SPT ID Lens: Copied ${node.entity.id} to clipboard.`
  );
}

export async function runBrowserCopyId(node?: BrowserNode): Promise<void> {
  if (!node || node.type !== 'entity') {
    return;
  }
  await vscode.env.clipboard.writeText(node.entity.id);
  vscode.window.setStatusBarMessage(`SPT ID Lens: Copied ${node.entity.id}`, 2500);
}

const BULK_INSERT_CONFIRM_THRESHOLD = 50;

export async function runBrowserBulkInsert(
  browserView: SptBrowserViewProvider,
  node?: BrowserNode
): Promise<number> {
  if (!node || node.type !== 'entity') {
    return 0;
  }
  const model = browserView.getModel();
  if (!model) {
    return 0;
  }
  const descendants = model.getDescendants(node.entity.id);
  if (descendants.length === 0) {
    void vscode.window.showInformationMessage(
      `SPT ID Lens: "${node.entity.name}" has no leaf descendants.`
    );
    return 0;
  }
  if (descendants.length > BULK_INSERT_CONFIRM_THRESHOLD) {
    const choice = await vscode.window.showWarningMessage(
      `SPT ID Lens: Insert all ${descendants.length.toLocaleString('en-US')} IDs under "${node.entity.name}"?`,
      'Insert All',
      'Peek & Filter First'
    );
    if (choice === 'Peek & Filter First') {
      await runPeekDescendants(browserView, node);
      return 0;
    }
    if (choice !== 'Insert All') {
      return 0;
    }
  }
  await insertOrCopyBulkDescendants(
    descendants,
    `SPT ID Lens: Copied ${descendants.length} descendant ID(s) to clipboard.`
  );
  return descendants.length;
}

function extractExplicitParentId(arg?: unknown): string | null {
  if (arg instanceof vscode.Uri) {
    return null;
  }
  if (typeof arg === 'string') {
    return normalizeMongoId(arg);
  }
  if (arg && typeof arg === 'object' && 'id' in arg && typeof arg.id === 'string') {
    return normalizeMongoId(arg.id);
  }
  return null;
}

function extractCursorId(): string | null {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return null;
  }
  const pos = editor.selection.active;
  const tok = extractMongoIdAtColumn(editor.document.lineAt(pos.line).text, pos.character);
  return tok?.id ?? null;
}

function resolveContainerParentId(
  model: HierarchyBrowserModel,
  candidateId: string
): string | null {
  const entity = model.getEntity(candidateId);
  if (!entity) {
    return null;
  }
  if (BULK_PARENT_KINDS.has(entity.kind)) {
    return entity.id;
  }
  if (entity.parentId) {
    const parent = model.getEntity(entity.parentId);
    if (parent && BULK_PARENT_KINDS.has(parent.kind)) {
      return parent.id;
    }
  }
  if (entity.handbookCategoryId) {
    const hbParent = model.getEntity(entity.handbookCategoryId);
    if (hbParent && BULK_PARENT_KINDS.has(hbParent.kind)) {
      return hbParent.id;
    }
  }
  return null;
}

export async function runPeekDescendants(
  browserView: SptBrowserViewProvider,
  arg?: string | PeekDescendantsArgs | BrowserNode | vscode.Uri
): Promise<PeekDescendantsListResult | undefined> {
  const model = browserView.getModel();
  if (!model) {
    void vscode.window.showInformationMessage('SPT ID Lens: Load an SPT data source first.');
    return undefined;
  }

  const mode =
    arg &&
    !(arg instanceof vscode.Uri) &&
    typeof arg === 'object' &&
    !('type' in arg) &&
    'mode' in arg &&
    (arg.mode === 'pick' || arg.mode === 'insertAll' || arg.mode === 'list')
      ? arg.mode
      : 'pick';

  const explicitId = extractExplicitParentId(arg);
  let parentId: string | null = null;
  if (explicitId) {
    parentId = resolveContainerParentId(model, explicitId) ?? explicitId;
  } else {
    const cursorId = extractCursorId();
    if (cursorId) {
      parentId = resolveContainerParentId(model, cursorId);
    }
  }

  if (!parentId) {
    if (mode !== 'pick') {
      return undefined;
    }
    const containers = browserView.getContainerEntries();
    if (containers.length === 0) {
      void vscode.window.showInformationMessage(
        'SPT ID Lens: No Template Nodes or Handbook Categories with items are available.'
      );
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      containers.map(({ entity, leafCount }) => ({
        label: entity.name,
        description: `${ENTITY_KIND_LABELS[entity.kind] ?? entity.kind} · ${leafCount.toLocaleString('en-US')} items · ${entity.id}`,
        detail: entity.parentName ? `Parent: ${entity.parentName}` : undefined,
        entity,
      })),
      {
        title: 'SPT ID Lens: Peek Descendants',
        placeHolder: 'Pick a Handbook Category or Template Node to inspect its descendants',
        matchOnDescription: true,
      }
    );
    if (!picked) {
      return undefined;
    }
    parentId = picked.entity.id;
  }

  const parentEntity = model.getEntity(parentId);
  const parentName = parentEntity?.name ?? parentId;
  const descendants = model.getDescendants(parentId);

  if (mode === 'list') {
    return {
      parentId,
      parentName,
      count: descendants.length,
      ids: descendants.map((d) => d.id),
    };
  }

  if (descendants.length === 0) {
    void vscode.window.showInformationMessage(
      `SPT ID Lens: "${parentName}" has 0 leaf descendants.`
    );
    return { parentId, parentName, count: 0, ids: [] };
  }

  if (mode === 'insertAll') {
    await insertOrCopyBulkDescendants(
      descendants,
      `SPT ID Lens: Copied ${descendants.length} descendant ID(s) to clipboard.`
    );
    return { parentId, parentName, count: descendants.length, ids: descendants.map((d) => d.id) };
  }

  const strictJson = isActiveEditorStrictJson();
  const btnRaw: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('json'),
    tooltip: 'Inspect Raw SPT JSON',
  };
  const btnCommented: vscode.QuickInputButton = strictJson
    ? {
        iconPath: new vscode.ThemeIcon('quote'),
        tooltip: 'Insert "<id>" (JSON)',
      }
    : {
        iconPath: new vscode.ThemeIcon('comment'),
        tooltip: 'Insert "<id>", // Name',
      };

  interface DescItem extends vscode.QuickPickItem {
    entity?: CompactEntity;
    isInsertAll?: boolean;
  }

  const qp = vscode.window.createQuickPick<DescItem>();
  qp.title = `Descendants of ${parentName} (${descendants.length})`;
  qp.placeholder = 'Filter descendants — Enter inserts ID, or pick Insert All';
  qp.matchOnDescription = true;
  qp.items = [
    {
      label: `$(list-flat) Insert all ${descendants.length} descendants`,
      description: parentId,
      alwaysShow: true,
      isInsertAll: true,
    },
    ...descendants.map((entity) => ({
      label: entity.name,
      description: `${entity.shortName ? `${entity.shortName} · ` : ''}${entity.id}`,
      entity,
      buttons:
        entity.source !== 'sptids' && entity.kind !== 'custom'
          ? [btnRaw, btnCommented]
          : [btnCommented],
    })),
  ];

  return new Promise<PeekDescendantsListResult | undefined>((resolve) => {
    qp.onDidTriggerItemButton((e) => {
      const entity = e.item.entity;
      if (!entity) {
        return;
      }
      qp.hide();
      if (e.button === btnRaw) {
        void vscode.commands.executeCommand(CMD_OPEN_RAW_JSON, {
          id: entity.id,
          kind: entity.kind,
        });
      } else {
        void insertOrCopyCommentedId(entity);
      }
    });

    qp.onDidAccept(() => {
      const selected = qp.selectedItems[0];
      qp.hide();
      if (!selected) {
        return;
      }
      if (selected.isInsertAll) {
        void insertOrCopyBulkDescendants(
          descendants,
          `SPT ID Lens: Copied ${descendants.length} descendant ID(s) to clipboard.`
        );
      } else if (selected.entity) {
        void insertOrCopyText(
          selected.entity.id,
          `SPT ID Lens: Copied ${selected.entity.id} to clipboard.`
        );
      }
    });

    qp.onDidHide(() => {
      qp.dispose();
      resolve({
        parentId,
        parentName,
        count: descendants.length,
        ids: descendants.map((d) => d.id),
      });
    });

    qp.show();
  });
}
