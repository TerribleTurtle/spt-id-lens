import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import { CompactIndex } from '../core/compactIndex.js';
import type { LoadIndexRequest, WorkerResponse } from '../core/types.js';

export type IndexStatus =
  | { state: 'unconfigured' }
  | { state: 'loading'; sourcePath: string }
  | { state: 'ready'; index: CompactIndex }
  | { state: 'error'; sourcePath: string; message: string; code?: string };

interface PendingRequest {
  requestId: number;
  resolve: (index: CompactIndex) => void;
  reject: (err: Error) => void;
}

export class IndexClient implements vscode.Disposable {
  private readonly workerScriptPath: string;
  private readonly cacheDir: string;
  private worker: Worker | null = null;
  private nextRequestId = 1;
  private activeRequestId = 0;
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
    this.activeRequestId = requestId;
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
      this.pending.set(requestId, { requestId, resolve, reject });
      worker.postMessage(request);
    });
  }

  public setUnconfigured(): void {
    this.activeRequestId = 0;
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

    const isLatest = msg.requestId === this.activeRequestId;
    if (msg.type === 'loaded') {
      const index = new CompactIndex(msg.payload);
      if (isLatest) {
        this.setStatus({ state: 'ready', index });
      }
      req?.resolve(index);
      return;
    }

    const err = new Error(msg.message);
    if (isLatest) {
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
