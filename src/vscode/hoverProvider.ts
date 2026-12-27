import * as vscode from 'vscode';
import { extractMongoIdAtColumn, formatHoverMarkdown } from '../core/compactIndex.js';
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

    const md = new vscode.MarkdownString(
      formatHoverMarkdown(found.entity, {
        isSnapshot: found.isSnapshot,
        locale: found.locale,
      })
    );
    md.isTrusted = false;
    const range = new vscode.Range(
      position.line,
      token.startCol,
      position.line,
      token.endCol
    );
    return new vscode.Hover(md, range);
  }
}
