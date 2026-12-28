import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import { CompactIndex } from '../core/compactIndex.js';
import type { RawEntityExtractionResult } from '../core/rawEntityExtractor.js';
import type {
  CompactEntity,
  EntityKind,
  EntityLocation,
  ExtractRawEntityHint,
} from '../core/types.js';
import type {
  CollectSelfIdsRequest,
  ExtractRawEntityRequest,
  IndexExternalModsRequest,
  LoadIndexRequest,
  ScanWorkspaceRequest,
  WorkerResponse,
  WorkspaceScanFileDiagnostics,
} from '../worker/protocol.js';

export type DataSourceOrigin =
  | 'configured'
  | 'env'
  | 'dotenv'
  | 'workspace-parent'
  | 'drive-probe'
  | 'unknown';

export type IndexStatus =
  | { state: 'unconfigured' }
  | { state: 'loading'; sourcePath: string }
  | { state: 'ready'; index: CompactIndex }
  | { state: 'error'; sourcePath: string; message: string; code?: string };

export interface SelfIdsWorkerResult {
  selfIds: Set<string>;
  locations: Map<string, EntityLocation[]>;
}

export interface WorkspaceScanWorkerResult {
  filesScanned: number;
  totalDiagnostics: number;
  results: WorkspaceScanFileDiagnostics[];
  elapsedMs: number;
}

export interface RawEntityWorkerResult extends RawEntityExtractionResult {
  elapsedMs: number;
}

export interface ExternalModsWorkerResult {
  entities: Map<string, CompactEntity>;
  locations: Map<string, EntityLocation>;
  filesLoaded: string[];
  warnings: string[];
  elapsedMs: number;
}

type PendingRequest =
  | {
      kind: 'load';
      requestId: number;
      resolve: (index: CompactIndex) => void;
      reject: (err: Error) => void;
    }
  | {
      kind: 'collectSelfIds';
      requestId: number;
      resolve: (result: SelfIdsWorkerResult) => void;
      reject: (err: Error) => void;
    }
  | {
      kind: 'scanWorkspace';
      requestId: number;
      resolve: (scan: WorkspaceScanWorkerResult) => void;
      reject: (err: Error) => void;
    }
  | {
      kind: 'extractRawEntity';
      requestId: number;
      resolve: (result: RawEntityWorkerResult) => void;
      reject: (err: Error) => void;
    }
  | {
      kind: 'indexExternalMods';
      requestId: number;
      resolve: (result: ExternalModsWorkerResult) => void;
      reject: (err: Error) => void;
    };

export class IndexClient implements vscode.Disposable {
  private readonly workerScriptPath: string;
  private readonly cacheDir: string;
  private worker: Worker | null = null;
  private workerHasCatalog = false;
  private nextRequestId = 1;
  private activeLoadRequestId = 0;
  private pending = new Map<number, PendingRequest>();
  private status: IndexStatus = { state: 'unconfigured' };
  private sourceOrigin: DataSourceOrigin = 'unknown';
  private disposed = false;

  private readonly statusEmitter = new vscode.EventEmitter<IndexStatus>();
  public readonly onDidChangeStatus: vscode.Event<IndexStatus> = this.statusEmitter.event;

  public constructor(extensionDir: string, cacheDir: string) {
    this.workerScriptPath = join(extensionDir, 'dist', 'indexer.worker.js');
    this.cacheDir = cacheDir;
  }

  public getStatus(): IndexStatus {
    return this.status;
  }

  public getSourceOrigin(): DataSourceOrigin {
    return this.sourceOrigin;
  }

  public setSourceOrigin(origin: DataSourceOrigin): void {
    this.sourceOrigin = origin;
  }

  public getIndex(): CompactIndex | null {
    return this.status.state === 'ready' ? this.status.index : null;
  }

  public async load(
    sourcePath: string,
    locale: string,
    options: { bypassCache?: boolean } = {}
  ): Promise<CompactIndex> {
    if (this.disposed) {
      throw new Error('IndexClient has been disposed.');
    }

    const requestId = this.nextRequestId++;
    this.activeLoadRequestId = requestId;
    this.setStatus({ state: 'loading', sourcePath });

    const worker = this.ensureWorker();
    const request: LoadIndexRequest = {
      type: 'load',
      requestId,
      sourcePath,
      locale,
      cacheDir: this.cacheDir,
      bypassCache: options.bypassCache,
    };

    return new Promise<CompactIndex>((resolve, reject) => {
      this.pending.set(requestId, { kind: 'load', requestId, resolve, reject });
      worker.postMessage(request);
    });
  }

  public async collectWorkspaceSelfIds(
    workspaceFolders: readonly string[],
    options: { includeTests?: boolean } = {}
  ): Promise<SelfIdsWorkerResult> {
    if (this.disposed) {
      throw new Error('IndexClient has been disposed.');
    }
    if (workspaceFolders.length === 0) {
      return { selfIds: new Set(), locations: new Map() };
    }

    const requestId = this.nextRequestId++;
    const worker = this.ensureWorker();
    const request: CollectSelfIdsRequest = {
      type: 'collectSelfIds',
      requestId,
      workspaceFolders: [...workspaceFolders],
      includeTests: options.includeTests,
    };

    return new Promise<SelfIdsWorkerResult>((resolve, reject) => {
      this.pending.set(requestId, { kind: 'collectSelfIds', requestId, resolve, reject });
      worker.postMessage(request);
    });
  }

  public async scanWorkspace(
    workspaceFolders: readonly string[],
    options: {
      openFileOverrides?: Array<{ filePath: string; text: string }>;
      externalCustomIds?: string[];
      preferredLocale?: string;
      includeTests?: boolean;
    } = {}
  ): Promise<WorkspaceScanWorkerResult> {
    if (this.disposed) {
      throw new Error('IndexClient has been disposed.');
    }
    const index = this.getIndex();
    if (!index) {
      throw new Error('No SPT index is currently loaded.');
    }
    if (workspaceFolders.length === 0) {
      return {
        filesScanned: 0,
        totalDiagnostics: 0,
        results: [],
        elapsedMs: 0,
      };
    }

    const requestId = this.nextRequestId++;
    const worker = this.ensureWorker();
    const request: ScanWorkspaceRequest = {
      type: 'scanWorkspace',
      requestId,
      workspaceFolders: [...workspaceFolders],
      openFileOverrides: options.openFileOverrides,
      catalogIds: this.workerHasCatalog ? undefined : index.getCatalogIds(),
      externalCustomIds: options.externalCustomIds,
      preferredLocale: options.preferredLocale,
      includeTests: options.includeTests,
    };

    return new Promise<WorkspaceScanWorkerResult>((resolve, reject) => {
      this.pending.set(requestId, { kind: 'scanWorkspace', requestId, resolve, reject });
      worker.postMessage(request);
    });
  }

  public async indexExternalMods(
    extraIdFiles: readonly string[],
    installedModsDir: string | null | undefined,
    workspaceFolders: readonly string[] = [],
    preferredLocale?: string
  ): Promise<ExternalModsWorkerResult> {
    if (this.disposed) {
      throw new Error('IndexClient has been disposed.');
    }
    if (extraIdFiles.length === 0 && !installedModsDir) {
      return {
        entities: new Map(),
        locations: new Map(),
        filesLoaded: [],
        warnings: [],
        elapsedMs: 0,
      };
    }

    const requestId = this.nextRequestId++;
    const worker = this.ensureWorker();
    const request: IndexExternalModsRequest = {
      type: 'indexExternalMods',
      requestId,
      extraIdFiles: [...extraIdFiles],
      installedModsDir: installedModsDir ?? null,
      workspaceFolders: [...workspaceFolders],
      preferredLocale,
    };

    return new Promise<ExternalModsWorkerResult>((resolve, reject) => {
      this.pending.set(requestId, { kind: 'indexExternalMods', requestId, resolve, reject });
      worker.postMessage(request);
    });
  }

  public async extractRawEntity(
    id: string,
    kind: EntityKind,
    hint?: ExtractRawEntityHint
  ): Promise<RawEntityWorkerResult> {
    if (this.disposed) {
      throw new Error('IndexClient has been disposed.');
    }
    const index = this.getIndex();
    if (!index) {
      throw new Error('No SPT index is currently loaded.');
    }

    const requestId = this.nextRequestId++;
    const worker = this.ensureWorker();
    const request: ExtractRawEntityRequest = {
      type: 'extractRawEntity',
      requestId,
      sourcePath: index.summary.source.rootPath,
      id,
      kind,
      hint,
    };

    return new Promise<RawEntityWorkerResult>((resolve, reject) => {
      this.pending.set(requestId, { kind: 'extractRawEntity', requestId, resolve, reject });
      worker.postMessage(request);
    });
  }

  public setUnconfigured(): void {
    this.activeLoadRequestId = 0;
    this.workerHasCatalog = false;
    this.sourceOrigin = 'unknown';
    this.setStatus({ state: 'unconfigured' });
  }

  private ensureWorker(): Worker {
    if (this.worker) {
      return this.worker;
    }
    this.workerHasCatalog = false;
    const worker = new Worker(this.workerScriptPath);
    worker.on('message', (msg: WorkerResponse) => {
      if (this.disposed || this.worker !== worker) {
        return;
      }
      this.handleWorkerMessage(msg);
    });
    worker.on('error', (err) => {
      if (this.disposed || this.worker !== worker) {
        return;
      }
      this.worker = null;
      this.workerHasCatalog = false;
      this.rejectAllPending(err);
      if (this.status.state === 'loading') {
        this.setStatus({
          state: 'error',
          sourcePath: this.status.sourcePath,
          message: err.message,
          code: 'WORKER_ERROR',
        });
      }
    });
    worker.on('exit', (code) => {
      if (this.disposed || this.worker !== worker) {
        return;
      }
      this.worker = null;
      this.workerHasCatalog = false;
      const err = new Error(`Indexer worker exited unexpectedly with code ${code}.`);
      this.rejectAllPending(err);
      if (this.status.state === 'loading') {
        this.setStatus({
          state: 'error',
          sourcePath: this.status.sourcePath,
          message: err.message,
          code: 'WORKER_EXIT',
        });
      }
    });
    this.worker = worker;
    return worker;
  }

  private handleWorkerMessage(msg: WorkerResponse): void {
    const req = this.pending.get(msg.requestId);
    this.pending.delete(msg.requestId);

    if (msg.type === 'loaded') {
      const index = new CompactIndex(msg.payload);
      if (msg.requestId === this.activeLoadRequestId) {
        this.workerHasCatalog = true;
        this.setStatus({ state: 'ready', index });
      }
      if (req?.kind === 'load') {
        req.resolve(index);
      }
      return;
    }

    if (msg.type === 'selfIds') {
      if (req?.kind === 'collectSelfIds') {
        const locations = new Map<string, EntityLocation[]>();
        for (const [id, locs] of Object.entries(msg.selfIdLocations)) {
          locations.set(id, locs);
        }
        req.resolve({
          selfIds: new Set(msg.selfIds),
          locations,
        });
      }
      return;
    }

    if (msg.type === 'workspaceScan') {
      if (req?.kind === 'scanWorkspace') {
        req.resolve({
          filesScanned: msg.filesScanned,
          totalDiagnostics: msg.totalDiagnostics,
          results: msg.results,
          elapsedMs: msg.elapsedMs,
        });
      }
      return;
    }

    if (msg.type === 'rawEntity') {
      if (req?.kind === 'extractRawEntity') {
        req.resolve({
          found: msg.found,
          sourceKind: msg.sourceKind,
          sourceRelPath: msg.sourceRelPath,
          rawJson: msg.rawJson,
          reason: msg.reason,
          elapsedMs: msg.elapsedMs,
        });
      }
      return;
    }

    if (msg.type === 'externalMods') {
      if (req?.kind === 'indexExternalMods') {
        const entities = new Map<string, CompactEntity>();
        for (const entity of msg.entities) {
          entities.set(entity.id, entity);
        }
        const locations = new Map<string, EntityLocation>();
        for (const [id, loc] of Object.entries(msg.locations)) {
          locations.set(id, loc);
        }
        req.resolve({
          entities,
          locations,
          filesLoaded: msg.filesLoaded,
          warnings: msg.warnings,
          elapsedMs: msg.elapsedMs,
        });
      }
      return;
    }

    const err = new Error(msg.message);
    if (req?.kind === 'load' && msg.requestId === this.activeLoadRequestId) {
      this.workerHasCatalog = false;
      const sourcePath =
        this.status.state === 'loading' || this.status.state === 'error'
          ? this.status.sourcePath
          : '';
      this.setStatus({
        state: 'error',
        sourcePath,
        message: msg.message,
        code: msg.code,
      });
    }
    req?.reject(err);
  }

  private rejectAllPending(err: Error): void {
    for (const req of this.pending.values()) {
      req.reject(err);
    }
    this.pending.clear();
  }

  private setStatus(next: IndexStatus): void {
    if (this.disposed) {
      return;
    }
    this.status = next;
    this.statusEmitter.fire(next);
  }

  public dispose(): void {
    this.disposed = true;
    this.workerHasCatalog = false;
    this.rejectAllPending(new Error('Extension deactivated.'));
    if (this.worker) {
      const w = this.worker;
      this.worker = null;
      w.removeAllListeners('message');
      w.removeAllListeners('exit');
      // Keep an error sink so any async error emitted during terminate() never becomes uncaught
      w.removeAllListeners('error');
      w.on('error', () => {});
      void w.terminate();
    }
    this.statusEmitter.dispose();
  }
}
