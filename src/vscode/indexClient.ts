import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import { CompactIndex } from '../core/compactIndex.js';
import type {
  CollectSelfIdsRequest,
  LoadIndexRequest,
  WorkerResponse,
} from '../core/types.js';

export type IndexStatus =
  | { state: 'unconfigured' }
  | { state: 'loading'; sourcePath: string }
  | { state: 'ready'; index: CompactIndex }
  | { state: 'error'; sourcePath: string; message: string; code?: string };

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
      resolve: (selfIds: Set<string>) => void;
      reject: (err: Error) => void;
    };

export class IndexClient implements vscode.Disposable {
  private readonly workerScriptPath: string;
  private readonly cacheDir: string;
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private activeLoadRequestId = 0;
  private pending = new Map<number, PendingRequest>();
  private status: IndexStatus = { state: 'unconfigured' };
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
  ): Promise<Set<string>> {
    if (this.disposed) {
      throw new Error('IndexClient has been disposed.');
    }
    if (workspaceFolders.length === 0) {
      return new Set();
    }

    const requestId = this.nextRequestId++;
    const worker = this.ensureWorker();
    const request: CollectSelfIdsRequest = {
      type: 'collectSelfIds',
      requestId,
      workspaceFolders: [...workspaceFolders],
      includeTests: options.includeTests,
    };

    return new Promise<Set<string>>((resolve, reject) => {
      this.pending.set(requestId, { kind: 'collectSelfIds', requestId, resolve, reject });
      worker.postMessage(request);
    });
  }

  public setUnconfigured(): void {
    this.activeLoadRequestId = 0;
    this.setStatus({ state: 'unconfigured' });
  }

  private ensureWorker(): Worker {
    if (this.worker) {
      return this.worker;
    }
    const worker = new Worker(this.workerScriptPath);
    worker.on('message', (msg: WorkerResponse) => {
      this.handleWorkerMessage(msg);
    });
    worker.on('error', (err) => {
      this.rejectAllPending(err);
      this.worker = null;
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
      this.worker = null;
      if (!this.disposed && code !== 0) {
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
        this.setStatus({ state: 'ready', index });
      }
      if (req?.kind === 'load') {
        req.resolve(index);
      }
      return;
    }

    if (msg.type === 'selfIds') {
      if (req?.kind === 'collectSelfIds') {
        req.resolve(new Set(msg.selfIds));
      }
      return;
    }

    const err = new Error(msg.message);
    if (req?.kind === 'load' && msg.requestId === this.activeLoadRequestId) {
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
    this.status = next;
    this.statusEmitter.fire(next);
  }

  public dispose(): void {
    this.disposed = true;
    this.rejectAllPending(new Error('Extension deactivated.'));
    if (this.worker) {
      void this.worker.terminate();
      this.worker = null;
    }
    this.statusEmitter.dispose();
  }
}
