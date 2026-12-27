import * as vscode from 'vscode';
import { collectCombinedEntities, DEFAULT_SEARCH_LIMIT, searchEntities } from '../core/search.js';
import { ENTITY_KIND_LABELS, type CompactEntity } from '../core/types.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

interface EntityQuickPickItem extends vscode.QuickPickItem {
  entity: CompactEntity;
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
  workspaceContext: WorkspaceContext
): Promise<void> {
  const index = client.getIndex();
  const customEntities = workspaceContext.getCustomEntities();
  const allEntities = collectCombinedEntities(index, customEntities);

  if (allEntities.length === 0) {
    const choice = await vscode.window.showInformationMessage(
      'SPT ID Lens has no indexed entities yet. Select an SPT data source first.',
      'Select Data Source'
    );
    if (choice === 'Select Data Source') {
      await vscode.commands.executeCommand('sptIdLens.selectDataSource');
    }
    return;
  }

  const qp = vscode.window.createQuickPick<EntityQuickPickItem>();
  qp.title = 'SPT ID Lens: Search & Insert ID';
  qp.placeholder =
    'Type name, shortName, hex ID, or filter (@item, @quest, @trader, @location, @custom)...';
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;

  const updateItems = (query: string): void => {
    const { hits } = searchEntities(allEntities, query, { limit: DEFAULT_SEARCH_LIMIT });
    qp.items = hits.map(toQuickPickItem);
  };

  updateItems('');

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
      const id = selected.entity.id;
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
      } else {
        await vscode.env.clipboard.writeText(id);
        void vscode.window.showInformationMessage(
          `SPT ID Lens: Copied ${id} (${selected.entity.name}) to clipboard.`
        );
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
}
