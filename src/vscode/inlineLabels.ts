import { extname } from 'node:path';
import * as vscode from 'vscode';
import {
  computeViewportInlineLabels,
  prepareInlineLabelLines,
  type LineRange,
} from '../core/inlineLabelsCore.js';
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
  strippedLines: readonly string[];
}

export class InlineLabelsController implements vscode.Disposable {
  private readonly decorationType: vscode.TextEditorDecorationType;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly strippedDocCache = new Map<string, CachedStrippedDoc>();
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
      this.client.onDidChangeStatus(() => this.scheduleUpdateAll()),
      this.workspaceContext.onDidChange(() => this.scheduleUpdateAll()),
      vscode.window.onDidChangeActiveTextEditor(() => this.scheduleUpdateAll()),
      vscode.window.onDidChangeTextEditorVisibleRanges(() => this.scheduleUpdateAll()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        this.strippedDocCache.delete(e.document.uri.toString());
        if (vscode.window.visibleTextEditors.some((ed) => ed.document === e.document)) {
          this.scheduleUpdateAll();
        }
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.strippedDocCache.delete(doc.uri.toString());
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

  private getStrippedLinesForDocument(doc: vscode.TextDocument, ext: string): readonly string[] {
    const key = doc.uri.toString();
    const cached = this.strippedDocCache.get(key);
    if (cached && cached.version === doc.version && cached.ext === ext) {
      return cached.strippedLines;
    }

    const strippedLines = prepareInlineLabelLines(doc.getText(), ext);
    this.strippedDocCache.delete(key);
    this.strippedDocCache.set(key, {
      version: doc.version,
      ext,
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
    let anyEnabled = false;

    for (const editor of vscode.window.visibleTextEditors) {
      const doc = editor.document;
      const settings = readSettings(doc.uri.scheme === 'file' ? doc.uri : undefined);
      if (settings.inlineLabelsEnabled) {
        anyEnabled = true;
      }
      if (!settings.inlineLabelsEnabled || (!index && !hasCustom)) {
        editor.setDecorations(this.decorationType, []);
        continue;
      }

      if (doc.uri.scheme !== 'file' && doc.uri.scheme !== 'untitled') {
        editor.setDecorations(this.decorationType, []);
        continue;
      }

      const visibleRanges: LineRange[] = editor.visibleRanges.map((r) => ({
        startLine: r.start.line,
        endLine: r.end.line,
      }));

      const lookup = (id: string): CompactEntity | undefined =>
        index?.get(id) ?? this.workspaceContext.getCustomEntity(id);

      const ext = doc.uri.scheme === 'file' ? extname(doc.uri.fsPath) : '.jsonc';
      const strippedLines = this.getStrippedLinesForDocument(doc, ext);
      const labels = computeViewportInlineLabels({
        strippedLines,
        ext,
        visibleRanges,
        lookup,
      });

      const options: vscode.DecorationOptions[] = labels.map((item) => ({
        range: new vscode.Range(item.line, item.startCol, item.line, item.endCol),
        renderOptions: {
          after: {
            contentText: `/* ${item.label} */`,
          },
        },
      }));
      editor.setDecorations(this.decorationType, options);
    }

    if (!anyEnabled) {
      this.strippedDocCache.clear();
    }
  }

  public dispose(): void {
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    this.strippedDocCache.clear();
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
