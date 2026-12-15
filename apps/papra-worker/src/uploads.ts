import { storedFileMime } from './file-type';
import type { App, Env, Identity } from './types';
import { all, first, id, error, formatDocument, getDocument } from './db';
import {
  ensureDocumentAccess,
  canReadFolder,
  readableFolderPath,
  canWriteFolder,
  ensureOrganizationMember,
  organizationHomeFolderId,
} from './collaboration';
import { shareUrl, reserveUploadShare } from './share-urls';
import { s3, parts } from './storage';
import { initialVersionJobs, dispatchVersionJobs } from './jobs';
import { HTTPException } from 'hono/http-exception';
import { bodyLimit } from 'hono/body-limit';
import { createHash } from 'node:crypto';

const base = '/api/organizations/:org/uploads';
const SINGLE_UPLOAD_BYTES = 32 * 1024 ** 2;
const single = (u: Record<string, any>) => ['single', 'empty'].includes(u.upload_id);
const dto = (u: Record<string, any>) => ({
  mode: single(u) ? 'single' : 'multipart',
  id: u.id,
  documentId: u.document_id,
  versionId: u.version_id,
  partSize: u.part_size,
  size: u.size,
  fileName: u.file_name,
  folderId: u.folder_id,
  status: u.status,
  createdAt: new Date(u.created_at).toISOString(),
});
async function uploadDto(env: Env, u: Record<string, any>) {
  const share = await first(env, 'SELECT token FROM upload_shares WHERE upload_id=?', u.id);
  const session = {
    ...dto(u),
    ...(share ? { shareUrl: shareUrl(env, share.token, u.file_name) } : {}),
  };
  if (u.upload_id !== 'single' || u.status !== 'uploading') return session;
  const uploadHeaders = { 'If-None-Match': '*', 'Content-Type': u.mime_type };
  return {
    ...session,
    uploadHeaders,
    uploadUrl: await s3(env).getPresignedUrl('PUT', u.storage_key, 900, undefined, uploadHeaders),
  };
}
async function owned(env: Env, user: Identity, org: string, upload: string) {
  await ensureOrganizationMember(env, user, org);
  const u = await first(
    env,
    'SELECT * FROM uploads WHERE id=? AND organization_id=? AND user_id=?',
    upload,
    org,
    user.userId,
  );
  if (!u) throw error(404, 'Upload not found');
  if (u.status === 'aborted') throw error(410, 'Upload expired');
  const folder = await canWriteFolder(env, user, u.folder_id);
  if (folder.organization_id !== org) throw error(403, 'Folder access denied');
  if (u.replacement) await ensureDocumentAccess(env, user, u.document_id, 'write');
  return u;
}
function uploadFolderPaths(env: Env, identity: Identity) {
  const paths = new Map<string, Promise<string | null>>();
  return async (folderId: string) => {
    if (!paths.has(folderId))
      paths.set(
        folderId,
        readableFolderPath(env, identity, folderId).catch(() => null),
      );
    return paths.get(folderId)!;
  };
}
const matchingFolderUpload = `
  SELECT u.* FROM uploads u
  WHERE u.organization_id=? AND u.user_id=? AND u.folder_id=? AND u.fingerprint=? AND u.size=?
    AND u.replacement=0 AND (u.status='uploading' OR (u.status='complete' AND EXISTS (
      SELECT 1 FROM documents d WHERE d.id=u.document_id AND d.home_folder_id=u.folder_id
        AND d.current_version_id=u.version_id AND d.is_deleted=0
    )))
  ORDER BY u.status='complete' DESC, u.created_at, u.id LIMIT 1`;

async function uploadStatus(env: Env, u: Record<string, any>) {
  let list: Awaited<ReturnType<typeof parts>> = [];
  if (u.status !== 'complete') {
    let object: R2Object | null = null;
    if (single(u)) {
      object = await env.FILES.head(u.storage_key);
    } else {
      try {
        list = await parts(env, u.storage_key, u.upload_id);
      } catch (e) {
        object = await env.FILES.head(u.storage_key);
        if (!object) throw e;
      }
    }
    if (object) {
      if (object.size !== u.size) throw error(409, 'Stored object size does not match');
      u.status = 'stored';
    }
  }
  return { session: await uploadDto(env, u), parts: list };
}

async function prepareCompletion(
  env: Env,
  user: Identity,
  u: Record<string, any>,
  expectedEtag?: string,
) {
  if (u.status === 'complete' && !expectedEtag) return [];
  let object = await env.FILES.head(u.storage_key);
  if (u.status === 'complete' && !object) throw error(409, 'Stored upload is missing');
  if (!object && single(u)) throw error(409, 'Upload bytes have not arrived');
  if (!object) {
    const list = await parts(env, u.storage_key, u.upload_id),
      count = Math.ceil(u.size / u.part_size);
    if (
      list.length !== count ||
      list.some(
        (p, i) =>
          p.partNumber !== i + 1 || p.size !== Math.min(u.part_size, u.size - i * u.part_size),
      )
    )
      throw error(409, 'Upload parts are incomplete');
    if (expectedEtag) {
      const etags = list.map((part) => part.etag.replaceAll('"', ''));
      if (etags.some((etag) => !/^[a-f0-9]{32}$/.test(etag)))
        throw error(409, 'Stored upload parts could not be verified');
      const digest = createHash('md5');
      for (const etag of etags) digest.update(Buffer.from(etag, 'hex'));
      if (`${digest.digest('hex')}-${list.length}` !== expectedEtag)
        throw error(409, 'Reselected file does not match the stored upload');
    }
    try {
      await s3(env).completeMultipartUpload(
        u.storage_key,
        u.upload_id,
        list.map((p) => ({ partNumber: p.partNumber, etag: p.etag })),
      );
    } catch (e) {
      if (!(await env.FILES.head(u.storage_key))) throw e;
    }
    object = await env.FILES.head(u.storage_key);
  }
  if (!object || object.size !== u.size) throw error(409, 'Stored object size does not match');
  if (expectedEtag && object.etag !== expectedEtag)
    throw error(409, 'Reselected file does not match the stored upload');
  if (u.status === 'complete') return [];
  const mimeType = await storedFileMime(env.FILES, u.storage_key, u.file_name, u.size, u.mime_type);
  const now = Date.now(),
    stmts = [];
  if (!u.replacement)
    stmts.push(
      env.DB.prepare(
        'INSERT OR IGNORE INTO documents(id,organization_id,created_by,name,mime_type,home_folder_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
      ).bind(
        u.document_id,
        u.organization_id,
        user.userId,
        u.file_name,
        mimeType,
        u.folder_id,
        now,
        now,
      ),
    );
  stmts.push(
    env.DB.prepare(
      'INSERT OR IGNORE INTO versions(id,document_id,storage_key,original_name,mime_type,size,created_by,created_at) VALUES(?,?,?,?,?,?,?,?)',
    ).bind(
      u.version_id,
      u.document_id,
      u.storage_key,
      u.file_name,
      mimeType,
      u.size,
      user.userId,
      now,
    ),
  );
  // The immutable version and permanent document pointer change atomically.
  stmts.push(
    env.DB.prepare(
      "UPDATE documents SET current_version_id=?,mime_type=?,content='',updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM uploads WHERE id=? AND status='uploading')",
    ).bind(u.version_id, mimeType, now, u.document_id, u.id),
  );
  stmts.push(
    env.DB.prepare(
      "INSERT OR IGNORE INTO document_activity(id,document_id,user_id,event,created_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM uploads WHERE id=? AND status='uploading')",
    ).bind(
      `act_${u.version_id}`,
      u.document_id,
      user.userId,
      u.replacement ? 'replaced' : 'uploaded',
      now,
      u.id,
    ),
  );
  // Completion and activation of the reserved link are atomic.
  stmts.push(
    env.DB.prepare(
      'INSERT OR IGNORE INTO share_links(id,document_id,organization_id,created_by,token,created_at,updated_at) SELECT token,?,?,?,token,?,? FROM upload_shares WHERE upload_id=?',
    ).bind(u.document_id, u.organization_id, user.userId, now, now, u.id),
  );
  stmts.push(env.DB.prepare("UPDATE uploads SET status='complete' WHERE id=?").bind(u.id));
  stmts.push(...initialVersionJobs(env, u.version_id, now));
  return stmts;
}
export function registerUploadRoutes(app: App) {
  app.get('/api/organizations/:org/folders/:folderId/uploads', async (c) => {
    const identity = c.get('identity');
    if (identity.serviceScope) throw error(403, 'Upload activity requires a user session');
    const org = c.req.param('org');
    await ensureOrganizationMember(c.env, identity, org);
    const folder = await canReadFolder(c.env, identity, c.req.param('folderId'));
    if (folder.organization_id !== org) throw error(404, 'Folder not found');
    // Include subfolders so a folder import's unfinished files are visible from where it started.
    const candidates = await all<{
      id: string;
      user_id: string;
      folder_id: string;
      file_name: string;
      size: number;
      created_at: number;
      uploader: string | null;
      bytes: number | null;
      progress_at: number | null;
      interrupted: number | null;
    }>(
      c.env,
      `WITH RECURSIVE subtree(id) AS (SELECT ? UNION SELECT f.id FROM folders f JOIN subtree s ON f.parent_id=s.id)
       SELECT u.id,u.user_id,u.folder_id,u.file_name,u.size,u.created_at,usr.name AS uploader,
              p.bytes,p.updated_at AS progress_at,p.interrupted
       FROM uploads u LEFT JOIN users usr ON usr.id=u.user_id
       LEFT JOIN upload_shares p ON p.upload_id=u.id
       WHERE u.organization_id=? AND u.folder_id IN (SELECT id FROM subtree) AND u.status='uploading' AND u.replacement=0
       ORDER BY u.created_at DESC,u.id LIMIT 500`,
      folder.id,
      org,
    );
    const folderPath = uploadFolderPaths(c.env, identity);
    const writable = new Map<string, Promise<boolean>>();
    const canRemove = async (row: { user_id: string; folder_id: string }) => {
      if (row.user_id === identity.userId) return true;
      if (!writable.has(row.folder_id))
        writable.set(
          row.folder_id,
          canWriteFolder(c.env, identity, row.folder_id).then(
            () => true,
            () => false,
          ),
        );
      return writable.get(row.folder_id)!;
    };
    const rows = [];
    for (const row of candidates) {
      if (rows.length > 100) break;
      const path = await folderPath(row.folder_id);
      if (path) rows.push({ ...row, path, removable: await canRemove(row) });
    }
    c.header('Cache-Control', 'private, no-store');
    return c.json({
      uploads: rows.slice(0, 100).map((row) => ({
        id: row.id,
        folderId: row.folder_id,
        canRemove: row.removable,
        folderPath: row.path,
        fileName: row.file_name,
        size: row.size,
        createdAt: row.created_at,
        uploader: row.uploader,
        bytes: row.bytes,
        updatedAt: row.progress_at,
        interrupted: row.interrupted === 1,
      })),
      hasMore: rows.length > 100 || candidates.length === 500,
    });
  });
  // Folder editors can clear orphaned uploads that teammates started into their folders.
  app.delete('/api/organizations/:org/folders/:folderId/uploads/:upload', async (c) => {
    const identity = c.get('identity');
    if (identity.serviceScope) throw error(403, 'Upload activity requires a user session');
    const org = c.req.param('org');
    await ensureOrganizationMember(c.env, identity, org);
    const u = await first(
      c.env,
      "SELECT * FROM uploads WHERE id=? AND organization_id=? AND status='uploading' AND replacement=0",
      c.req.param('upload'),
      org,
    );
    if (!u) throw error(404, 'Upload not found');
    const folder = await canReadFolder(c.env, identity, u.folder_id);
    if (folder.organization_id !== org) throw error(404, 'Upload not found');
    if (u.user_id !== identity.userId) await canWriteFolder(c.env, identity, u.folder_id);
    // Claim the row first so a completion racing this request never has its bytes deleted.
    const claimed = await c.env.DB.prepare(
      "UPDATE uploads SET status='aborted' WHERE id=? AND status='uploading'",
    )
      .bind(u.id)
      .run();
    if (!claimed.meta.changes) throw error(409, 'Upload already finished');
    try {
      if (!single(u)) await s3(c.env).abortMultipartUpload(u.storage_key, u.upload_id);
      else await c.env.FILES.delete(u.storage_key);
    } catch (cause) {
      // Keep it listed so removal can be retried instead of stranding the stored bytes.
      await c.env.DB.prepare(
        "UPDATE uploads SET status='uploading' WHERE id=? AND status='aborted'",
      )
        .bind(u.id)
        .run();
      throw cause;
    }
    return c.body(null, 204);
  });
  app.get(base, async (c) => {
    await ensureOrganizationMember(c.env, c.get('identity'), c.req.param('org'));
    const uploads = await all(
      c.env,
      "SELECT * FROM uploads WHERE user_id=? AND organization_id=? AND status='uploading' ORDER BY created_at DESC LIMIT 100",
      c.get('identity').userId,
      c.req.param('org'),
    );
    const folderPath = uploadFolderPaths(c.env, c.get('identity'));
    const visible = [];
    for (const u of uploads) {
      try {
        await owned(c.env, c.get('identity'), c.req.param('org'), u.id);
        visible.push({ ...dto(u), folderPath: await folderPath(u.folder_id) });
      } catch {}
    }
    return c.json({ uploads: visible });
  });
  app.post(base, async (c) => {
    const user = c.get('identity'),
      org = c.req.param('org');
    const role = await ensureOrganizationMember(c.env, user, org);
    const b = await c.req.json();
    if (
      typeof b.fileName !== 'string' ||
      !b.fileName.trim() ||
      b.fileName.length > 512 ||
      !Number.isSafeInteger(b.size) ||
      b.size < 0 ||
      b.size > 5 * 1024 ** 4 ||
      typeof b.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(b.fingerprint)
    )
      throw error(400, 'Invalid upload metadata');
    let folderId = b.folderId || organizationHomeFolderId(org);
    const replacement = !!b.documentId;
    let ownDocument = !replacement;
    if (replacement) {
      const d = await ensureDocumentAccess(c.env, user, b.documentId, 'write');
      if (d.organization_id !== org || d.is_deleted) throw error(404, 'Document not found');
      folderId = d.home_folder_id;
      ownDocument = d.created_by === user.userId;
    }
    const folder = await canWriteFolder(c.env, user, folderId);
    if (folder.organization_id !== org) throw error(403, 'Folder access denied');
    const resume = b.resumeExisting === true && !replacement;
    const match = [org, user.userId, folderId, b.fingerprint, b.size];
    const findPrevious = async () => {
      while (true) {
        const previous = await first(c.env, matchingFolderUpload, ...match);
        if (!previous) return;
        try {
          return await uploadStatus(c.env, previous);
        } catch (e) {
          if (!(e instanceof HTTPException) || e.status !== 410) throw e;
          await c.env.DB.prepare(
            "UPDATE uploads SET status='aborted' WHERE id=? AND status='uploading'",
          )
            .bind(previous.id)
            .run();
        }
      }
    };
    if (resume) {
      const previous = await findPrevious();
      if (previous) return c.json(previous);
    }
    const documentId = b.documentId || id('doc'),
      versionId = id('ver'),
      uploadId = id('upl'),
      key = `originals/${org}/${documentId}/${versionId}`;
    // Parts remain bounded in browser memory even for multi-terabyte objects.
    const partSize = Math.max(32 * 1024 ** 2, Math.ceil(b.size / 9999 / 1024 ** 2) * 1024 ** 2);
    const mimeType =
      typeof b.mimeType === 'string' && b.mimeType.length < 255
        ? b.mimeType
        : 'application/octet-stream';
    const providerId =
      b.size === 0
        ? 'empty'
        : b.size <= SINGLE_UPLOAD_BYTES
          ? 'single'
          : await s3(c.env).getMultipartUploadId(key, mimeType);
    if (b.size === 0)
      await c.env.FILES.put(key, new Uint8Array(), { httpMetadata: { contentType: mimeType } });
    const releaseUnused = async () => {
      if (!['empty', 'single'].includes(providerId))
        await s3(c.env).abortMultipartUpload(key, providerId);
      else if (providerId === 'empty') await c.env.FILES.delete(key);
    };
    let inserted: number;
    try {
      const fileName = b.fileName.trim();
      const dot = fileName.lastIndexOf('.');
      const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
      const extension = dot > 0 ? fileName.slice(dot) : '';
      // Choose and reserve the first available folder-local name in ONE SQLite write.
      // A preflight read followed by an insert would race when uploads start together.
      const reservation = c.env.DB.prepare(
        `WITH RECURSIVE occupied(name) AS (
          SELECT lower(name) FROM documents WHERE organization_id=? AND home_folder_id=? AND is_deleted=0 AND ?=0
          UNION
          SELECT lower(file_name) FROM uploads WHERE organization_id=? AND folder_id=? AND replacement=0 AND status='uploading' AND ?=0
        ), candidates(n,file_name) AS (
          SELECT 1,?
          UNION ALL
          SELECT n+1,? || ' (' || (n+1) || ')' || ? FROM candidates
          WHERE EXISTS(SELECT 1 FROM occupied WHERE name=lower(candidates.file_name))
        )
        INSERT INTO uploads(id,user_id,organization_id,document_id,version_id,storage_key,upload_id,file_name,mime_type,size,fingerprint,part_size,status,folder_id,replacement,created_at)
        SELECT ?,?,?,?,?,?,?,file_name,?,?,?,?,?,?,?,? FROM candidates
        WHERE lower(file_name) NOT IN (SELECT name FROM occupied)
          ${resume ? `AND NOT EXISTS (${matchingFolderUpload})` : ''}
        ORDER BY n LIMIT 1`,
      ).bind(
        org,
        folderId,
        replacement ? 1 : 0,
        org,
        folderId,
        replacement ? 1 : 0,
        fileName,
        stem,
        extension,
        uploadId,
        user.userId,
        org,
        documentId,
        versionId,
        key,
        providerId,
        mimeType,
        b.size,
        b.fingerprint,
        partSize,
        'uploading',
        folderId,
        replacement ? 1 : 0,
        Date.now(),
        ...(resume ? match : []),
      );
      inserted = (await reservation.run()).meta.changes;
    } catch (e) {
      await releaseUnused();
      throw e;
    }
    if (resume && inserted === 0) {
      await releaseUnused();
      const previous = await findPrevious();
      if (previous) return c.json(previous);
      throw error(503, 'Upload session changed. Please retry.');
    }
    if (
      b.share === true &&
      (ownDocument || ['owner', 'admin'].includes(role)) &&
      !user.serviceScope
    ) {
      await reserveUploadShare(c.env, uploadId);
    }
    return c.json(
      {
        session: await uploadDto(
          c.env,
          (await first(c.env, 'SELECT * FROM uploads WHERE id=?', uploadId))!,
        ),
      },
      201,
    );
  });
  app.get(`${base}/:upload`, async (c) => {
    const u = await owned(c.env, c.get('identity'), c.req.param('org'), c.req.param('upload'));
    return c.json(await uploadStatus(c.env, u));
  });
  app.put(`${base}/:upload/progress`, async (c) => {
    const u = await owned(c.env, c.get('identity'), c.req.param('org'), c.req.param('upload'));
    const b = await c.req.json();
    if (
      !Number.isSafeInteger(b.bytes) ||
      b.bytes < 0 ||
      b.bytes > u.size ||
      (b.interrupted !== undefined && typeof b.interrupted !== 'boolean')
    )
      throw error(400, 'Invalid upload progress');
    if (u.status === 'uploading')
      await c.env.DB.prepare(
        'UPDATE upload_shares SET bytes=?,updated_at=?,interrupted=? WHERE upload_id=?',
      )
        .bind(b.bytes, Date.now(), b.interrupted ? 1 : 0, u.id)
        .run();
    return c.body(null, 204);
  });
  app.post(`${base}/:upload/transfer-events`, bodyLimit({ maxSize: 1024 }), async (c) => {
    const u = await owned(c.env, c.get('identity'), c.req.param('org'), c.req.param('upload'));
    const {
      outcome,
      reason,
      partNumber,
      attempt,
      bytesUploaded,
      bytesConfirmed,
      partBytesUploaded,
      msSinceLastProgress,
      httpStatus,
    } = (await c.req.json().catch(() => null)) ?? {};
    const partCount = single(u) ? 1 : Math.ceil(u.size / u.part_size);
    if (
      !Number.isInteger(partNumber) ||
      partNumber < 1 ||
      partNumber > partCount ||
      !Number.isInteger(attempt) ||
      attempt < 1 ||
      attempt > 4 ||
      outcome !== (attempt < 4 ? 'retry' : 'failed') ||
      !['stall', 'http', 'network', 'timeout', 'aborted'].includes(reason) ||
      !Number.isSafeInteger(bytesUploaded) ||
      bytesUploaded < 0 ||
      bytesUploaded > u.size ||
      !Number.isSafeInteger(bytesConfirmed) ||
      bytesConfirmed < 0 ||
      !Number.isSafeInteger(partBytesUploaded) ||
      partBytesUploaded < 0 ||
      partBytesUploaded > Math.min(u.part_size, u.size - (partNumber - 1) * u.part_size) ||
      bytesConfirmed + partBytesUploaded > bytesUploaded ||
      !Number.isSafeInteger(msSinceLastProgress) ||
      msSinceLastProgress < 0 ||
      (reason === 'http'
        ? !Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599
        : httpStatus !== undefined)
    ) {
      throw error(400, 'Invalid upload transfer event');
    }
    // eslint-disable-next-line no-console -- Structured upload telemetry for Workers Logs.
    console.warn({
      event: 'upload_transfer',
      uploadSessionId: u.id,
      mode: single(u) ? 'single' : 'multipart',
      outcome,
      reason,
      partNumber,
      attempt,
      bytesUploaded,
      bytesConfirmed,
      partBytesUploaded,
      msSinceLastProgress,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });
    return c.body(null, 204);
  });
  app.post(`${base}/:upload/parts`, async (c) => {
    const u = await owned(c.env, c.get('identity'), c.req.param('org'), c.req.param('upload'));
    if (u.status !== 'uploading' || single(u))
      throw error(409, 'Multipart signing is unavailable for this upload');
    const { partNumbers } = await c.req.json();
    const count = Math.ceil(u.size / u.part_size);
    if (
      !Array.isArray(partNumbers) ||
      !partNumbers.length ||
      partNumbers.length > 8 ||
      partNumbers.some((n) => !Number.isInteger(n) || n < 1 || n > count)
    )
      throw error(400, 'Invalid part numbers');
    return c.json({
      parts: await Promise.all(
        partNumbers.map(async (n) => ({
          partNumber: n,
          url: await s3(c.env).getPresignedUrl('PUT', u.storage_key, 900, {
            uploadId: u.upload_id,
            partNumber: String(n),
          }),
        })),
      ),
    });
  });
  app.post(`${base}/complete`, async (c) => {
    const { uploadIds } = await c.req.json();
    if (
      !Array.isArray(uploadIds) ||
      !uploadIds.length ||
      uploadIds.length > 20 ||
      new Set(uploadIds).size !== uploadIds.length ||
      uploadIds.some((x) => typeof x !== 'string' || !x || x.length > 100)
    )
      throw error(400, 'Provide up to 20 unique upload IDs');
    const user = c.get('identity');
    const prepared = await Promise.all(
      uploadIds.map(async (uploadId: string) => {
        try {
          const u = await owned(c.env, user, c.req.param('org'), uploadId);
          return { uploadId, u, statements: await prepareCompletion(c.env, user, u) };
        } catch (e) {
          return {
            uploadId,
            status: e instanceof HTTPException ? e.status : 500,
            message:
              e instanceof HTTPException ? e.message : 'Upload completion failed; retry this file',
          };
        }
      }),
    );
    const accepted = prepared.filter((x) => x.u !== undefined);
    const statements = accepted.flatMap((x) => x.statements || []);
    if (statements.length) await c.env.DB.batch(statements);
    await dispatchVersionJobs(
      c.env,
      accepted.map((x) => x.u!.version_id),
    );
    const results = await Promise.all(
      prepared.map(async (item) =>
        item.u
          ? {
              uploadId: item.uploadId,
              status: 200,
              document: await formatDocument(
                c.env,
                (await getDocument(c.env, item.u.document_id))!,
              ),
            }
          : { uploadId: item.uploadId, status: item.status, message: item.message },
      ),
    );
    return c.json({ results });
  });
  app.post(`${base}/:upload/complete`, async (c) => {
    const user = c.get('identity'),
      u = await owned(c.env, user, c.req.param('org'), c.req.param('upload'));
    const { expectedEtag } = (await c.req.json().catch(() => null)) ?? {};
    if (
      expectedEtag !== undefined &&
      (typeof expectedEtag !== 'string' || !/^[a-f0-9]{32}(?:-[1-9]\d{0,4})?$/.test(expectedEtag))
    )
      throw error(400, 'Invalid upload ETag');
    const statements = await prepareCompletion(c.env, user, u, expectedEtag);
    if (statements.length) await c.env.DB.batch(statements);
    if (statements.length || !expectedEtag) await dispatchVersionJobs(c.env, [u.version_id]);
    return c.json({
      document: await formatDocument(c.env, (await getDocument(c.env, u.document_id))!),
    });
  });
  app.delete(`${base}/:upload`, async (c) => {
    const u = await owned(c.env, c.get('identity'), c.req.param('org'), c.req.param('upload'));
    if (u.status === 'complete') throw error(409, 'Upload already complete');
    if (!single(u)) await s3(c.env).abortMultipartUpload(u.storage_key, u.upload_id);
    else await c.env.FILES.delete(u.storage_key);
    await c.env.DB.prepare("UPDATE uploads SET status='aborted' WHERE id=?").bind(u.id).run();
    return c.body(null, 204);
  });
}
