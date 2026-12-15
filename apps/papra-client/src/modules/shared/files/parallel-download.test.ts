import type { SaveFileHandle } from './parallel-download';
import { describe, expect, test } from 'vitest';
import {
  downloadFileParallel,
  formatParallelProgress,
  ParallelDownloadUnsupportedError,
  sanitizeDownloadFileName,
} from './parallel-download';

function memoryHandle(totalSize: number) {
  const buffer = new Uint8Array(totalSize);
  let closed = false;
  let aborted = false;
  let inFlightWrites = 0;
  let maxConcurrentWrites = 0;

  const handle: SaveFileHandle = {
    createWritable: async () => ({
      write: async ({ position, data }) => {
        inFlightWrites++;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, inFlightWrites);
        await new Promise((resolve) => setTimeout(resolve, 2));
        buffer.set(data, position);
        inFlightWrites--;
      },
      close: async () => {
        closed = true;
      },
      abort: async () => {
        aborted = true;
      },
    }),
  };

  return {
    handle,
    buffer,
    state: () => ({ closed, aborted, maxConcurrentWrites }),
  };
}

describe('parallel-download', () => {
  test('sanitizes download filenames', () => {
    expect(sanitizeDownloadFileName('01-VIDEO:Grok/Bot*.mp4')).toBe('01-VIDEO-Grok-Bot-.mp4');
    expect(sanitizeDownloadFileName('..')).toBe('download');
  });

  test('downloads chunks in parallel, retries transient failures, and serializes disk writes', async () => {
    const source = new Uint8Array(25_000);
    for (let i = 0; i < source.length; i++) source[i] = (i * 31 + 7) & 0xff;
    const etag = '"v1-etag"';
    const sink = memoryHandle(source.length);
    let failedSecondChunkOnce = false;
    let inFlightFetches = 0;
    let maxConcurrentFetches = 0;

    const fetcher: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'HEAD') {
        const res = new Response(null, {
          status: 200,
          headers: {
            'Accept-Ranges': 'bytes',
            'Content-Length': String(source.length),
            'ETag': etag,
          },
        });
        Object.defineProperty(res, 'url', { value: `${url}/versions/ver_pinned/download` });
        return res;
      }

      expect(url).toContain('/versions/ver_pinned/download');
      const rangeHeader = new Headers(init?.headers).get('Range') ?? '';
      const match = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
      expect(match).not.toBeNull();
      const start = Number(match![1]);
      const end = Number(match![2]);

      inFlightFetches++;
      maxConcurrentFetches = Math.max(maxConcurrentFetches, inFlightFetches);
      try {
        await new Promise((resolve) => setTimeout(resolve, start === 0 ? 15 : 5));
        if (start === 4096 && !failedSecondChunkOnce) {
          failedSecondChunkOnce = true;
          return new Response(null, { status: 503 });
        }
        const slice = source.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            'Content-Range': `bytes ${start}-${end}/${source.length}`,
            'Content-Length': String(slice.byteLength),
            'ETag': etag,
          },
        });
      } finally {
        inFlightFetches--;
      }
    };

    const progressUpdates: string[] = [];
    const result = await downloadFileParallel({
      url: '/api/organizations/o/documents/d/download',
      handle: sink.handle,
      chunkSize: 4096,
      concurrency: 4,
      fetcher,
      onProgress: (p) => progressUpdates.push(formatParallelProgress(p)),
    });

    expect(result.totalSize).toBe(source.length);
    expect(sink.state()).toEqual({ closed: true, aborted: false, maxConcurrentWrites: 1 });
    expect(maxConcurrentFetches).toBeGreaterThan(1);
    expect(Buffer.compare(Buffer.from(sink.buffer), Buffer.from(source))).toBe(0);
    expect(progressUpdates.length).toBeGreaterThan(0);
  });

  test('throws ParallelDownloadUnsupportedError when server does not support Accept-Ranges', async () => {
    const sink = memoryHandle(1024);
    const fetcher: typeof fetch = async () =>
      new Response(null, { status: 200, headers: { 'Content-Length': '1024' } });

    await expect(
      downloadFileParallel({
        url: '/api/organizations/o/documents/d/download',
        handle: sink.handle,
        fetcher,
      }),
    ).rejects.toBeInstanceOf(ParallelDownloadUnsupportedError);
  });

  test('aborts writable when ETag changes mid-download', async () => {
    const source = new Uint8Array(8192);
    const sink = memoryHandle(source.length);
    const fetcher: typeof fetch = async (_input, init) => {
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Accept-Ranges': 'bytes', 'Content-Length': '8192', 'ETag': '"etag-a"' },
        });
      }
      return new Response(source.subarray(0, 4096), {
        status: 206,
        headers: { 'Content-Range': 'bytes 0-4095/8192', 'ETag': '"etag-b"' },
      });
    };

    await expect(
      downloadFileParallel({
        url: '/api/organizations/o/documents/d/download',
        handle: sink.handle,
        chunkSize: 4096,
        concurrency: 2,
        fetcher,
      }),
    ).rejects.toThrow(/changed during download/i);
    expect(sink.state().aborted).toBe(true);
    expect(sink.state().closed).toBe(false);
  });

  test('aborts cleanly on cancellation', async () => {
    const controller = new AbortController();
    const sink = memoryHandle(16384);
    const fetcher: typeof fetch = async (_input, init) => {
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'Accept-Ranges': 'bytes', 'Content-Length': '16384', 'ETag': '"e"' },
        });
      }
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    };

    await expect(
      downloadFileParallel({
        url: '/api/organizations/o/documents/d/download',
        handle: sink.handle,
        chunkSize: 4096,
        concurrency: 2,
        signal: controller.signal,
        fetcher,
      }),
    ).rejects.toThrow();
    expect(sink.state().aborted).toBe(true);
    expect(sink.state().closed).toBe(false);
  });
});
