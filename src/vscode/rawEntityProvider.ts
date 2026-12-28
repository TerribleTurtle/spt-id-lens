import * as vscode from 'vscode';
import { extractMongoIdAtColumn } from '../core/compactIndex.js';
import { normalizeMongoId } from '../core/json.js';
import {
  buildRawEntityUriString,
  formatRawEntityDocument,
  isValidEntityKind,
  parseRawEntityUriParts,
  RAW_ENTITY_SCHEME,
} from '../core/rawEntityExtractor.js';
import {
  buildParentChildrenMap,
  collectCombinedEntities,
  DEFAULT_SEARCH_LIMIT,
  searchEntities,
} from '../core/search.js';
import {
  ENTITY_KIND_LABELS,
  type CompactEntity,
  type EntityKind,
  type ExtractRawEntityHint,
} from '../core/types.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

export interface OpenRawJsonArgs {
  id: string;
  kind?: EntityKind;
}

export class RawEntityContentProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange: vscode.Event<vscode.Uri> = this.changeEmitter.event;
  private readonly disposables: vscode.Disposable[] = [];

  public constructor(private readonly client: IndexClient) {
    this.disposables.push(
      this.changeEmitter,
      this.client.onDidChangeStatus((status) => {
        if (status.state === 'loading') {
          return;
        }
        for (const doc of vscode.workspace.textDocuments) {
          if (doc.uri.scheme === RAW_ENTITY_SCHEME) {
            this.changeEmitter.fire(doc.uri);
          }
        }
      })
    );
  }

  public async provideTextDocumentContent(
    uri: vscode.Uri,
    token: vscode.CancellationToken
  ): Promise<string> {
    const parsed = parseRawEntityUriParts(uri.authority, uri.path);
    if (!parsed) {
      return '// Invalid SPT ID Lens virtual entity URI.\n{}\n';
    }

    const index = this.client.getIndex();
    if (!index) {
      const status = this.client.getStatus();
      const note =
        status.state === 'loading'
          ? '// SPT ID Lens is loading the SPT database — this tab will refresh automatically.'
          : '// No SPT data source is loaded. Run "SPT ID Lens: Select Data Source" first.';
      return `${note}\n{}\n`;
    }

    const entity = index.get(parsed.id);
    const hint: ExtractRawEntityHint = {};
    if (entity?.parentId) {
      hint.parentId = entity.parentId;
    }
    const mapKey = entity?.meta?.['MapKey'];
    if (typeof mapKey === 'string') {
      hint.mapKey = mapKey;
    }
    const configFile = entity?.meta?.['Config'];
    if (typeof configFile === 'string') {
      hint.configFile = configFile;
    }

    try {
      const result = await this.client.extractRawEntity(parsed.id, parsed.kind, hint);
      if (token.isCancellationRequested) {
        return '';
      }
      return formatRawEntityDocument({
        id: parsed.id,
        kind: parsed.kind,
        entityName: entity?.name,
        result,
      });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : String(err))
        .replace(/[\r\n]+/g, ' ')
        .trim();
      return `// Failed to extract raw SPT JSON for ${parsed.id} (${parsed.kind}): ${msg}\n{}\n`;
    }
  }

  public dispose(): void {
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

export async function runOpenRawJson(
  client: IndexClient,
  workspaceContext: WorkspaceContext,
  arg?: string | OpenRawJsonArgs,
  kindArg?: EntityKind
): Promise<vscode.Uri | undefined> {
  const index = client.getIndex();
  if (!index) {
    void vscode.window.showInformationMessage(
      'SPT ID Lens: Select a data source first to inspect raw SPT JSON.'
    );
    return undefined;
  }

  const rawArg = arg instanceof vscode.Uri ? undefined : arg;
  let rawId: string | undefined;
  let explicitKind: EntityKind | undefined;

  if (typeof rawArg === 'string') {
    rawId = rawArg;
    explicitKind = kindArg;
  } else if (rawArg && typeof rawArg === 'object') {
    rawId = rawArg.id;
    explicitKind = rawArg.kind;
  } else {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const pos = editor.selection.active;
      const token = extractMongoIdAtColumn(editor.document.lineAt(pos.line).text, pos.character);
      rawId = token?.id;
    }
  }

  let normalizedId = normalizeMongoId(rawId);
  if (!normalizedId && rawArg === undefined) {
    const allEntities = collectCombinedEntities(index, workspaceContext.getCustomEntities());
    const parentChildrenMap = buildParentChildrenMap(allEntities);
    const chosen = await new Promise<CompactEntity | null>((resolvePick) => {
      const qp = vscode.window.createQuickPick<
        vscode.QuickPickItem & { entity?: CompactEntity; isHint?: boolean }
      >();
      qp.title = 'SPT ID Lens: Open Raw SPT JSON';
      qp.placeholder = 'Search by name, shortName, hex ID, or @item/@quest/@trader...';
      qp.matchOnDescription = false;
      qp.matchOnDetail = false;

      const update = (query: string): void => {
        const { hits } = searchEntities(allEntities, query, {
          limit: DEFAULT_SEARCH_LIMIT,
          parentChildrenMap,
        });
        if (hits.length === 0) {
          qp.items = [
            {
              label: '$(info) No matching SPT entities',
              description: 'Try @item, @quest, @trader, @node, or @custom',
              alwaysShow: true,
              isHint: true,
            },
          ];
          return;
        }
        qp.items = hits.map((e) => ({
          label: e.shortName && e.shortName !== e.name ? `${e.name} (${e.shortName})` : e.name,
          description: `${ENTITY_KIND_LABELS[e.kind] ?? e.kind} · ${e.id}`,
          alwaysShow: true,
          entity: e,
        }));
      };
      update('');

      let settled = false;
      const finish = (ent: CompactEntity | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        qp.dispose();
        resolvePick(ent);
      };
      qp.onDidChangeValue((val) => update(val));
      qp.onDidAccept(() => {
        const sel = qp.selectedItems[0];
        if (!sel || sel.isHint || !sel.entity) {
          return;
        }
        finish(sel.entity);
      });
      qp.onDidHide(() => finish(null));
      qp.show();
    });
    if (!chosen) {
      return undefined;
    }
    normalizedId = chosen.id;
    explicitKind = chosen.kind;
  }

  if (!normalizedId) {
    void vscode.window.showInformationMessage(
      'SPT ID Lens: Place the cursor on a recognized 24-hex SPT ID to inspect its raw JSON.'
    );
    return undefined;
  }

  const entity = index.get(normalizedId);
  const resolvedKind =
    !entity && workspaceContext.getCustomEntity(normalizedId)
      ? undefined
      : isValidEntityKind(explicitKind) && explicitKind !== 'custom'
        ? explicitKind
        : entity?.kind;

  if (!resolvedKind || resolvedKind === 'custom') {
    if (workspaceContext.getCustomEntity(normalizedId)) {
      const customLoc = workspaceContext.getCustomEntityLocation(normalizedId);
      if (customLoc) {
        const targetUri = vscode.Uri.file(customLoc.filePath);
        const targetDoc = await vscode.workspace.openTextDocument(targetUri);
        const selection = new vscode.Range(
          customLoc.line,
          customLoc.startCol,
          customLoc.line,
          customLoc.endCol
        );
        await vscode.window.showTextDocument(targetDoc, {
          preview: true,
          preserveFocus: false,
          selection,
        });
        return targetDoc.uri;
      }
      void vscode.window.showInformationMessage(
        `SPT ID Lens: "${normalizedId}" is a custom entry with no vanilla SPT JSON.`
      );
    } else {
      void vscode.window.showInformationMessage(
        `SPT ID Lens: "${normalizedId}" was not found in the loaded SPT database.`
      );
    }
    return undefined;
  }

  const uriString = buildRawEntityUriString(resolvedKind, normalizedId);
  if (!uriString) {
    return undefined;
  }

  const uri = vscode.Uri.parse(uriString);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: true, preserveFocus: false });
  return doc.uri;
}

export async function runCopyId(rawId: unknown): Promise<string | undefined> {
  const id = normalizeMongoId(rawId);
  if (!id) {
    return undefined;
  }
  await vscode.env.clipboard.writeText(id);
  vscode.window.setStatusBarMessage(`SPT ID Lens: Copied ${id}`, 2500);
  return id;
}
