import type { Env } from './types';
import { attachmentLabel } from './feedback-observations';
import { error } from './db';

// A single range covers browser resumes and parallel downloads. Ignore unsupported range units
// and multipart requests, which HTTP permits serving as a full response.
function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (start > end) return 'unsatisfiable';
  return { offset: start, length: end - start + 1 };
}

function directRange(header: string): R2Range | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return undefined;
  if (!match[1]) {
    const suffix = Number(match[2]);
    return Number.isSafeInteger(suffix) && suffix > 0 ? { suffix } : undefined;
  }
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset)) return undefined;
  if (!match[2]) return { offset };
  const end = Number(match[2]);
  if (!Number.isSafeInteger(end) || end < offset) return undefined;
  return { offset, length: end - offset + 1 };
}

function downloadHeaders(
  object: R2Object,
  mime: string,
  name: string | undefined,
  disposition: 'attachment' | 'inline',
) {
  return new Headers({
    'Content-Type': mime,
    'Content-Length': String(object.size),
    'Content-Disposition': name
      ? `${disposition}; filename*=UTF-8''${attachmentLabel(name)}`
      : disposition,
    'Cache-Control': 'private, no-store, no-transform',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'ETag': object.httpEtag,
    'Last-Modified': object.uploaded.toUTCString(),
  });
}

export async function downloadBytes(
  env: Env,
  request: Request,
  key: string,
  mime: string,
  name?: string,
  disposition: 'attachment' | 'inline' = 'attachment',
) {
  const rangeHeader = request.headers.get('Range');
  const validator = request.headers.get('If-Range');
  const head = request.method === 'HEAD';

  // Serve standard range reads in a single R2 round-trip (avoids doubling cross-region latency
  // on parallel chunked downloads). Fall back to head() only on out-of-range errors or If-Range.
  if (!head && rangeHeader && !validator) {
    const requested = directRange(rangeHeader);
    if (requested) {
      let result: R2ObjectBody | null;
      try {
        result = await env.FILES.get(key, { range: requested });
      } catch (failure) {
        const info = await env.FILES.head(key);
        if (info) {
          const headers = downloadHeaders(info, mime, name, disposition);
          headers.set('Content-Range', `bytes */${info.size}`);
          headers.set('Content-Length', '0');
          return new Response(null, { status: 416, headers });
        }
        throw failure;
      }
      if (!result) throw error(404, 'File not found');
      const headers = downloadHeaders(result, mime, name, disposition);
      if (result.range && 'offset' in result.range && 'length' in result.range) {
        const offset = result.range.offset ?? 0;
        const length = result.range.length ?? 0;
        if (length === 0 || offset >= result.size) {
          void result.body.cancel().catch(() => {});
          headers.set('Content-Range', `bytes */${result.size}`);
          headers.set('Content-Length', '0');
          return new Response(null, { status: 416, headers });
        }
        headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${result.size}`);
        headers.set('Content-Length', String(length));
        return new Response(result.body, { status: 206, headers });
      }
      return new Response(result.body, { status: 200, headers });
    }
  }

  const metadataFirst = head || !!rangeHeader;
  const object = metadataFirst ? await env.FILES.head(key) : await env.FILES.get(key);
  if (!object) throw error(404, 'File not found');
  const lastModified = object.uploaded.toUTCString();
  const headers = downloadHeaders(object, mime, name, disposition);
  if (head) return new Response(null, { headers });
  if ('body' in object) return new Response((object as R2ObjectBody).body, { headers });

  const range =
    rangeHeader && (!validator || validator === object.httpEtag || validator === lastModified)
      ? byteRange(rangeHeader, object.size)
      : undefined;
  if (range === 'unsatisfiable') {
    headers.set('Content-Range', `bytes */${object.size}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  const result = await env.FILES.get(key, range ? { range } : undefined);
  if (!result) throw error(404, 'File not found');
  if (range) {
    headers.set(
      'Content-Range',
      `bytes ${range.offset}-${range.offset + range.length - 1}/${object.size}`,
    );
    headers.set('Content-Length', String(range.length));
  }
  return new Response(result.body, { status: range ? 206 : 200, headers });
}
