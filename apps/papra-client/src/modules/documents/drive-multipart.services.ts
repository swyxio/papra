import {
  limitUploadTransfer,
  limitUploadPart,
  PARTS_PER_UPLOAD,
  UPLOAD_STALL_MS,
  withUploadSlot,
} from './upload-scheduling.services';
import type { Document } from './documents.types';
import type { AsDto } from '../shared/http/http-client.types';
import { apiClient } from '../shared/http/api-client';
import { isHttpErrorWithStatusCode } from '../shared/http/http-errors';
import { coerceDates } from '../shared/http/http-client.models';
import { createUploadActivity } from './upload-activity.services';
import type { UploadActivity } from './upload-activity.services';
import { md5 } from '@noble/hashes/legacy.js';

export type TransferProgress = {
  bytes: number;
  total: number;
  speed: number;
  eta: number;
  resumedParts: number;
};
type Session = {
  shareUrl?: string;
  fileName?: string;
  id: string;
  partSize: number;
  documentId: string;
  status?: string;
  mode?: 'single' | 'multipart';
  uploadUrl?: string;
  uploadHeaders?: Record<string, string>;
};
export type CompleteUpload = (uploadId: string) => Promise<{ document: AsDto<Document> }>;
type Saved = { session: Session; hashes: Record<string, string> };
type UploadStatus = {
  session: Session;
  parts: { partNumber: number; etag: string; size: number }[];
};
class UploadPutError extends Error {
  constructor(
    readonly reason: 'stall' | 'http' | 'network' | 'timeout' | 'aborted',
    readonly msSinceLastProgress: number,
    readonly httpStatus?: number,
  ) {
    super(
      reason === 'http'
        ? `Upload failed (${httpStatus})`
        : 'Transfer interrupted. Reload and reselect this file to resume.',
    );
  }
}
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (v) => v.toString(16).padStart(2, '0')).join('');
const hash = async (blob: Blob) =>
  hex(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())));
async function r2Digest(blob: Blob) {
  const digest = md5.create();
  const reader = blob.stream().getReader();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read())
    digest.update(chunk.value);
  return digest.digest();
}
export async function fileFingerprint(file: File) {
  const sample = 1024 ** 2;
  return hash(
    new Blob([
      JSON.stringify([file.name, file.size, file.lastModified]),
      file.slice(0, sample),
      file.slice(Math.max(0, file.size / 2 - sample / 2), file.size / 2 + sample / 2),
      file.slice(Math.max(0, file.size - sample)),
    ]),
  );
}
type MultipartOptions = {
  resumeExisting?: boolean;
  activity?: UploadActivity;
  folderId?: string;
  documentId?: string;
  fileName?: string;
  completeUpload?: CompleteUpload;
  onShareReady?: (url: string) => void;
  onNameReady?: (name: string) => void;
};
export async function multipartUpload(
  file: File,
  organizationId: string,
  onProgress?: (progress: TransferProgress) => void,
  options: MultipartOptions = {},
) {
  const activity = options.activity ?? createUploadActivity();
  try {
    const fingerprint = await fileFingerprint(file);
    const destination = options.documentId || options.folderId || 'home';
    const key = `drive-upload:${organizationId}:${destination}:${options.fileName || file.name}:${fingerprint}`;
    const run = async () =>
      transfer(file, organizationId, fingerprint, key, onProgress, options, activity);
    const locks = globalThis.navigator?.locks;
    return await (options.resumeExisting && locks ? locks.request(key, run) : run());
  } finally {
    if (!options.activity) activity.stop();
  }
}
async function transfer(
  file: File,
  organizationId: string,
  fingerprint: string,
  key: string,
  onProgress: ((progress: TransferProgress) => void) | undefined,
  options: MultipartOptions,
  activity: UploadActivity,
) {
  const base = `/api/organizations/${organizationId}/uploads`;
  let saved: Saved | undefined;
  try {
    saved = JSON.parse(localStorage.getItem(key) || 'null') || undefined;
  } catch {
    localStorage.removeItem(key);
  }
  const { completeUpload, onShareReady, onNameReady, folderId, documentId, fileName } = options;
  let created = false;
  let initialStatus: UploadStatus | undefined;
  if (!saved || options.resumeExisting) {
    const { session, parts } = await apiClient<{ session: Session; parts?: UploadStatus['parts'] }>(
      {
        method: 'POST',
        path: base,
        body: {
          fileName: fileName ?? file.name,
          mimeType: file.type || 'application/octet-stream',
          size: file.size,
          fingerprint,
          share: !!onShareReady,
          folderId,
          documentId,
          ...(options.resumeExisting ? { resumeExisting: true } : {}),
        },
      },
    );
    saved = { session, hashes: saved?.session.id === session.id ? saved.hashes : {} };
    created = parts === undefined;
    initialStatus = { session, parts: parts ?? [] };
    localStorage.setItem(key, JSON.stringify(saved));
  }
  const state = saved;
  activity.track(state.session.id);
  const path = `${base}/${state.session.id}`;
  let status: UploadStatus;
  try {
    status = initialStatus ?? (await apiClient({ method: 'GET', path }));
    state.session = status.session;
    localStorage.setItem(key, JSON.stringify(state));
  } catch (error) {
    if (isHttpErrorWithStatusCode({ error, statusCode: 410 })) localStorage.removeItem(key);
    throw error;
  }
  if (state.session.fileName) onNameReady?.(state.session.fileName);
  if (state.session.shareUrl) onShareReady?.(state.session.shareUrl);
  const verifyStorage = options.resumeExisting && !created;
  const single = state.session.mode === 'single';
  const partSize = state.session.partSize;
  const count = Math.ceil(file.size / partSize);
  const slicePart = (n: number) => file.slice((n - 1) * partSize, n * partSize);
  const mismatch = () =>
    new Error('Reselected file does not match the interrupted upload. Choose the original file.');
  let lastPublished = 0;
  let reportedBytes = 0;
  let publishing = Promise.resolve();
  const publish = (interrupted = false) => {
    if (!state.session.shareUrl) return;
    const now = performance.now();
    if (!interrupted && now - lastPublished < 3000 && reportedBytes < file.size) return;
    lastPublished = now;
    const bytes = reportedBytes;
    publishing = publishing
      .then(async () => {
        await apiClient({
          method: 'PUT',
          path: `${path}/progress`,
          body: { bytes, interrupted },
          retry: 0,
        });
      })
      .catch(() => {});
  };
  const complete = async (expectedEtag?: string) => {
    for (let attempt = 0; ; attempt++) {
      try {
        if (completeUpload && !expectedEtag) return await completeUpload(state.session.id);
        return await apiClient<{ document: AsDto<Document> }>({
          method: 'POST',
          path: `${path}/complete`,
          body: expectedEtag ? { expectedEtag } : {},
        });
      } catch (error) {
        if (
          attempt >= 3 ||
          [400, 403, 404, 409, 410].some((statusCode) =>
            isHttpErrorWithStatusCode({ error, statusCode }),
          )
        )
          throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }
  };
  if (single) {
    const checksum = await hash(file);
    const expected = state.hashes.single;
    if (
      (expected && expected !== checksum) ||
      (!verifyStorage &&
        !expected &&
        file.size > 0 &&
        ['stored', 'complete'].includes(status.session.status || ''))
    ) {
      throw mismatch();
    }
    state.hashes.single = checksum;
    localStorage.setItem(key, JSON.stringify(state));
  }
  if (['complete', 'stored'].includes(status.session.status || '') || (single && file.size === 0)) {
    let expectedEtag: string | undefined;
    if (verifyStorage) {
      if (single) expectedEtag = hex(await r2Digest(file));
      else {
        const digest = md5.create();
        for (let n = 1; n <= count; n++) digest.update(await r2Digest(slicePart(n)));
        expectedEtag = `${hex(digest.digest())}-${count}`;
      }
    }
    const { document } = await complete(expectedEtag);
    localStorage.removeItem(key);
    return {
      document: coerceDates(document),
      alreadyUploaded: status.session.status === 'complete',
    };
  }
  const completed = new Map(status.parts.map((p) => [p.partNumber, p]));
  const partDigests = new Map<number, Uint8Array>();
  // Reselect validates the bytes of every acknowledged part. It reads local disk, never reuploads completed parts.
  for (const part of status.parts) {
    const blob = slicePart(part.partNumber);
    const expected = state.hashes[String(part.partNumber)];
    if (expected && (await hash(blob)) !== expected) throw mismatch();
    if (verifyStorage) {
      const digest = await r2Digest(blob);
      if (blob.size !== part.size || hex(digest) !== part.etag.replaceAll('"', ''))
        throw mismatch();
      partDigests.set(part.partNumber, digest);
    } else if (!expected) throw mismatch();
  }
  const resumedParts = completed.size;
  let finished = status.parts.reduce((n, p) => n + p.size, 0);
  const initial = finished;
  const started = performance.now();
  const active = new Map<number, number>();
  const report = () => {
    const bytes = finished + Array.from(active.values()).reduce((a, b) => a + b, 0);
    reportedBytes = Math.min(file.size, bytes);
    publish();
    const elapsed = (performance.now() - started) / 1000;
    const speed = (bytes - initial) / Math.max(elapsed, 0.1);
    onProgress?.({
      bytes,
      total: file.size,
      speed,
      eta: speed > 0 ? (file.size - bytes) / speed : 0,
      resumedParts,
    });
  };
  report();
  let next = 1;
  let stopped = false;
  const controllers = new Set<XMLHttpRequest>();
  const logPutFailure = (error: unknown, partNumber: number, attempt: number) => {
    if (stopped || !(error instanceof UploadPutError)) return;
    void apiClient({
      method: 'POST',
      path: `${path}/transfer-events`,
      body: {
        outcome: attempt < 3 ? 'retry' : 'failed',
        reason: error.reason,
        partNumber,
        attempt: attempt + 1,
        bytesUploaded: reportedBytes,
        bytesConfirmed: finished,
        partBytesUploaded: active.get(partNumber) ?? 0,
        msSinceLastProgress: error.msSinceLastProgress,
        httpStatus: error.httpStatus,
      },
      redirectOnUnauthorized: false,
      keepalive: true,
      retry: 0,
    }).catch(() => {});
  };
  const send = async (url: string, blob: Blob, n: number, headers: Record<string, string> = {}) =>
    limitUploadTransfer(async () =>
      withUploadSlot(
        async () =>
          new Promise<void>((resolve, reject) => {
            if (stopped) {
              reject(new Error('Transfer interrupted. Reselect the file to resume.'));
              return;
            }
            const xhr = new XMLHttpRequest();
            controllers.add(xhr);
            xhr.open('PUT', url);
            for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
            xhr.timeout = 15 * 60 * 1000;
            // A dead connection never fires progress; abort it so the part is retried on a fresh one.
            let lastProgress = Date.now();
            let stalled = false;
            const watchdog = setInterval(() => {
              if (Date.now() - lastProgress > UPLOAD_STALL_MS) {
                stalled = true;
                xhr.abort();
              }
            }, 5000);
            const cleanUp = () => {
              controllers.delete(xhr);
              clearInterval(watchdog);
            };
            const fail = (reason: UploadPutError['reason'], httpStatus?: number) => {
              cleanUp();
              reject(
                new UploadPutError(reason, Math.max(0, Date.now() - lastProgress), httpStatus),
              );
            };
            xhr.upload.onprogress = (e) => {
              if (e.loaded <= (active.get(n) ?? 0)) return;
              lastProgress = Date.now();
              active.set(n, e.loaded);
              report();
            };
            xhr.onload = () => {
              if (xhr.status >= 200 && xhr.status < 300) {
                cleanUp();
                resolve();
              } else if (xhr.status) {
                fail('http', xhr.status);
              } else {
                fail('network');
              }
            };
            xhr.onerror = () => fail('network');
            xhr.ontimeout = () => fail('timeout');
            xhr.onabort = () => fail(stalled ? 'stall' : 'aborted');
            xhr.send(blob);
          }),
      ),
    );
  // Sign eight adjacent parts once; transfer workers share the request.
  const signedBatches = new Map<
    number,
    Promise<{ parts: { partNumber: number; url: string }[] }>
  >();
  const partUrl = async (n: number, refresh: boolean) => {
    const start = Math.floor((n - 1) / 8) * 8 + 1;
    if (refresh) {
      const { parts } = await apiClient<{ parts: { partNumber: number; url: string }[] }>({
        method: 'POST',
        path: `${path}/parts`,
        body: { partNumbers: [n] },
      });
      return parts[0].url;
    }
    if (!signedBatches.has(start)) {
      signedBatches.set(
        start,
        apiClient({
          method: 'POST',
          path: `${path}/parts`,
          body: {
            partNumbers: Array.from(
              { length: Math.min(8, count - start + 1) },
              (_, i) => start + i,
            ).filter((part) => !completed.has(part)),
          },
        }),
      );
    }
    const result = await signedBatches.get(start)!;
    const part = result.parts.find((part) => part.partNumber === n);
    if (!part) throw new Error('Missing signed upload part');
    return part.url;
  };
  if (single) {
    for (let attempt = 0; ; attempt++) {
      try {
        if (attempt > 0) {
          const refreshed = await apiClient<typeof status>({ method: 'GET', path });
          state.session = refreshed.session;
          if (['stored', 'complete'].includes(state.session.status || '')) break;
        }
        if (!state.session.uploadUrl) throw new Error('Missing upload URL');
        await send(state.session.uploadUrl, file, 1, state.session.uploadHeaders);
        break;
      } catch (error) {
        logPutFailure(error, 1, attempt);
        active.delete(1);
        report();
        if (attempt >= 3) {
          publish(true);
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }
    active.clear();
    finished = file.size;
    report();
    const { document } = await complete(verifyStorage ? hex(await r2Digest(file)) : undefined);
    localStorage.removeItem(key);
    return { document: coerceDates(document) };
  }
  const uploadPart = async (n: number) => {
    if (stopped) return;
    const blob = slicePart(n);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    state.hashes[String(n)] = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
    if (stopped) return;
    if (verifyStorage) partDigests.set(n, md5(bytes));
    localStorage.setItem(key, JSON.stringify(state));
    let success = false;
    for (let attempt = 0; attempt < 4 && !stopped; attempt++) {
      try {
        await send(await partUrl(n, attempt > 0), blob, n);
        success = true;
        break;
      } catch (error) {
        logPutFailure(error, n, attempt);
        active.delete(n);
        report();
        if (attempt === 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.min(8000, 500 * 2 ** attempt)));
      }
    }
    if (!success) return;
    active.delete(n);
    finished += blob.size;
    report();
  };
  const worker = async () => {
    while (!stopped) {
      const n = next++;
      if (n > count) return;
      if (completed.has(n)) continue;
      await limitUploadPart(uploadPart, n);
    }
  };
  try {
    await Promise.all(Array.from({ length: PARTS_PER_UPLOAD }, worker));
  } catch (error) {
    publish(true);
    stopped = true;
    for (const xhr of controllers) xhr.abort();
    throw error;
  }
  let expectedEtag: string | undefined;
  if (verifyStorage) {
    const digest = md5.create();
    for (let n = 1; n <= count; n++) digest.update(partDigests.get(n)!);
    expectedEtag = `${hex(digest.digest())}-${count}`;
  }
  const { document } = await complete(expectedEtag);
  localStorage.removeItem(key);
  return { document: coerceDates(document) };
}
