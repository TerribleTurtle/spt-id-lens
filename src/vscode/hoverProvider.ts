import * as vscode from 'vscode';
import { extractMongoIdAtColumn, formatHoverMarkdown } from '../core/compactIndex.js';
import { CMD_PEEK_DESCENDANTS } from '../core/hierarchyBrowser.js';
import { CMD_OPEN_RAW_JSON, INTERNAL_CMD_COPY_ID } from '../core/rawEntityExtractor.js';
import { BULK_PARENT_KINDS } from '../core/search.js';
import type { CompactEntity } from '../core/types.js';

export type EntityLookup = (id: string) => {
  entity: CompactEntity;
  isSnapshot: boolean;
  locale: string;
} | null;

export class SptHoverProvider implements vscode.HoverProvider {
  private readonly lookup: EntityLookup;

  public constructor(lookup: EntityLookup) {
    this.lookup = lookup;
  }

  public provideHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.Hover | null {
    const lineText = document.lineAt(position.line).text;
    const token = extractMongoIdAtColumn(lineText, position.character);
    if (!token) {
      return null;
    }

    const found = this.lookup(token.id);
    if (!found) {
      return null;
    }

    const parentFound =
      found.entity.parentId && found.entity.parentId !== found.entity.id
        ? this.lookup(found.entity.parentId)
        : null;
    const parentVanilla =
      parentFound &&
      parentFound.entity.source !== 'sptids' &&
      parentFound.entity.kind !== 'custom'
        ? parentFound.entity
        : undefined;

    const canInspectRaw =
      found.entity.source !== 'sptids' && found.entity.kind !== 'custom';
    const canInspectParent = parentVanilla !== undefined;
    const canPeekDescendants = BULK_PARENT_KINDS.has(found.entity.kind);

    const enabledCommands: string[] = [];
    if (canInspectRaw || canInspectParent) {
      enabledCommands.push(CMD_OPEN_RAW_JSON);
    }
    enabledCommands.push(INTERNAL_CMD_COPY_ID);
    if (canPeekDescendants) {
      enabledCommands.push(CMD_PEEK_DESCENDANTS);
    }

    const md = new vscode.MarkdownString(
      formatHoverMarkdown(found.entity, {
        isSnapshot: found.isSnapshot,
        locale: found.locale,
        actions: {
          openRawJsonCommand: canInspectRaw || canInspectParent ? CMD_OPEN_RAW_JSON : undefined,
          copyIdCommand: INTERNAL_CMD_COPY_ID,
          peekDescendantsCommand: canPeekDescendants ? CMD_PEEK_DESCENDANTS : undefined,
          parentEntity: parentVanilla,
        },
      })
    );
    // Scoped command allowlist only.
    md.isTrusted = { enabledCommands };

    const range = new vscode.Range(
      position.line,
      token.startCol,
      position.line,
      token.endCol
    );
    return new vscode.Hover(md, range);
  }
}
