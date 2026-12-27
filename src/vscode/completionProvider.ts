import { extname } from 'node:path';
import * as vscode from 'vscode';
import {
  analyzeCompletionContext,
  buildCompletionCandidates,
  isCursorInQuotes,
  MAX_ARRAY_LOOKBACK_LINES,
  MAX_COMPLETION_ITEMS,
  shouldOfferCompletions,
} from '../core/completionEngine.js';
import { type CompactIndex, formatHoverMarkdown } from '../core/compactIndex.js';
import { collectCombinedEntities } from '../core/search.js';
import { ENTITY_KIND_LABELS, type CompactEntity } from '../core/types.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

export class SptCompletionProvider implements vscode.CompletionItemProvider {
  private cachedIndex: CompactIndex | null = null;
  private cachedCustomEntities: ReadonlyMap<string, CompactEntity> | null = null;
  private cachedCombinedEntities: CompactEntity[] = [];

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {}

  private getCombinedEntities(
    index: CompactIndex | null,
    customEntities: ReadonlyMap<string, CompactEntity>
  ): readonly CompactEntity[] {
    if (
      this.cachedIndex !== index ||
      this.cachedCustomEntities !== customEntities
    ) {
      this.cachedIndex = index;
      this.cachedCustomEntities = customEntities;
      this.cachedCombinedEntities = collectCombinedEntities(index, customEntities);
    }
    return this.cachedCombinedEntities;
  }

  public provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken,
    context: vscode.CompletionContext
  ): vscode.CompletionList | null {
    const index = this.client.getIndex();
    const customEntities = this.workspaceContext.getCustomEntities();
    if (!index && customEntities.size === 0) {
      this.cachedIndex = null;
      this.cachedCustomEntities = null;
      this.cachedCombinedEntities = [];
      return null;
    }

    const triggeredByQuote =
      context.triggerKind === vscode.CompletionTriggerKind.TriggerCharacter &&
      (context.triggerCharacter === '"' || context.triggerCharacter === "'");

    const currentLine = document.lineAt(position.line).text;
    const linesBefore: string[] = [];
    if (isCursorInQuotes(currentLine, position.character)) {
      const startLookback = Math.max(0, position.line - MAX_ARRAY_LOOKBACK_LINES);
      for (let l = startLookback; l < position.line; l++) {
        linesBefore.push(document.lineAt(l).text);
      }
    }

    const ext = document.uri.scheme === 'file' ? extname(document.uri.fsPath) : '.jsonc';
    const ctx = analyzeCompletionContext(linesBefore, currentLine, position.character, ext);
    if (!shouldOfferCompletions(ctx, triggeredByQuote)) {
      return null;
    }

    const entities = this.getCombinedEntities(index, customEntities);
    const result = buildCompletionCandidates({
      entities,
      linesBefore,
      currentLine,
      col: position.character,
      triggeredByQuote,
      ext,
      context: ctx,
      limit: MAX_COMPLETION_ITEMS,
    });

    if (!result || result.items.length === 0) {
      return null;
    }

    const replaceRange = new vscode.Range(
      position.line,
      result.context.replaceStartCol,
      position.line,
      result.context.replaceEndCol
    );
    const isSnapshot = index?.summary.source.kind === 'snapshot';
    const locale = index?.summary.locale ?? 'en';

    const items = result.items.map((entity, idx) =>
      toCompletionItem(entity, idx, replaceRange, {
        isSnapshot,
        locale,
        prioritize: result.prioritizeResults,
      })
    );

    // Always mark isIncomplete = true so VS Code re-queries as the user types to refine top 50
    return new vscode.CompletionList(items, true);
  }
}

function toCompletionItem(
  entity: CompactEntity,
  rankIndex: number,
  replaceRange: vscode.Range,
  opts: { isSnapshot: boolean; locale: string; prioritize: boolean }
): vscode.CompletionItem {
  const kindLabel = ENTITY_KIND_LABELS[entity.kind] ?? entity.kind;
  const labelText =
    entity.shortName && entity.shortName !== entity.name
      ? `${entity.name} (${entity.shortName})`
      : entity.name;

  const item = new vscode.CompletionItem(
    {
      label: labelText,
      description: `${kindLabel} · ${entity.id}`,
    },
    vscode.CompletionItemKind.Value
  );
  item.insertText = entity.id;
  item.range = replaceRange;
  item.sortText = opts.prioritize
    ? String(rankIndex).padStart(4, '0')
    : `z_spt_${String(rankIndex).padStart(4, '0')}`;
  item.filterText = `${entity.id} ${entity.name} ${entity.shortName ?? ''}`.trim();
  item.detail = `${kindLabel} (${entity.id})`;

  const doc = new vscode.MarkdownString(
    formatHoverMarkdown(entity, {
      isSnapshot: opts.isSnapshot,
      locale: opts.locale,
    })
  );
  doc.isTrusted = false;
  item.documentation = doc;
  return item;
}
