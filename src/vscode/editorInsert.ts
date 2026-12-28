import { extname } from 'node:path';
import * as vscode from 'vscode';
import {
  formatBulkDescendantsSnippet,
  formatCommentedIdSnippet,
} from '../core/search.js';
import type { CompactEntity } from '../core/types.js';

function isEditableTextEditor(
  editor: vscode.TextEditor | undefined
): editor is vscode.TextEditor {
  if (!editor) {
    return false;
  }
  const scheme = editor.document.uri.scheme;
  return scheme === 'file' || scheme === 'untitled';
}

function isStrictJsonDocument(doc: vscode.TextDocument): boolean {
  const lang = doc.languageId.toLowerCase();
  if (lang === 'jsonc') {
    return false;
  }
  if (lang === 'json') {
    return true;
  }
  return doc.uri.scheme === 'file' && extname(doc.uri.fsPath).toLowerCase() === '.json';
}

function getSelectionLeadingIndent(
  editor: vscode.TextEditor,
  sel: vscode.Selection
): string {
  const lineText = editor.document.lineAt(sel.start.line).text;
  const before = lineText.slice(0, sel.start.character);
  const m = /^([ \t]*)/.exec(before);
  return m?.[1] ?? '';
}

export async function insertOrCopyText(
  text: string,
  clipboardNotice: string,
  perSelectionFormatter?: (editor: vscode.TextEditor, sel: vscode.Selection) => string
): Promise<string> {
  const editor = vscode.window.activeTextEditor;
  if (isEditableTextEditor(editor)) {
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

export function isActiveEditorStrictJson(): boolean {
  const editor = vscode.window.activeTextEditor;
  return isEditableTextEditor(editor) && isStrictJsonDocument(editor.document);
}

function isSelectionInsideQuotes(editor: vscode.TextEditor, sel: vscode.Selection): boolean {
  if (sel.start.line !== sel.end.line) {
    return false;
  }
  const line = editor.document.lineAt(sel.start.line).text;
  const before = sel.start.character > 0 ? line.charAt(sel.start.character - 1) : '';
  const after = sel.end.character < line.length ? line.charAt(sel.end.character) : '';
  return (before === '"' && after === '"') || (before === "'" && after === "'");
}

export async function insertOrCopyCommentedId(entity: CompactEntity): Promise<string> {
  const editor = vscode.window.activeTextEditor;
  const strictJson = isEditableTextEditor(editor) && isStrictJsonDocument(editor.document);
  const snippet = strictJson ? `"${entity.id}"` : formatCommentedIdSnippet(entity);
  return insertOrCopyText(
    snippet,
    `SPT ID Lens: Copied ${snippet} to clipboard.`,
    (ed, sel) => (isSelectionInsideQuotes(ed, sel) ? entity.id : snippet)
  );
}

export async function insertOrCopyBulkDescendants(
  descendants: readonly CompactEntity[],
  clipboardNotice: string
): Promise<string> {
  const fallbackText = formatBulkDescendantsSnippet(descendants);
  const editor = vscode.window.activeTextEditor;
  if (!isEditableTextEditor(editor)) {
    await vscode.env.clipboard.writeText(fallbackText);
    void vscode.window.showInformationMessage(clipboardNotice);
    return fallbackText;
  }

  const strictJson = isStrictJsonDocument(editor.document);
  const eol = editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
  const formatStrictJsonDescendants = (indent: string): string =>
    descendants
      .map((item, idx) => `${idx === 0 ? '' : indent}"${item.id}"`)
      .join(`,${eol}`);

  return insertOrCopyText(
    strictJson ? formatStrictJsonDescendants('') : fallbackText,
    clipboardNotice,
    (ed, sel) =>
      strictJson
        ? formatStrictJsonDescendants(getSelectionLeadingIndent(ed, sel))
        : formatBulkDescendantsSnippet(descendants, eol, getSelectionLeadingIndent(ed, sel))
  );
}
