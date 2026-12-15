export const PARALLEL_DOWNLOAD_THRESHOLD = 32 * 1024 * 1024;
export const PARALLEL_CHUNK_SIZE = 8 * 1024 * 1024;
export const PARALLEL_CONCURRENCY = 6;
const MAX_CHUNK_ATTEMPTS = 6;
const CHUNK_IDLE_TIMEOUT_MS = 60_000;
const RATE_WINDOW_MS = 6_000;

export type SaveFileWritable = {
  write: (data: { type: 'write'; position: number; data: Uint8Array }) => Promise<void>;
  close: () => Promise<void>;
  abort: (reason?: unknown) => Promise<void>;
};

export type SaveFileHandle = {
  createWritable: () => Promise<SaveFileWritable>;
};

export type SavePickerWindow = Window & {
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<SaveFileHandle>;
};

export type ParallelDownloadProgress = {
  bytes: number;
  total: number;
  bytesPerSecond?: number;
  etaSeconds?: number;
  retrying: boolean;
  phase: 'starting' | 'downloading' | 'finalizing';
};

export class ParallelDownloadUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ParallelDownloadUnsupportedError';
  }
}

class NonRetryableDownloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableDownloadError';
  }
}

export function sanitizeDownloadFileName(name: string) {
  // eslint-disable-next-line no-control-regex
  const cleaned = name.replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '-').trim();
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'download';
}

export function formatTransferBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[index]}`;
}

export function formatTransferEta(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  if (seconds < 60) return `${Math.max(1, Math.ceil(seconds))}s left`;
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.ceil(seconds % 60);
  if (minutes < 60)
    return remSeconds > 0 && minutes < 10 ? `${minutes}m ${remSeconds}s left` : `${minutes}m left`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m left` : `${hours}h left`;
}

export function formatParallelProgress(progress: ParallelDownloadProgress) {
  if (progress.phase === 'starting') return 'Preparing parallel download…';
  if (progress.phase === 'finalizing') {
    return `Finishing file (${formatTransferBytes(progress.total)})…`;
  }
  const pct =
    progress.total > 0 ? Math.min(100, Math.floor((progress.bytes / progress.total) * 100)) : 0;
  const parts = [
    `${formatTransferBytes(progress.bytes)} / ${formatTransferBytes(progress.total)} (${pct}%)`,
  ];
  if (progress.bytesPerSecond && progress.bytesPerSecond > 0) {
    parts.push(`${formatTransferBytes(progress.bytesPerSecond)}/s`);
  }
  const eta =
    progress.etaSeconds !== undefined ? formatTransferEta(progress.etaSeconds) : undefined;
  if (eta) parts.push(eta);
  if (progress.retrying) parts.push('Retrying chunk…');
  return parts.join(' · ');
}

function isAbortError(error: unknown) {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

async function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function readChunkWithTimeout(
  response: Response,
  expectedLength: number,
  idleTimeoutMs: number,
  signal: AbortSignal,
  onDelta: (delta: number) => void,
) {
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength !== expectedLength) {
      throw new Error(
        `Incomplete chunk: expected ${expectedLength} bytes, got ${buffer.byteLength}`,
      );
    }
    onDelta(buffer.byteLength);
    return buffer;
  }

  const out = new Uint8Array(expectedLength);
  const reader = response.body.getReader();
  let offset = 0;

  try {
    while (true) {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        void reader.cancel('Chunk stalled').catch(() => {});
      }, idleTimeoutMs);

      let part: ReadableStreamReadResult<Uint8Array>;
      try {
        part = await reader.read();
      } finally {
        clearTimeout(timer);
      }

      if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
      if (timedOut) throw new Error('Chunk read timed out');
      if (part.done) break;
      if (offset + part.value.byteLength > expectedLength) {
        throw new Error('Chunk response exceeded requested byte range');
      }
      out.set(part.value, offset);
      offset += part.value.byteLength;
      if (part.value.byteLength > 0) onDelta(part.value.byteLength);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }

  if (offset !== expectedLength) {
    throw new Error(`Incomplete chunk: expected ${expectedLength} bytes, got ${offset}`);
  }
  return out;
}

export async function downloadFileParallel({
  url,
  handle,
  concurrency = PARALLEL_CONCURRENCY,
  chunkSize = PARALLEL_CHUNK_SIZE,
  maxAttempts = MAX_CHUNK_ATTEMPTS,
  chunkIdleTimeoutMs = CHUNK_IDLE_TIMEOUT_MS,
  fetcher = fetch,
  onProgress,
  signal: externalSignal,
}: {
  url: string;
  handle: SaveFileHandle;
  concurrency?: number;
  chunkSize?: number;
  maxAttempts?: number;
  chunkIdleTimeoutMs?: number;
  fetcher?: typeof fetch;
  onProgress?: (progress: ParallelDownloadProgress) => void;
  signal?: AbortSignal;
}) {
  const controller = new AbortController();
  const signal = controller.signal;
  const forwardAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort(externalSignal.reason);
    else externalSignal.addEventListener('abort', forwardAbort, { once: true });
  }

  onProgress?.({ bytes: 0, total: 0, retrying: false, phase: 'starting' });

  let head: Response;
  try {
    head = await fetcher(url, {
      method: 'HEAD',
      credentials: 'same-origin',
      signal,
    });
  } catch (error) {
    if (externalSignal) externalSignal.removeEventListener('abort', forwardAbort);
    throw error;
  }

  if (!head.ok) {
    if (externalSignal) externalSignal.removeEventListener('abort', forwardAbort);
    if (head.status === 401 || head.status === 403) {
      throw new NonRetryableDownloadError(
        'Your session expired or you no longer have access to this file.',
      );
    }
    if (head.status === 404 || head.status === 410) {
      throw new NonRetryableDownloadError('This file is no longer available.');
    }
    throw new ParallelDownloadUnsupportedError(`HEAD probe returned HTTP ${head.status}`);
  }

  const acceptRanges = head.headers.get('Accept-Ranges')?.toLowerCase() ?? '';
  const totalSize = Number(head.headers.get('Content-Length') ?? '');
  if (!acceptRanges.includes('bytes') || !Number.isSafeInteger(totalSize) || totalSize <= 0) {
    if (externalSignal) externalSignal.removeEventListener('abort', forwardAbort);
    throw new ParallelDownloadUnsupportedError('Server does not advertise byte-range downloads');
  }

  const targetUrl = head.url || url;
  const expectedEtag = head.headers.get('ETag');
  const writable = await handle.createWritable();

  const chunks: Array<{ start: number; end: number }> = [];
  for (let start = 0; start < totalSize; start += chunkSize) {
    chunks.push({ start, end: Math.min(totalSize - 1, start + chunkSize - 1) });
  }

  let nextChunkIndex = 0;
  let bytesReceived = 0;
  let bytesWritten = 0;
  let activeRetries = 0;
  let lastEmitAt = 0;
  const startedAt = Date.now();
  const samples: Array<{ t: number; bytes: number }> = [{ t: startedAt, bytes: 0 }];
  let writeChain = Promise.resolve();
  let fatalError: unknown = null;

  const emitProgress = (
    force = false,
    phase: ParallelDownloadProgress['phase'] = 'downloading',
  ) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastEmitAt < 200) return;
    lastEmitAt = now;
    samples.push({ t: now, bytes: bytesReceived });
    const cutoff = now - RATE_WINDOW_MS;
    while (samples.length > 2 && samples[1]!.t < cutoff) samples.shift();
    const oldest = samples[0]!;
    const windowSeconds = (now - oldest.t) / 1000;
    const elapsedSeconds = (now - startedAt) / 1000;
    const windowBytes = bytesReceived - oldest.bytes;
    const bytesPerSecond =
      elapsedSeconds >= 1 && windowSeconds > 0.25 && windowBytes > 0
        ? windowBytes / windowSeconds
        : undefined;
    const remaining = Math.max(0, totalSize - bytesReceived);
    const etaSeconds =
      bytesPerSecond && bytesPerSecond > 0 && remaining > 0
        ? remaining / bytesPerSecond
        : undefined;
    onProgress({
      bytes: bytesReceived,
      total: totalSize,
      bytesPerSecond,
      etaSeconds,
      retrying: activeRetries > 0,
      phase,
    });
  };

  const fetchAndWriteChunk = async (chunk: { start: number; end: number }) => {
    const expectedLength = chunk.end - chunk.start + 1;
    let retryingThisChunk = false;

    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        signal.throwIfAborted();
        let countedForAttempt = 0;

        try {
          const response = await fetcher(targetUrl, {
            method: 'GET',
            credentials: 'same-origin',
            signal,
            headers: {
              Range: `bytes=${chunk.start}-${chunk.end}`,
            },
          });

          if (response.status === 401 || response.status === 403) {
            await response.body?.cancel().catch(() => {});
            throw new NonRetryableDownloadError(
              'Your session expired or you no longer have access to this file.',
            );
          }
          if (response.status === 404 || response.status === 410) {
            await response.body?.cancel().catch(() => {});
            throw new NonRetryableDownloadError('This file is no longer available.');
          }
          if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`Temporary server error (HTTP ${response.status})`);
          }

          const singleFullChunk =
            chunk.start === 0 && chunk.end === totalSize - 1 && response.status === 200;
          if (response.status !== 206 && !singleFullChunk) {
            await response.body?.cancel().catch(() => {});
            throw new NonRetryableDownloadError(
              `Unexpected download status (HTTP ${response.status}).`,
            );
          }

          const chunkEtag = response.headers.get('ETag');
          if (expectedEtag && chunkEtag && chunkEtag !== expectedEtag) {
            await response.body?.cancel().catch(() => {});
            throw new NonRetryableDownloadError('This file changed during download. Try again.');
          }

          if (response.status === 206) {
            const expectedRange = `bytes ${chunk.start}-${chunk.end}/${totalSize}`;
            const actualRange = response.headers.get('Content-Range');
            if (actualRange && actualRange !== expectedRange) {
              await response.body?.cancel().catch(() => {});
              throw new NonRetryableDownloadError(`Unexpected byte range (${actualRange}).`);
            }
          }

          const data = await readChunkWithTimeout(
            response,
            expectedLength,
            chunkIdleTimeoutMs,
            signal,
            (delta) => {
              countedForAttempt += delta;
              bytesReceived = Math.min(totalSize, bytesReceived + delta);
              emitProgress(false);
            },
          );

          if (retryingThisChunk) {
            retryingThisChunk = false;
            activeRetries = Math.max(0, activeRetries - 1);
          }

          const writeTask = writeChain.then(async () => {
            signal.throwIfAborted();
            await writable.write({ type: 'write', position: chunk.start, data });
            bytesWritten += data.byteLength;
          });
          writeChain = writeTask.catch(() => {});
          await writeTask;
          emitProgress(false);
          return;
        } catch (error) {
          if (countedForAttempt > 0) {
            bytesReceived = Math.max(0, bytesReceived - countedForAttempt);
          }
          if (
            signal.aborted ||
            isAbortError(error) ||
            error instanceof NonRetryableDownloadError ||
            attempt >= maxAttempts
          ) {
            throw error;
          }
          if (!retryingThisChunk) {
            retryingThisChunk = true;
            activeRetries++;
          }
          emitProgress(true);
          const delayMs = Math.min(12_000, 500 * 2 ** (attempt - 1));
          await sleep(delayMs, signal);
        }
      }
    } finally {
      if (retryingThisChunk) {
        activeRetries = Math.max(0, activeRetries - 1);
      }
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, chunks.length));
  const worker = async () => {
    while (!fatalError && !signal.aborted) {
      const index = nextChunkIndex++;
      if (index >= chunks.length) return;
      try {
        await fetchAndWriteChunk(chunks[index]!);
      } catch (error) {
        if (!fatalError) {
          fatalError = error;
          controller.abort(error);
        }
        return;
      }
    }
  };

  try {
    emitProgress(true, 'downloading');
    await Promise.all(Array.from({ length: workerCount }, async () => worker()));
    await writeChain;
    if (fatalError) throw fatalError;
    signal.throwIfAborted();
    if (bytesWritten !== totalSize) {
      throw new Error(`Incomplete download: wrote ${bytesWritten} of ${totalSize} bytes.`);
    }
    emitProgress(true, 'finalizing');
    await writable.close();
    return { totalSize };
  } catch (error) {
    controller.abort(error);
    await writeChain.catch(() => {});
    await writable.abort(error).catch(() => {});
    throw error;
  } finally {
    if (externalSignal) externalSignal.removeEventListener('abort', forwardAbort);
  }
}
