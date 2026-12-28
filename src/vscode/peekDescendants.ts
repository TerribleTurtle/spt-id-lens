import * as vscode from 'vscode';
import type { BrowserNode } from '../core/hierarchyBrowser.js';
import { normalizeMongoId } from '../core/json.js';
import { ENTITY_KIND_LABELS, type CompactEntity } from '../core/types.js';
import type { SptBrowserViewProvider } from './browserView.js';
import { CMD_OPEN_RAW_JSON } from './commands.js';
import {
  insertOrCopyBulkDescendants,
  insertOrCopyCommentedId,
  insertOrCopyText,
  isActiveEditorStrictJson,
} from './editorInsert.js';
import { getCursorMongoId } from './vscodeUtils.js';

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
    parentId = model.resolveContainerParentId(explicitId) ?? explicitId;
  } else {
    const cursorId = getCursorMongoId();
    if (cursorId) {
      parentId = model.resolveContainerParentId(cursorId);
    }
  }

  if (!parentId) {
    if (mode !== 'pick') {
      return undefined;
    }
    const containers = model.getContainerEntries();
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
