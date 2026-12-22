import { HttpError } from './http';

/**
 * Cleaning is CPU-bound and a large picture needs hundreds of MB, so each server instance cleans one
 * picture at a time. Others wait in line; when the line is full or the wait is long the request is
 * refused with 503, which the app retries by itself. This protects the server from a flood of
 * requests without limiting how many pictures anyone can clean.
 */
export function createCleanQueue({ maxWaiting = 10, maxWaitMs = 20_000 } = {}) {
  let running = false;
  const line: Array<() => void> = [];

  const busy = () => new HttpError(503, 'The server is busy. Try again in a moment, or use "This device".', { 'Retry-After': '5' });

  const takeTurn = (signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
    if (!running) {
      running = true;
      resolve();
      return;
    }
    if (line.length >= maxWaiting || signal?.aborted) {
      reject(busy());
      return;
    }
    const leave = () => {
      const index = line.indexOf(start);
      if (index < 0) return;
      line.splice(index, 1);
      stopWaiting();
      reject(busy());
    };
    const timer = setTimeout(leave, maxWaitMs);
    const stopWaiting = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', leave);
    };
    const start = () => {
      stopWaiting();
      resolve();
    };
    signal?.addEventListener('abort', leave);
    line.push(start);
  });

  /** Runs `work` when its turn comes. A caller that hangs up (`signal`) gives up its place in line. */
  return async function inTurn<Result>(work: () => Promise<Result>, signal?: AbortSignal): Promise<Result> {
    await takeTurn(signal);
    try {
      return await work();
    } finally {
      const next = line.shift();
      // The turn passes straight to the next in line, so nobody can slip in between.
      if (next) next();
      else running = false;
    }
  };
}

export const cleanInTurn = createCleanQueue();
