import * as vscode from 'vscode';
import { collectCombinedEntities, DEFAULT_SEARCH_LIMIT, searchEntities } from '../core/search.js';
import { ENTITY_KIND_LABELS, type CompactEntity } from '../core/types.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

export interface QuickSearchArgs {
  query?: string;
  selectId?: string;
  selectFirst?: boolean;
}

interface EntityQuickPickItem extends vscode.QuickPickItem {
  entity: CompactEntity;
}

async function insertOrCopyEntityId(entity: CompactEntity): Promise<void> {
  const id = entity.id;
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    await editor.edit((editBuilder) => {
      for (const sel of editor.selections) {
        if (sel.isEmpty) {
          editBuilder.insert(sel.active, id);
        } else {
          editBuilder.replace(sel, id);
        }
      }
    });
    return;
  }

  await vscode.env.clipboard.writeText(id);
  void vscode.window.showInformationMessage(
    `SPT ID Lens: Copied ${id} (${entity.name}) to clipboard.`
  );
}

function toQuickPickItem(entity: CompactEntity): EntityQuickPickItem {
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
      detailParts.push(`${k}: ${String(v)}`);
    }
  }

  return {
    label,
    description: `${kindLabel} · ${entity.id}`,
    detail: detailParts.length > 0 ? detailParts.join(' · ') : undefined,
    alwaysShow: true,
    entity,
  };
}

export async function runQuickSearch(
  client: IndexClient,
  workspaceContext: WorkspaceContext,
  arg?: QuickSearchArgs
): Promise<string | undefined> {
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

  if (arg && (arg.selectFirst || typeof arg.selectId === 'string')) {
    const query = arg.query ?? arg.selectId ?? '';
    const { hits } = searchEntities(allEntities, query, { limit: DEFAULT_SEARCH_LIMIT });
    const targetId = arg.selectId?.trim().toLowerCase();
    const chosen = targetId ? hits.find((e) => e.id === targetId) : hits[0];
    if (!chosen) {
      return undefined;
    }
    await insertOrCopyEntityId(chosen);
    return chosen.id;
  }

  const qp = vscode.window.createQuickPick<EntityQuickPickItem>();
  qp.title = 'SPT ID Lens: Search & Insert ID';
  qp.placeholder =
    'Type name, shortName, hex ID, or filter (@item, @quest, @trader, @location, @custom)...';
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;
  if (arg?.query) {
    qp.value = arg.query;
  }

  const updateItems = (query: string): void => {
    const { hits } = searchEntities(allEntities, query, { limit: DEFAULT_SEARCH_LIMIT });
    qp.items = hits.map(toQuickPickItem);
  };

  updateItems(arg?.query ?? '');

  const disposables: vscode.Disposable[] = [];
  disposables.push(
    qp.onDidChangeValue((value) => {
      updateItems(value);
    }),
    qp.onDidAccept(async () => {
      const selected = qp.selectedItems[0];
      qp.hide();
      if (!selected) {
        return;
      }
      await insertOrCopyEntityId(selected.entity);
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
