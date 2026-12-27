import { parentPort } from 'node:worker_threads';
import type { WorkerRequest, WorkerResponse } from '../core/types.js';

export function handleWorkerRequest(req: WorkerRequest): WorkerResponse {
  return {
    type: 'error',
    requestId: req.requestId,
    code: 'NOT_IMPLEMENTED',
    message: 'Indexer worker loader is implemented in Wave 1.',
  };
}

if (parentPort) {
  parentPort.on('message', (req: WorkerRequest) => {
    const response = handleWorkerRequest(req);
    parentPort?.postMessage(response);
  });
}
