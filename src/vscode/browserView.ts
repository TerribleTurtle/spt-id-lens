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
  formatBulkDescendantsSnippet,
  formatCommentedIdSnippet,
} from '../core/search.js';
import { ENTITY_KIND_LABELS, type CompactEntity } from '../core/types.js';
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

function isStrictJsonDocument(doc: vscode.TextDocument): boolean {
  if (doc.languageId === 'jsonc') {
    return false;
  }
  const lowerPath = doc.uri.fsPath.toLowerCase();
  return doc.languageId === 'json' || lowerPath.endsWith('.json');
}

async function insertOrCopyText(text: string, label: string): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (editor && (editor.document.uri.scheme === 'file' || editor.document.uri.scheme === 'untitled')) {
    const applied = await editor.edit((builder) => {
      for (const sel of editor.selections) {
        if (sel.isEmpty) {
          builder.insert(sel.active, text);
        } else {
          builder.replace(sel, text);
        }
      }
    });
    if (applied) {
      return;
    }
  }
  await vscode.env.clipboard.writeText(text);
  void vscode.window.showInformationMessage(`SPT ID Lens: Copied ${label} to clipboard.`);
}

export class SptBrowserViewProvider
  implements vscode.TreeDataProvider<BrowserNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<BrowserNode | undefined>();
  public readonly onDidChangeTreeData: vscode.Event<BrowserNode | undefined> =
    this.emitter.event;

  private mode: BrowserMode = 'nodes';
  private filter = '';
  private showStructural = false;
  private model: HierarchyBrowserModel | null = null;
  private modelDirty = true;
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

  public invalidate(): void {
    this.modelDirty = true;
    this.pageLimits.clear();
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
      this.emitter.fire(undefined);
    }
  }

  public setFilter(next: string): void {
    const clean = next.trim();
    if (this.filter !== clean) {
      this.filter = clean;
      this.pageLimits.clear();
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
      this.modelDirty = false;
      return null;
    }
    if (this.modelDirty || !this.model) {
      const combined = collectCombinedEntities(
        index,
        this.workspaceContext.getCustomEntities()
      );
      this.model = new HierarchyBrowserModel(combined);
      this.modelDirty = false;
    }
    return this.model;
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
    const collapsible = hasChildren
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(entity.name, collapsible);
    item.id = `${filtered ? 'filter' : element.mode}:${entity.id}`;
    item.description = isContainer
      ? `${leafCount.toLocaleString('en-US')} items`
      : entity.shortName || ENTITY_KIND_LABELS[entity.kind] || entity.kind;
    item.tooltip = `${entity.name}\n${ENTITY_KIND_LABELS[entity.kind] ?? entity.kind} · ${entity.id}`;
    item.contextValue = isContainer ? 'sptBrowserContainer' : 'sptBrowserItem';
    item.iconPath = new vscode.ThemeIcon(isContainer ? 'folder' : 'symbol-key');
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
      return model.getRoots({
        mode: this.mode,
        filter: this.filter,
        showStructural: this.showStructural,
        offset: 0,
        pageSize: limit,
      });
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
    const showStructural = options?.showStructural ?? this.showStructural;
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
      { label: MODE_LABELS.nodes, description: 'items.json _parent tree', mode: 'nodes' as const },
      {
        label: MODE_LABELS.handbook,
        description: 'handbook.json category tree + Uncategorized',
        mode: 'handbook' as const,
      },
      {
        label: MODE_LABELS.kinds,
        description: 'Grouped by EntityKind (Items, Quests, Traders...)',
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
          prompt: 'Filter by entity name, short name, or 24-hex ID (leave empty to clear)',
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
  await insertOrCopyText(node.entity.id, node.entity.id);
}

export async function runBrowserCopyId(node?: BrowserNode): Promise<void> {
  if (!node || node.type !== 'entity') {
    return;
  }
  await vscode.env.clipboard.writeText(node.entity.id);
  void vscode.window.showInformationMessage(`SPT ID Lens: Copied ${node.entity.id} to clipboard.`);
}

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
  const editor = vscode.window.activeTextEditor;
  const strictJson = editor ? isStrictJsonDocument(editor.document) : false;
  const snippet = strictJson
    ? descendants.map((d) => `"${d.id}"`).join(',\n')
    : formatBulkDescendantsSnippet(descendants);
  await insertOrCopyText(snippet, `${descendants.length} descendant ID(s)`);
  return descendants.length;
}

function extractParentIdFromArg(arg?: unknown): string | null {
  if (typeof arg === 'string') {
    return normalizeMongoId(arg);
  }
  if (arg && typeof arg === 'object') {
    if ('id' in arg && typeof arg.id === 'string') {
      return normalizeMongoId(arg.id);
    }
  }
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const pos = editor.selection.active;
    const tok = extractMongoIdAtColumn(editor.document.lineAt(pos.line).text, pos.character);
    if (tok) {
      return tok.id;
    }
  }
  return null;
}

export async function runPeekDescendants(
  browserView: SptBrowserViewProvider,
  arg?: string | PeekDescendantsArgs | BrowserNode
): Promise<PeekDescendantsListResult | undefined> {
  const model = browserView.getModel();
  if (!model) {
    void vscode.window.showInformationMessage('SPT ID Lens: Load an SPT data source first.');
    return undefined;
  }

  const parentId = extractParentIdFromArg(arg);
  if (!parentId) {
    void vscode.window.showInformationMessage(
      'SPT ID Lens: Place the cursor on a Node or Handbook Category ID to peek descendants.'
    );
    return undefined;
  }

  const parentEntity = model.getEntity(parentId);
  const parentName = parentEntity?.name ?? parentId;
  const descendants = model.getDescendants(parentId);

  const mode =
    arg &&
    typeof arg === 'object' &&
    !('type' in arg) &&
    'mode' in arg &&
    (arg.mode === 'pick' || arg.mode === 'insertAll' || arg.mode === 'list')
      ? arg.mode
      : 'pick';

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
    const editor = vscode.window.activeTextEditor;
    const strictJson = editor ? isStrictJsonDocument(editor.document) : false;
    const snippet = strictJson
      ? descendants.map((d) => `"${d.id}"`).join(',\n')
      : formatBulkDescendantsSnippet(descendants);
    await insertOrCopyText(snippet, `${descendants.length} descendant ID(s)`);
    return { parentId, parentName, count: descendants.length, ids: descendants.map((d) => d.id) };
  }

  const btnRaw: vscode.QuickInputButton = {
    iconPath: new vscode.ThemeIcon('json'),
    tooltip: 'Inspect Raw SPT JSON',
  };
  const btnCommented: vscode.QuickInputButton = {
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
        const editor = vscode.window.activeTextEditor;
        const strictJson = editor ? isStrictJsonDocument(editor.document) : false;
        const text = strictJson ? `"${entity.id}"` : formatCommentedIdSnippet(entity);
        void insertOrCopyText(text, entity.id);
      }
    });

    qp.onDidAccept(() => {
      const selected = qp.selectedItems[0];
      qp.hide();
      if (!selected) {
        return;
      }
      if (selected.isInsertAll) {
        const editor = vscode.window.activeTextEditor;
        const strictJson = editor ? isStrictJsonDocument(editor.document) : false;
        const snippet = strictJson
          ? descendants.map((d) => `"${d.id}"`).join(',\n')
          : formatBulkDescendantsSnippet(descendants);
        void insertOrCopyText(snippet, `${descendants.length} descendant ID(s)`);
      } else if (selected.entity) {
        void insertOrCopyText(selected.entity.id, selected.entity.id);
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
