import { extname } from 'node:path';
import * as vscode from 'vscode';
import {
  BULK_PARENT_KINDS,
  buildParentChildrenMap,
  collectCombinedEntities,
  DEFAULT_SEARCH_LIMIT,
  findTransitiveDescendants,
  formatBulkDescendantsSnippet,
  formatCommentedIdSnippet,
  searchEntities,
} from '../core/search.js';
import { ENTITY_KIND_LABELS, type CompactEntity } from '../core/types.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

export interface QuickSearchArgs {
  query?: string;
  selectId?: string;
  selectFirst?: boolean;
  mode?: 'bare' | 'commented' | 'descendants';
}

interface EntityQuickPickItem extends vscode.QuickPickItem {
  entity: CompactEntity;
  descendantsButton?: vscode.QuickInputButton;
}

const BTN_INSERT_COMMENTED: vscode.QuickInputButton = {
  iconPath: new vscode.ThemeIcon('comment'),
  tooltip: 'Insert "<id>", // Name',
};

function getSelectionLeadingIndent(editor: vscode.TextEditor, sel: vscode.Selection): string {
  const lineText = editor.document.lineAt(sel.start.line).text;
  const before = lineText.slice(0, sel.start.character);
  const m = /^([ \t]*)/.exec(before);
  return m?.[1] ?? '';
}

function isStrictJsonDocument(doc: vscode.TextDocument): boolean {
  const ext = doc.uri.scheme === 'file' ? extname(doc.uri.fsPath).toLowerCase() : '';
  return ext === '.json' || doc.languageId.toLowerCase() === 'json';
}

async function insertOrCopyText(
  text: string,
  clipboardNotice: string,
  perSelectionFormatter?: (editor: vscode.TextEditor, sel: vscode.Selection) => string
): Promise<string> {
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    let insertedSample = text;
    const applied = await editor.edit((editBuilder) => {
      for (let i = 0; i < editor.selections.length; i++) {
        const sel = editor.selections[i]!;
        const value = perSelectionFormatter ? perSelectionFormatter(editor, sel) : text;
        if (i === 0) {
          insertedSample = value;
        }
        if (sel.isEmpty) {
          editBuilder.insert(sel.active, value);
        } else {
          editBuilder.replace(sel, value);
        }
      }
    });
    if (applied) {
      return insertedSample;
    }
  }

  await vscode.env.clipboard.writeText(text);
  void vscode.window.showInformationMessage(clipboardNotice);
  return text;
}

async function insertOrCopyEntityId(entity: CompactEntity): Promise<string> {
  return insertOrCopyText(
    entity.id,
    `SPT ID Lens: Copied ${entity.id} (${entity.name}) to clipboard.`
  );
}

async function insertOrCopyCommentedSnippet(entity: CompactEntity): Promise<string> {
  const editor = vscode.window.activeTextEditor;
  const strictJson = editor ? isStrictJsonDocument(editor.document) : false;
  const snippet = strictJson ? `"${entity.id}",` : formatCommentedIdSnippet(entity);
  return insertOrCopyText(
    snippet,
    `SPT ID Lens: Copied ${snippet} to clipboard.`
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

  const fallbackText = formatBulkDescendantsSnippet(descendants);
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    await vscode.env.clipboard.writeText(fallbackText);
    void vscode.window.showInformationMessage(
      `SPT ID Lens: Copied ${descendants.length} descendant ID(s) of ${entity.name} to clipboard.`
    );
    return fallbackText;
  }

  const strictJson = isStrictJsonDocument(editor.document);
  const eol = editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const formatStrictJsonDescendants = (indent: string): string =>
    descendants
      .map((item, idx) => (idx === 0 ? `"${item.id}",` : `${indent}"${item.id}",`))
      .join(eol);

  return insertOrCopyText(
    strictJson ? formatStrictJsonDescendants('') : fallbackText,
    `SPT ID Lens: Copied ${descendants.length} descendant ID(s) of ${entity.name} to clipboard.`,
    (ed, sel) =>
      strictJson
        ? formatStrictJsonDescendants(getSelectionLeadingIndent(ed, sel))
        : formatBulkDescendantsSnippet(descendants, eol, getSelectionLeadingIndent(ed, sel))
  );
}

function toQuickPickItem(
  entity: CompactEntity,
  allEntities: readonly CompactEntity[],
  parentChildrenMap: ReadonlyMap<string, readonly CompactEntity[]>,
  descendantCountCache: Map<string, number>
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
      detailParts.push(`${k}: ${String(v)}`);
    }
  }

  const buttons: vscode.QuickInputButton[] = [BTN_INSERT_COMMENTED];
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
        tooltip: `Insert all ${count} descendant ID(s) as "<id>", // Name`,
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
      return insertOrCopyCommentedSnippet(chosen);
    }
    if (arg.mode === 'descendants') {
      return insertOrCopyDescendants(chosen, allEntities, parentChildrenMap);
    }
    return insertOrCopyEntityId(chosen);
  }

  const descendantCountCache = new Map<string, number>();
  const qp = vscode.window.createQuickPick<EntityQuickPickItem>();
  qp.title = 'SPT ID Lens: Search & Insert ID';
  qp.placeholder =
    'Type name, shortName, hex ID, or filter (@item, @quest, @trader, @parent:<node>, @custom)...';
  qp.canSelectMany = false;
  qp.matchOnDescription = false;
  qp.matchOnDetail = false;
  if (arg?.query) {
    qp.value = arg.query;
  }

  const updateItems = (query: string): void => {
    const { hits } = searchEntities(allEntities, query, {
      limit: DEFAULT_SEARCH_LIMIT,
      parentChildrenMap,
    });
    qp.items = hits.map((entity) =>
      toQuickPickItem(entity, allEntities, parentChildrenMap, descendantCountCache)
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
      qp.hide();
      if (!selected) {
        return;
      }
      await insertOrCopyEntityId(selected.entity);
    }),
    qp.onDidTriggerItemButton(async (event) => {
      const item = event.item;
      qp.hide();
      if (event.button === BTN_INSERT_COMMENTED) {
        await insertOrCopyCommentedSnippet(item.entity);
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
