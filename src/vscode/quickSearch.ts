import * as vscode from 'vscode';
import { CMD_OPEN_RAW_JSON } from '../core/rawEntityExtractor.js';
import {
  BULK_PARENT_KINDS,
  buildParentChildrenMap,
  collectCombinedEntities,
  DEFAULT_SEARCH_LIMIT,
  findTransitiveDescendants,
  searchEntities,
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

export interface QuickSearchArgs {
  query?: string;
  selectId?: string;
  selectFirst?: boolean;
  mode?: 'bare' | 'commented' | 'descendants';
}

interface EntityQuickPickItem extends vscode.QuickPickItem {
  entity?: CompactEntity;
  descendantsButton?: vscode.QuickInputButton;
  isHint?: boolean;
}

const BTN_INSERT_COMMENTED: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('comment'),
  tooltip: 'Insert "<id>", // Name',
};

const BTN_INSERT_QUOTED_JSON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('quote'),
  tooltip: 'Insert "<id>" (JSON)',
};

const BTN_OPEN_RAW_JSON: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('json'),
  tooltip: 'Inspect Raw SPT JSON / Open Declaration',
};

async function insertOrCopyEntityId(entity: CompactEntity): Promise<string> {
  return insertOrCopyText(
    entity.id,
    `SPT ID Lens: Copied ${entity.id} (${entity.name}) to clipboard.`
  );
}

async function insertOrCopyDescendants(
  entity: CompactEntity,
  allEntities: readonly CompactEntity[],
  parentChildrenMap: ReadonlyMap<string, readonly CompactEntity[]>
): Promise<string | undefined> {
  const descendants = findTransitiveDescendants(allEntities, entity.id, parentChildrenMap);
  if (descendants.length === 0) {
    void vscode.window.showInformationMessage(
      `SPT ID Lens: "${entity.name}" has no descendant IDs to insert.`
    );
    return undefined;
  }

  return insertOrCopyBulkDescendants(
    descendants,
    `SPT ID Lens: Copied ${descendants.length} descendant ID(s) of ${entity.name} to clipboard.`
  );
}

function toQuickPickItem(
  entity: CompactEntity,
  allEntities: readonly CompactEntity[],
  parentChildrenMap: ReadonlyMap<string, readonly CompactEntity[]>,
  descendantCountCache: Map<string, number>,
  insertCommentButton: vscode.QuickInputButton,
  strictJson: boolean
): EntityQuickPickItem {
  const kindLabel = ENTITY_KIND_LABELS[entity.kind] ?? entity.kind;
  const label =
    entity.shortName && entity.shortName !== entity.name
      ? `${entity.name} (${entity.shortName})`
      : entity.name;

  const detailParts: string[] = [];
  if (entity.parentName) {
    detailParts.push(`Parent: ${entity.parentName}`);
  }
  if (entity.meta) {
    for (const [k, v] of Object.entries(entity.meta)) {
      detailParts.push(`${k === 'MapKey' ? 'Map Key' : k}: ${String(v)}`);
    }
  }

  const buttons: vscode.QuickInputButton[] = [BTN_OPEN_RAW_JSON, insertCommentButton];
  let descendantsButton: vscode.QuickInputButton | undefined;

  if (BULK_PARENT_KINDS.has(entity.kind)) {
    let count = descendantCountCache.get(entity.id);
    if (count === undefined) {
      count = findTransitiveDescendants(allEntities, entity.id, parentChildrenMap).length;
      descendantCountCache.set(entity.id, count);
    }
    if (count > 0) {
      descendantsButton = {
        iconPath: new vscode.ThemeIcon('list-tree'),
        tooltip: strictJson
          ? `Insert all ${count} descendant ID(s) as "<id>" (JSON)`
          : `Insert all ${count} descendant ID(s) as "<id>", // Name`,
      };
      buttons.push(descendantsButton);
    }
  }

  return {
    label,
    description: `${kindLabel} · ${entity.id}`,
    detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
    alwaysShow: true,
    buttons,
    entity,
    descendantsButton,
  };
}

export async function runQuickSearch(
  client: IndexClient,
  workspaceContext: WorkspaceContext,
  rawArg?: QuickSearchArgs | vscode.Uri
): Promise<string | undefined> {
  const arg = rawArg instanceof vscode.Uri ? undefined : rawArg;
  const index = client.getIndex();
  const customEntities = workspaceContext.getCustomEntities();
  const allEntities = collectCombinedEntities(index, customEntities);

  if (allEntities.length === 0) {
    if (arg && (arg.selectFirst || typeof arg.selectId === 'string')) {
      return undefined;
    }
    const choice = await vscode.window.showInformationMessage(
      'SPT ID Lens has no indexed entities yet. Select an SPT data source first.',
      'Select Data Source'
    );
    if (choice === 'Select Data Source') {
      await vscode.commands.executeCommand('sptIdLens.selectDataSource');
    }
    return undefined;
  }

  const parentChildrenMap = buildParentChildrenMap(allEntities);

  if (arg && (arg.selectFirst || typeof arg.selectId === 'string')) {
    const query = arg.query ?? arg.selectId ?? '';
    const { hits } = searchEntities(allEntities, query, {
      limit: DEFAULT_SEARCH_LIMIT,
      parentChildrenMap,
    });
    const targetId = arg.selectId?.trim().toLowerCase();
    const chosen = targetId ? hits.find((e) => e.id === targetId) : hits[0];
    if (!chosen) {
      return undefined;
    }
    if (arg.mode === 'commented') {
      return insertOrCopyCommentedId(chosen);
    }
    if (arg.mode === 'descendants') {
      return insertOrCopyDescendants(chosen, allEntities, parentChildrenMap);
    }
    return insertOrCopyEntityId(chosen);
  }

  const descendantCountCache = new Map<string, number>();
  const strictJson = isActiveEditorStrictJson();
  const insertCommentButton = strictJson
    ? BTN_INSERT_QUOTED_JSON
    : BTN_INSERT_COMMENTED;
  const qp = vscode.window.createQuickPick<EntityQuickPickItem>();
  qp.title = 'SPT ID Lens: Search & Insert ID';
  qp.placeholder =
    'Type name, shortName, hex ID, or filter (@item, @quest, @trader, @parent:"Assault rifle", @custom)...';
  qp.canSelectMany = false;
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;
  if (arg?.query) {
    qp.value = arg.query;
  }

  const updateItems = (query: string): void => {
    const { hits, totalMatches, hasMore } = searchEntities(allEntities, query, {
      limit: DEFAULT_SEARCH_LIMIT,
      parentChildrenMap,
    });
    qp.title =
      totalMatches === 0
        ? 'SPT ID Lens: Search & Insert ID (0 matches)'
        : hasMore
          ? `SPT ID Lens: Search & Insert ID (showing ${hits.length} of ${totalMatches.toLocaleString('en-US')})`
          : `SPT ID Lens: Search & Insert ID (${totalMatches.toLocaleString('en-US')} match${totalMatches === 1 ? '' : 'es'})`;

    if (hits.length === 0) {
      qp.items = [
        {
          label: '$(info) No matching SPT entities',
          description: 'Try @item, @quest, @trader, @parent:"Assault rifle", or @custom',
          alwaysShow: true,
          isHint: true,
        },
      ];
      return;
    }

    qp.items = hits.map((entity) =>
      toQuickPickItem(
        entity,
        allEntities,
        parentChildrenMap,
        descendantCountCache,
        insertCommentButton,
        strictJson
      )
    );
  };

  updateItems(arg?.query ?? '');

  const disposables: vscode.Disposable[] = [];
  disposables.push(
    qp.onDidChangeValue((value) => {
      updateItems(value);
    }),
    qp.onDidAccept(async () => {
      const selected = qp.selectedItems[0];
      if (!selected || selected.isHint || !selected.entity) {
        return;
      }
      qp.hide();
      await insertOrCopyEntityId(selected.entity);
    }),
    qp.onDidTriggerItemButton(async (event) => {
      const item = event.item;
      if (item.isHint || !item.entity) {
        return;
      }
      qp.hide();
      if (event.button === BTN_OPEN_RAW_JSON) {
        await vscode.commands.executeCommand(CMD_OPEN_RAW_JSON, {
          id: item.entity.id,
          kind: item.entity.kind,
        });
        return;
      }
      if (event.button === insertCommentButton) {
        await insertOrCopyCommentedId(item.entity);
        return;
      }
      if (item.descendantsButton && event.button === item.descendantsButton) {
        await insertOrCopyDescendants(item.entity, allEntities, parentChildrenMap);
      }
    }),
    qp.onDidHide(() => {
      for (const d of disposables) {
        d.dispose();
      }
      qp.dispose();
    })
  );

  qp.show();
  return undefined;
}
