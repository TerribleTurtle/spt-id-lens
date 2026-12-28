import { extname } from 'node:path';
import * as vscode from 'vscode';
import {
  computeViewportInlineLabels,
  PLAIN_TEXT_LANGUAGE_IDS,
  prepareInlineLabelLines,
  shouldStripCommentsForInlineLabels,
  type InlineLabelDecoration,
  type LineRange,
} from '../core/inlineLabelsCore.js';
import { RAW_ENTITY_SCHEME } from '../core/rawEntityExtractor.js';
import type { CompactEntity } from '../core/types.js';
import type { IndexClient } from './indexClient.js';
import {
  getActiveConfigResource,
  readSettings,
  resolveSettingUpdateTarget,
} from './onboarding.js';
import type { WorkspaceContext } from './workspaceContext.js';

const INLINE_DEBOUNCE_MS = 75;
const MAX_CACHED_DOCS = 16;

interface CachedStrippedDoc {
  version: number;
  ext: string;
  stripComments: boolean;
  strippedLines: readonly string[];
}

const LANGUAGE_ID_TO_EXT: Readonly<Record<string, string>> = {
  csharp: '.cs',
  typescript: '.ts',
  javascript: '.js',
  json: '.json',
  jsonc: '.jsonc',
  yaml: '.yaml',
  xml: '.xml',
  ini: '.cfg',
  properties: '.cfg',
  toml: '.toml',
  markdown: '.md',
  log: '.log',
  plaintext: '.txt',
};

export function resolveDocumentScanExt(doc: vscode.TextDocument): string {
  if (doc.uri.scheme === RAW_ENTITY_SCHEME) {
    return '.jsonc';
  }
  if (doc.uri.scheme === 'file') {
    return extname(doc.uri.fsPath);
  }
  const lowerLang = doc.languageId.toLowerCase();
  if (PLAIN_TEXT_LANGUAGE_IDS.has(lowerLang)) {
    return LANGUAGE_ID_TO_EXT[lowerLang] ?? '.txt';
  }
  return LANGUAGE_ID_TO_EXT[lowerLang] ?? '.jsonc';
}

export class InlineLabelsController implements vscode.Disposable {
  private readonly decorationType: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly strippedDocCache = new Map<string, CachedStrippedDoc>();
  private readonly appliedLabelsByUri = new Map<string, readonly InlineLabelDecoration[]>();
  private readonly recognizedIdsByUri = new Map<string, boolean>();
  private readonly recognizedIdsEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeRecognizedIds: vscode.Event<void> =
    this.recognizedIdsEmitter.event;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {
    this.decorationType = vscode.window.createTextEditorDecorationType({
      after: {
        color: new vscode.ThemeColor('editorCodeLens.foreground'),
        margin: '0 0 0 0.5em',
        fontStyle: 'italic',
      },
      rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });

    this.disposables.push(
      this.decorationType,
      this.recognizedIdsEmitter,
      this.client.onDidChangeStatus(() => this.scheduleUpdateAll()),
      this.workspaceContext.onDidChange(() => this.scheduleUpdateAll()),
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleUpdateAll()),
      vscode.window.onDidChangeTextEditorVisibleRanges(() => this.scheduleUpdateAll()),
      vscode.workspace.onDidOpenTextDocument((doc) => {
        if (vscode.window.visibleTextEditors.some((ed) => ed.document === doc)) {
          this.scheduleUpdateAll();
        }
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        this.strippedDocCache.delete(e.document.uri.toString());
        if (vscode.window.visibleTextEditors.some((ed) => ed.document === e.document)) {
          this.scheduleUpdateAll();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const key = doc.uri.toString();
        this.strippedDocCache.delete(key);
        this.appliedLabelsByUri.delete(key);
        this.recognizedIdsByUri.delete(key);
      }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sptIdLens.inlineLabels.enabled')) {
          this.scheduleUpdateAll();
        }
      })
    );

    this.scheduleUpdateAll();
  }

  public scheduleUpdateAll(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.updateVisibleEditors();
    }, INLINE_DEBOUNCE_MS);
  }

  private getStrippedLinesForDocument(
    doc: vscode.TextDocument,
    ext: string,
    stripComments: boolean
  ): readonly string[] {
    const key = doc.uri.toString();
    const cached = this.strippedDocCache.get(key);
    if (
      cached &&
      cached.version === doc.version &&
      cached.ext === ext &&
      cached.stripComments === stripComments
    ) {
      return cached.strippedLines;
    }

    const strippedLines = prepareInlineLabelLines(doc.getText(), ext, undefined, {
      stripComments,
      languageId: doc.languageId,
    });
    this.strippedDocCache.delete(key);
    this.strippedDocCache.set(key, {
      version: doc.version,
      ext,
      stripComments,
      strippedLines,
    });

    if (this.strippedDocCache.size > MAX_CACHED_DOCS) {
      const oldestKey = this.strippedDocCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.strippedDocCache.delete(oldestKey);
      }
    }

    return strippedLines;
  }

  public updateVisibleEditors(): void {
    const index = this.client.getIndex();
    const hasCustom = this.workspaceContext.getCustomEntities().size > 0;
    const activeEditor = vscode.window.activeTextEditor;
    const activeKey = activeEditor?.document.uri.toString();
    const prevActiveHasIds = activeKey ? (this.recognizedIdsByUri.get(activeKey) ?? false) : false;
    const visibleKeys = new Set<string>();
    const nextRecognizedByUri = new Map<string, boolean>();
    let anyEnabled = false;

    const lookup = (id: string): CompactEntity | undefined =>
      index?.get(id) ?? this.workspaceContext.getCustomEntity(id);

    for (const editor of vscode.window.visibleTextEditors) {
      const doc = editor.document;
      const docKey = doc.uri.toString();
      visibleKeys.add(docKey);
      const settings = readSettings(doc.uri.scheme === 'file' ? doc.uri : undefined);
      if (settings.inlineLabelsEnabled) {
        anyEnabled = true;
      }

      const supportedScheme =
        doc.uri.scheme === 'file' ||
        doc.uri.scheme === 'untitled' ||
        doc.uri.scheme === RAW_ENTITY_SCHEME;

      if (!supportedScheme || (!index && !hasCustom)) {
        editor.setDecorations(this.decorationType, []);
        this.appliedLabelsByUri.delete(docKey);
        continue;
      }

      if (!settings.inlineLabelsEnabled && editor !== activeEditor) {
        editor.setDecorations(this.decorationType, []);
        this.appliedLabelsByUri.delete(docKey);
        continue;
      }

      const visibleRanges: LineRange[] = editor.visibleRanges.map((r) => ({
        startLine: r.start.line,
        endLine: r.end.line,
      }));
      const ext = resolveDocumentScanExt(doc);
      const stripComments = shouldStripCommentsForInlineLabels(ext, doc.languageId);
      const strippedLines = this.getStrippedLinesForDocument(doc, ext, stripComments);
      const labels = computeViewportInlineLabels({
        strippedLines,
        ext,
        languageId: doc.languageId,
        stripComments,
        visibleRanges,
        lookup,
      });

      if (labels.length > 0) {
        nextRecognizedByUri.set(docKey, true);
      }

      if (!settings.inlineLabelsEnabled) {
        editor.setDecorations(this.decorationType, []);
        this.appliedLabelsByUri.delete(docKey);
        continue;
      }

      const options: vscode.DecorationOptions[] = labels.map((item) => {
        let endCol = item.endCol;
        if (stripComments && item.startCol > 0 && item.line < doc.lineCount) {
          const lineText = doc.lineAt(item.line).text;
          const openQuote = lineText.charAt(item.startCol - 1);
          if (
            (openQuote === '"' || openQuote === '\'') &&
            lineText.charAt(item.endCol) === openQuote
          ) {
            endCol = item.endCol + 1;
          }
        }
        return {
          range: new vscode.Range(item.line, item.startCol, item.line, endCol),
          renderOptions: {
            after: {
              contentText: stripComments ? `/* ${item.label} */` : `[${item.label}]`,
            },
          },
        };
      });
      editor.setDecorations(this.decorationType, options);
      this.appliedLabelsByUri.set(docKey, labels);
    }

    for (const key of this.appliedLabelsByUri.keys()) {
      if (!visibleKeys.has(key)) {
        this.appliedLabelsByUri.delete(key);
      }
    }

    this.recognizedIdsByUri.clear();
    for (const [key, val] of nextRecognizedByUri) {
      this.recognizedIdsByUri.set(key, val);
    }

    if (!anyEnabled) {
      this.appliedLabelsByUri.clear();
    }

    const nextActiveHasIds = activeKey ? (this.recognizedIdsByUri.get(activeKey) ?? false) : false;
    if (nextActiveHasIds !== prevActiveHasIds) {
      this.recognizedIdsEmitter.fire();
    }
  }

  public hasRecognizedIds(uri?: vscode.Uri): boolean {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target) {
      return false;
    }
    return this.recognizedIdsByUri.get(target.toString()) ?? false;
  }

  public getAppliedLabels(uri?: vscode.Uri): readonly InlineLabelDecoration[] {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    if (!target) {
      return [];
    }
    const labels = this.appliedLabelsByUri.get(target.toString());
    return labels ? labels.map((item) => ({ ...item })) : [];
  }

  public dispose(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.strippedDocCache.clear();
    this.appliedLabelsByUri.clear();
    this.recognizedIdsByUri.clear();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

export async function runToggleInlineLabels(): Promise<void> {
  const resource = getActiveConfigResource();
  const cfg = vscode.workspace.getConfiguration('sptIdLens', resource);
  const current = cfg.get<boolean>('inlineLabels.enabled', true);
  const target = resolveSettingUpdateTarget(cfg, 'inlineLabels.enabled', { resource });
  await cfg.update('inlineLabels.enabled', !current, target);
}
