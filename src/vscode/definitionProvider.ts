import * as vscode from 'vscode';
import { extractMongoIdAtColumn } from '../core/compactIndex.js';
import { resolveDefinitionTargets } from '../core/definitionEngine.js';
import type { IndexClient } from './indexClient.js';
import type { WorkspaceContext } from './workspaceContext.js';

export class SptDefinitionProvider implements vscode.DefinitionProvider {
  public constructor(
    private readonly client: IndexClient,
    private readonly workspaceContext: WorkspaceContext
  ) {}

  public provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.LocationLink[] | null {
    const lineText = document.lineAt(position.line).text;
    const token = extractMongoIdAtColumn(lineText, position.character);
    if (!token) {
      return null;
    }

    const vanillaEntity = this.client.getIndex()?.get(token.id);
    const customEntityLocation = this.workspaceContext.getCustomEntityLocation(token.id);
    const selfIdLocations = this.workspaceContext.getSelfIdLocations(token.id);

    const targets = resolveDefinitionTargets({
      id: token.id,
      vanillaEntity,
      customEntityLocation,
      selfIdLocations,
      currentFilePath: document.uri.scheme === 'file' ? document.uri.fsPath : undefined,
      currentLine: document.uri.scheme === 'file' ? position.line : undefined,
      currentCol: document.uri.scheme === 'file' ? position.character : undefined,
      currentUriString: document.uri.toString(),
    });

    if (targets.length === 0) {
      return null;
    }

    const originSelectionRange = new vscode.Range(
      position.line,
      token.startCol,
      position.line,
      token.endCol
    );

    return targets.map((target): vscode.LocationLink => {
      if (target.kind === 'virtual') {
        const zeroRange = new vscode.Range(0, 0, 0, 0);
        return {
          originSelectionRange,
          targetUri: vscode.Uri.parse(target.uriString),
          targetRange: zeroRange,
          targetSelectionRange: zeroRange,
        };
      }

      const targetRange = new vscode.Range(
        target.location.line,
        target.location.startCol,
        target.location.line,
        target.location.endCol
      );
      return {
        originSelectionRange,
        targetUri: vscode.Uri.file(target.location.filePath),
        targetRange,
        targetSelectionRange: targetRange,
      };
    });
  }
}
