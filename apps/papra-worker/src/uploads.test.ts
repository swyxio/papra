import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath, URL } from 'node:url';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { Miniflare } from 'miniflare';
import { afterEach, expect, test, vi } from 'vitest';
import type { AppEnv, Env, Identity } from './types';
import type * as JobModule from './jobs';
import { registerShareRoutes } from './shares';
import { reserveUploadShare, shareUrl } from './share-urls';
import { registerUploadRoutes } from './uploads';
import { registerProcessingRoutes } from './processing';
import { semanticSources } from './search';
import { keywordPredicate } from './keyword';
import { formatDocument } from './db';

vi.mock('@cloudflare/containers', () => ({ getContainer: vi.fn() }));
const mocks = vi.hoisted(() => ({
  parts: vi.fn(),
  complete: vi.fn(),
  enqueue: vi.fn(),
  abort: vi.fn(),
  multipart: vi.fn(async () => 'provider-upload'),
  sign: vi.fn(
    async (_method: string, key: string, _ttl: number, query: any) =>
      `https://r2.example/${key}?partNumber=${query?.partNumber}`,
  ),
}));
vi.mock('./storage', () => ({
  parts: mocks.parts,
  s3: () => ({
    getMultipartUploadId: mocks.multipart,
    getPresignedUrl: mocks.sign,
    completeMultipartUpload: mocks.complete,
    abortMultipartUpload: mocks.abort,
  }),
}));
vi.mock('./jobs', async (importOriginal) => ({
  ...(await importOriginal<typeof JobModule>()),
  dispatchVersionJobs: async (env: Env, versions: string[]) => {
    for (const v of versions) await mocks.enqueue(env, v);
  },
}));
const instances: Miniflare[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const instance of instances.splice(0)) await instance.dispose();
});
async function fixture() {
  const instance = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: '2026-07-21',
    d1Databases: ['DB'],
  });
  instances.push(instance);
  const DB = await instance.getD1Database('DB');
  await DB.exec(await readFile(fileURLToPath(new URL('../schema.sql', import.meta.url)), 'utf8'));
  for (const user of ['writer', 'other'])
    await DB.prepare(
      'INSERT INTO users(id,google_sub,email,email_verified,name,created_at,updated_at) VALUES(?,?,?,1,?,1,1)',
    )
      .bind(user, user, `${user}@ai.engineer`, user)
      .run();
  await DB.exec(
    "INSERT INTO organizations(id,name,created_at,updated_at) VALUES('org','Team',1,1); INSERT INTO organization_members VALUES('m','org','writer','member',1,1); INSERT INTO organization_members VALUES('m2','org','other','member',1,1); INSERT INTO folders VALUES('fld_home_org','org',NULL,'Home',1,0,'writer',1,1); INSERT INTO folders VALUES('private','org','fld_home_org','Private',0,1,'writer',1,1); INSERT INTO folder_acl VALUES('private','writer','writer');",
  );
  const objects = new Map<string, { size: number; etag?: string }>(),
    env = {
      DB,
      APP_URL: 'https://drive.example',
      AUTH_SECRET: 'x'.repeat(32),
      FILES: {
        head: async (key: string) => objects.get(key) || null,
        put: async (key: string) => objects.set(key, { size: 0 }),
        delete: async (key: string) => objects.delete(key),
      },
      INDEX: { query: vi.fn(async () => ({ matches: [] })) },
      AI: { run: vi.fn(async () => ({ data: [Array(768).fill(0)] })) },
    } as unknown as Env;
  const user: Identity = {
    userId: 'writer',
    email: 'writer@ai.engineer',
    name: 'Writer',
    isOwner: false,
    organizations: [{ id: 'org', name: 'Team', role: 'member' }],
    session: { id: 's', expiresAt: new Date(Date.now() + 3600000) },
  };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('identity', user);
    await next();
  });
  registerUploadRoutes(app);
  registerShareRoutes(app);
  registerProcessingRoutes(app);
  app.onError((e, c) =>
    c.json({ message: e.message }, e instanceof HTTPException ? e.status : 500),
  );
  const call = async (path: string, method = 'GET', body?: unknown) =>
    app.request(
      `/api/organizations/org/uploads${path}`,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      env,
    );
  return {
    DB,
    env,
    app,
    user,
    objects,
    call,
    folderUploads: async (folderId: string, organizationId = 'org') =>
      app.request(`/api/organizations/${organizationId}/folders/${folderId}/uploads`, {}, env),
    publicGet: async (token: string) => app.request(`/api/share-links/${token}/document`, {}, env),
    publicFile: async (token: string) =>
      app.request(`/api/share-links/${token}/document/file`, {}, env),
  };
}
test('folder retries share one upload, return R2 parts and retain the completed document', async () => {
  const f = await fixture();
  const firstPartSize = 32 * 1024 ** 2;
  const size = firstPartSize + 4;
  const body = { fileName: 'clip.mov', size, fingerprint: 'f'.repeat(64), resumeExisting: true };
  const firstEtag = 'a'.repeat(32);
  const lastEtag = 'b'.repeat(32);
  const expectedEtag = `${createHash('md5')
    .update(Buffer.from(firstEtag + lastEtag, 'hex'))
    .digest('hex')}-2`;
  mocks.parts.mockResolvedValue([{ partNumber: 1, etag: `"${firstEtag}"`, size: firstPartSize }]);
  const starts = await Promise.all([f.call('', 'POST', body), f.call('', 'POST', body)]);
  expect(starts.map((response) => response.status).sort()).toEqual([200, 201]);
  const payloads = await Promise.all(
    starts.map(async (response) => response.json<{ session: { id: string } }>()),
  );
  const session = payloads[0].session;
  expect(payloads[1].session).toMatchObject({ id: session.id, fileName: 'clip.mov' });
  const retry = await (await f.call('', 'POST', body)).json();
  expect(retry).toMatchObject({ session: { id: session.id }, parts: await mocks.parts() });
  mocks.parts.mockResolvedValue([
    { partNumber: 1, etag: firstEtag, size: firstPartSize },
    { partNumber: 2, etag: lastEtag, size: 4 },
  ]);
  mocks.complete.mockImplementationOnce(async (key) =>
    f.objects.set(key, { size, etag: expectedEtag }),
  );
  expect(
    (await f.call(`/${session.id}/complete`, 'POST', { expectedEtag: 'c'.repeat(32) + '-2' }))
      .status,
  ).toBe(409);
  expect(mocks.complete).not.toHaveBeenCalled();
  expect((await f.call(`/${session.id}/complete`, 'POST', { expectedEtag })).status).toBe(200);
  const completed = await (await f.call('', 'POST', body)).json<{ session: unknown }>();
  expect(completed.session).toMatchObject({
    id: session.id,
    status: 'complete',
    fileName: 'clip.mov',
  });
  expect((await f.call(`/${session.id}/complete`, 'POST', { expectedEtag })).status).toBe(200);
  expect(mocks.complete).toHaveBeenCalledTimes(1);
  expect(await f.DB.prepare('SELECT file_name FROM uploads').all()).toMatchObject({
    results: [{ file_name: 'clip.mov' }],
  });
  expect(await f.DB.prepare('SELECT name FROM documents').all()).toMatchObject({
    results: [{ name: 'clip.mov' }],
  });
});
test('upload owners can log validated browser transfer failures without logging extra payload fields', async () => {
  const f = await fixture();
  const response = await f.call('', 'POST', {
    fileName: 'private.mp4',
    folderId: 'private',
    fingerprint: 'a'.repeat(64),
    size: 100,
  });
  expect(response.status).toBe(201);
  const { session } = await response.json<{ session: { id: string } }>();
  const route = `/${session.id}/transfer-events`;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const event = {
    outcome: 'failed',
    reason: 'http',
    partNumber: 1,
    attempt: 4,
    bytesUploaded: 60,
    bytesConfirmed: 0,
    partBytesUploaded: 60,
    msSinceLastProgress: 243,
    httpStatus: 502,
  };
  f.user.userId = 'other';
  expect((await f.call(route, 'POST', event)).status).toBe(404);
  f.user.userId = 'writer';
  expect((await f.call(route, 'POST', { ...event, bytesUploaded: 101 })).status).toBe(400);
  expect((await f.call(route, 'POST', { ...event, attempt: 2 })).status).toBe(400);
  expect((await f.call(route, 'POST', { ...event, fileName: 'private.mp4' })).status).toBe(204);
  expect(warn.mock.calls).toEqual([
    [{ event: 'upload_transfer', uploadSessionId: session.id, mode: 'single', ...event }],
  ]);
});
test('folder members can see unfinished upload reports only in folders they can read', async () => {
  const f = await fixture();
  const begin = async (fileName: string, folderId: string, share: boolean) => {
    const response = await f.call('', 'POST', {
      fileName,
      folderId,
      share,
      fingerprint: 'a'.repeat(64),
      size: 10,
    });
    expect(response.status).toBe(201);
    const { session } = await response.json<{ session: { id: string } }>();
    return session.id;
  };
  const active = await begin('active.mov', 'fld_home_org', true);
  const unreported = await begin('unreported.mov', 'fld_home_org', false);
  const privateUpload = await begin('private.mov', 'private', true);
  expect((await f.call(`/${active}/progress`, 'PUT', { bytes: 6 })).status).toBe(204);
  expect((await f.call(`/${privateUpload}/progress`, 'PUT', { bytes: 4 })).status).toBe(204);

  f.user.userId = 'other';
  const result = await f.folderUploads('fld_home_org');
  expect(result.status).toBe(200);
  const payload = await result.json();
  expect(payload).toEqual({
    hasMore: false,
    uploads: expect.arrayContaining([
      {
        id: active,
        folderId: 'fld_home_org',
        folderPath: 'Home',
        canRemove: expect.any(Boolean),
        fileName: 'active.mov',
        size: 10,
        createdAt: expect.any(Number),
        uploader: 'writer',
        bytes: 6,
        updatedAt: expect.any(Number),
        interrupted: false,
      },
      {
        id: unreported,
        folderId: 'fld_home_org',
        folderPath: 'Home',
        canRemove: expect.any(Boolean),
        fileName: 'unreported.mov',
        size: 10,
        createdAt: expect.any(Number),
        uploader: 'writer',
        bytes: null,
        updatedAt: null,
        interrupted: false,
      },
    ]),
  });
  expect(JSON.stringify(payload)).not.toContain('private.mov');
  expect((await f.folderUploads('private')).status).toBe(404);
  await f.DB.prepare("INSERT INTO folder_acl VALUES('private','other','reader')").run();
  expect(await (await f.folderUploads('private')).json()).toMatchObject({
    uploads: [{ id: privateUpload, bytes: 4 }],
  });
  // Readable subfolders are included, labelled with their folder, and readers cannot remove them.
  expect(
    ((await (await f.folderUploads('fld_home_org')).json()) as { uploads: unknown[] }).uploads,
  ).toContainEqual(
    expect.objectContaining({ id: privateUpload, folderId: 'private', canRemove: false }),
  );
  const remove = async (id: string) =>
    f.app.request(
      `/api/organizations/org/folders/fld_home_org/uploads/${id}`,
      { method: 'DELETE' },
      f.env,
    );
  expect((await remove(privateUpload)).status).toBe(404);
  await f.DB.prepare("UPDATE uploads SET status='complete' WHERE id=?").bind(active).run();
  const ids = async () =>
    (
      (await (await f.folderUploads('fld_home_org')).json()) as { uploads: { id: string }[] }
    ).uploads
      .map((upload) => upload.id)
      .toSorted();
  expect(await ids()).toEqual([privateUpload, unreported].toSorted());
  expect((await remove(unreported)).status).toBe(204);
  expect(await ids()).toEqual([privateUpload]);
});

test('multipart sign/complete strictly validates owner, numbers and provider bytes; completion repairs lost response', async () => {
  const f = await fixture(),
    size = 32 * 1024 ** 2 + 7;
  const created = await f.call('', 'POST', {
    fileName: 'large.bin',
    size,
    mimeType: 'application/octet-stream',
    fingerprint: 'a'.repeat(64),
    folderId: 'private',
  });
  expect(created.status).toBe(201);
  const { session } = (await created.json()) as any;
  expect((await f.call(`/${session.id}/parts`, 'POST', { partNumbers: [0] })).status).toBe(400);
  mocks.parts.mockResolvedValue([{ partNumber: 1, etag: 'etag1', size: 32 * 1024 ** 2 }]);
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(409);
  expect(mocks.complete).not.toHaveBeenCalled();
  const row = await f.DB.prepare('SELECT * FROM uploads WHERE id=?').bind(session.id).first<any>();
  mocks.parts.mockResolvedValue([
    { partNumber: 1, etag: 'etag1', size: 32 * 1024 ** 2 },
    { partNumber: 2, etag: 'etag2', size: 7 },
  ]);
  mocks.complete.mockImplementation(async () => {
    f.objects.set(row.storage_key, { size });
    throw new Error('Lost completion response');
  });
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(200);
  expect(mocks.enqueue.mock.calls[0]?.[0] === f.env).toBe(true);
  expect(mocks.enqueue.mock.calls[0]?.[1]).toBe(session.versionId);
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(200);
  expect(mocks.complete).toHaveBeenCalledTimes(1);
  f.user.userId = 'other';
  expect((await f.call(`/${session.id}`)).status).toBe(404);
});
test('zero byte files and replacements preserve permanent links and immutable versions', async () => {
  const f = await fixture();
  const create = async (documentId?: string) => {
    const res = await f.call('', 'POST', {
      fileName: 'empty.txt',
      size: 0,
      mimeType: 'text/plain',
      fingerprint: 'b'.repeat(64),
      documentId,
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as any).session;
  };
  const original = await create();
  expect((await f.call(`/${original.id}/complete`, 'POST', {})).status).toBe(200);
  const replacement = await create(original.documentId);
  expect(replacement.documentId).toBe(original.documentId);
  expect(replacement.versionId).not.toBe(original.versionId);
  expect((await f.call(`/${replacement.id}/complete`, 'POST', {})).status).toBe(200);
  const doc = await f.DB.prepare('SELECT * FROM documents').first<any>();
  expect(doc.current_version_id).toBe(replacement.versionId);
  expect((await f.DB.prepare('SELECT * FROM versions').all()).results).toHaveLength(2);
  // A replay of the previous accepted upload must not revert a newer version.
  await f.call(`/${original.id}/complete`, 'POST', {});
  expect(
    (await f.DB.prepare('SELECT current_version_id FROM documents').first<any>())
      .current_version_id,
  ).toBe(replacement.versionId);
});
test('semantic query never sends inaccessible namespace and excludes stale versions before model context', async () => {
  const f = await fixture();
  f.user.userId = 'other';
  await semanticSources(f.env, f.user, 'org', 'secret');
  expect(f.env.INDEX.query).toHaveBeenCalledTimes(1);
  expect(f.env.INDEX.query).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ namespace: 'fld_home_org' }),
  );
  await f.DB.exec(
    "INSERT INTO documents(id,organization_id,created_by,name,mime_type,home_folder_id,current_version_id,created_at,updated_at) VALUES('d','org','writer','Secret','text/plain','private','v',1,1); INSERT INTO versions(id,document_id,storage_key,original_name,size,created_by,created_at) VALUES('v','d','key','secret',1,'writer',1); INSERT INTO chunks VALUES('c','d','v','org','Secret text',0);",
  );
  (f.env.INDEX.query as any).mockResolvedValue({ matches: [{ id: 'c', score: 1 }] });
  expect(await semanticSources(f.env, f.user, 'org', 'secret')).toEqual([]);
  f.user.userId = 'writer';
  expect(await semanticSources(f.env, f.user, 'org', 'secret')).toHaveLength(1);
  await f.DB.prepare("UPDATE documents SET current_version_id='new' WHERE id='d'").run();
  expect(await semanticSources(f.env, f.user, 'org', 'secret')).toEqual([]);
});

test('parallel same-folder uploads get distinct suffixes while other folders keep the original name', async () => {
  const f = await fixture();
  const create = async (fileName: string, options: Record<string, string> = {}) => {
    const response = await f.call('', 'POST', {
      fileName,
      size: 0,
      fingerprint: 'c'.repeat(64),
      ...options,
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as any).session;
  };
  const original = await create('Contract.pdf');
  const concurrent = await Promise.all(
    Array.from({ length: 10 }, async () => create('Contract.pdf')),
  );
  expect(new Set(concurrent.map((u) => u.fileName))).toEqual(
    new Set(Array.from({ length: 10 }, (_, i) => `Contract (${i + 2}).pdf`)),
  );
  expect(new Set(concurrent.map((u) => u.documentId)).size).toBe(10);
  const otherFolder = await create('Contract.pdf', { folderId: 'private' });
  expect(otherFolder.fileName).toBe('Contract.pdf');
  expect(otherFolder.folderId).toBe('private');
  await f.call(`/${original.id}/complete`, 'POST', {});
  expect((await create('CONTRACT.PDF')).fileName).toBe('CONTRACT (12).PDF');
  const replacement = await create('Contract.pdf', { documentId: original.documentId });
  expect(replacement.fileName).toBe('Contract.pdf');
  expect(replacement.documentId).toBe(original.documentId);
  expect(replacement.versionId).not.toBe(original.versionId);
  await f.call(`/${replacement.id}/complete`, 'POST', {});
  expect(
    (
      await f.DB.prepare('SELECT current_version_id FROM documents WHERE id=?')
        .bind(original.documentId)
        .first<any>()
    ).current_version_id,
  ).toBe(replacement.versionId);
});
test('folder naming reuses free suffixes, preserves extensions and ignores trash/aborted reservations', async () => {
  const f = await fixture();
  const create = async (fileName: string) => {
    const response = await f.call('', 'POST', { fileName, size: 0, fingerprint: 'c'.repeat(64) });
    expect(response.status).toBe(201);
    return ((await response.json()) as any).session;
  };
  const original = await create('archive.tar.gz');
  const second = await create('archive.tar.gz');
  expect(second.fileName).toBe('archive.tar (2).gz');
  expect((await create('archive.tar.gz')).fileName).toBe('archive.tar (3).gz');
  await f.call(`/${second.id}`, 'DELETE');
  expect((await create('archive.tar.gz')).fileName).toBe('archive.tar (2).gz');
  await f.call(`/${original.id}/complete`, 'POST', {});
  await f.DB.prepare('UPDATE documents SET is_deleted=1 WHERE id=?')
    .bind(original.documentId)
    .run();
  expect((await create('archive.tar.gz')).fileName).toBe('archive.tar.gz');
  await create('.env');
  expect((await create('.env')).fileName).toBe('.env (2)');
  await create('README');
  expect((await create('README')).fileName).toBe('README (2)');
});
test('upload and replacement Activity records survive accepted-response replays without duplicates', async () => {
  const f = await fixture();
  const create = async (documentId?: string) =>
    (
      (await (
        await f.call('', 'POST', {
          fileName: 'history.pdf',
          size: 0,
          fingerprint: 'd'.repeat(64),
          documentId,
        })
      ).json()) as any
    ).session;
  const original = await create();
  await f.call(`/${original.id}/complete`, 'POST', {});
  await f.call(`/${original.id}/complete`, 'POST', {});
  const replacement = await create(original.documentId);
  await f.call(`/${replacement.id}/complete`, 'POST', {});
  await f.call(`/${replacement.id}/complete`, 'POST', {});
  expect(
    (
      await f.DB.prepare('SELECT event FROM document_activity ORDER BY created_at').all()
    ).results.map((r) => r.event),
  ).toEqual(['uploaded', 'replaced']);
});
test('property values and selected labels are visible and searchable without wildcard or numeric coercion surprises', async () => {
  const f = await fixture();
  await f.DB.exec(
    "INSERT INTO documents(id,organization_id,created_by,name,mime_type,home_folder_id,created_at,updated_at) VALUES('metadata','org','writer','Contract','text/plain','fld_home_org',1,1); INSERT INTO custom_properties(id,organization_id,name,type,options,created_at,updated_at) VALUES('status','org','Status','select','[{\"id\":\"approved\",\"name\":\"Approved\"}]',1,1),('budget','org','Budget','number',NULL,1,1),('text','org','Project','text',NULL,1,1); INSERT INTO document_custom_properties VALUES('metadata','status','\"approved\"'),('metadata','budget','1200'),('metadata','text','\"100% delivered\"');",
  );
  const results = async (query: string) => {
    const predicate = keywordPredicate(query);
    return (
      await f.DB.prepare(`SELECT d.id FROM documents d WHERE ${predicate.sql}`)
        .bind(...predicate.bindings)
        .all()
    ).results;
  };
  expect(await results('Approved')).toEqual([{ id: 'metadata' }]);
  expect(await results('property.status:Approved')).toEqual([{ id: 'metadata' }]);
  expect(await results('property.budget:>1000')).toEqual([{ id: 'metadata' }]);
  expect(await results('property.text:>1000')).toEqual([]);
  expect(await results('property.status:Declined')).toEqual([]);
  expect(await results('"100%"')).toEqual([{ id: 'metadata' }]);
  expect(await results('"100_"')).toEqual([]);
  const formatted = await formatDocument(
    f.env,
    (await f.DB.prepare("SELECT * FROM documents WHERE id='metadata'").first())!,
  );
  expect(formatted.customProperties.find((p: any) => p.key === 'status')?.value).toEqual({
    optionId: 'approved',
    name: 'Approved',
  });
});

test('small uploads sign one immutable PUT, recover stored bytes and do not create multipart uploads', async () => {
  const f = await fixture();
  const response = await f.call('', 'POST', {
    fileName: 'small.md',
    size: 12,
    mimeType: 'text/markdown',
    fingerprint: 'e'.repeat(64),
  });
  const { session } = (await response.json()) as any;
  expect(session.mode).toBe('single');
  expect(session.uploadUrl).toContain('r2.example');
  expect(session.uploadHeaders).toEqual({ 'If-None-Match': '*', 'Content-Type': 'text/markdown' });
  expect(mocks.multipart).not.toHaveBeenCalled();
  expect(mocks.sign).toHaveBeenCalledWith(
    'PUT',
    expect.any(String),
    900,
    undefined,
    session.uploadHeaders,
  );
  expect((await f.call(`/${session.id}/parts`, 'POST', { partNumbers: [1] })).status).toBe(409);
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(409);
  const u = await f.DB.prepare('SELECT storage_key FROM uploads WHERE id=?')
    .bind(session.id)
    .first<any>();
  f.objects.set(u.storage_key, { size: 13 });
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(409);
  f.objects.set(u.storage_key, { size: 12 });
  expect(((await (await f.call(`/${session.id}`)).json()) as any).session.status).toBe('stored');
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(200);
  expect(mocks.complete).not.toHaveBeenCalled();
  expect((await f.DB.prepare('SELECT kind FROM jobs ORDER BY kind').all()).results).toEqual([
    { kind: 'backup' },
    { kind: 'hash' },
    { kind: 'process' },
  ]);
});
test('batch completion isolates unauthorized/incomplete files and replay never changes generations or activity', async () => {
  const f = await fixture();
  const create = async (name: string, size = 0) =>
    (
      (await (
        await f.call('', 'POST', { fileName: name, size, fingerprint: 'f'.repeat(64) })
      ).json()) as any
    ).session;
  const first = await create('one.txt'),
    second = await create('two.txt'),
    pending = await create('pending.txt', 8);
  f.user.userId = 'other';
  const hidden = await create('hidden.txt');
  f.user.userId = 'writer';
  const ids = [first.id, second.id, pending.id, hidden.id];
  const completed = await f.call('/complete', 'POST', { uploadIds: ids });
  expect(completed.status).toBe(200);
  expect(((await completed.json()) as any).results.map((x: any) => x.status)).toEqual([
    200, 200, 409, 404,
  ]);
  await f.call('/complete', 'POST', { uploadIds: ids });
  expect((await f.DB.prepare('SELECT count(*) n FROM versions').first<any>()).n).toBe(2);
  expect((await f.DB.prepare('SELECT count(*) n FROM document_activity').first<any>()).n).toBe(2);
  expect(
    (await f.DB.prepare('SELECT count(*) n FROM jobs WHERE generation=0').first<any>()).n,
  ).toBe(6);
  expect((await f.call('/complete', 'POST', { uploadIds: [first.id, first.id] })).status).toBe(400);
  expect(
    (
      await f.call('/complete', 'POST', {
        uploadIds: Array.from({ length: 21 }, (_, i) => 'u' + i),
      })
    ).status,
  ).toBe(400);
});
test('processing readback enforces restricted-folder and service-token scope in a batch', async () => {
  const f = await fixture();
  const res = await f.call('', 'POST', {
    fileName: 'scoped.txt',
    size: 0,
    fingerprint: '1'.repeat(64),
    folderId: 'private',
  });
  const { session } = (await res.json()) as any;
  await f.call(`/${session.id}/complete`, 'POST', {});
  // Reuse the registered routes through the fixture request prefix.
  const path = '/../documents/processing';
  f.user.userId = 'other';
  const inaccessible = await f.call(path, 'POST', { documentIds: [session.documentId] });
  expect(((await inaccessible.json()) as any).results[0]).toMatchObject({ status: 404 });
  f.user.userId = 'writer';
  const accessible = await f.call(path, 'POST', { documentIds: [session.documentId] });
  expect(((await accessible.json()) as any).results[0]).toMatchObject({
    status: 200,
    uploaded: true,
    backup: 'pending',
  });
});

test('transcript retry preserves completed chunks, respects the budget reset and only dispatches failed work once', async () => {
  const f = await fixture();
  const created = await f.call('', 'POST', {
    fileName: 'track.wav',
    mimeType: 'audio/wav',
    size: 0,
    fingerprint: '1'.repeat(64),
    folderId: 'private',
  });
  const { session } = (await created.json()) as {
    session: { id: string; documentId: string; versionId: string };
  };
  await f.call(`/${session.id}/complete`, 'POST', {});
  const v = session.versionId;
  const doc = `/../documents/${session.documentId}`;
  const retry = `${doc}/versions/${v}/transcript/retry`;
  const sendBatch = vi.fn(async () => {});
  f.env.SEARCH_JOBS = { sendBatch } as unknown as Queue;
  f.env.JOBS = { sendBatch } as unknown as Queue;
  await f.DB.batch([
    f.DB.prepare(
      "UPDATE jobs SET status='done',generation=2 WHERE version_id=? AND kind='process'",
    ).bind(v),
    f.DB.prepare("UPDATE versions SET processing_status='ready' WHERE id=?").bind(v),
    ...Array.from({ length: 26 }, (_, i) =>
      f.DB.prepare(
        'INSERT INTO jobs(id,version_id,kind,status,attempts,error,created_at,updated_at) VALUES(?,?,?,?,3,?,1,?)',
      ).bind(
        'chunk' + i,
        v,
        'transcribe:2:' + i,
        i < 20 ? 'done' : 'failed',
        i < 20 ? null : 'daily_transcription_budget_exhausted',
        Date.now(),
      ),
    ),
    ...['transcribe:1:0', 'vision:2:0'].map((kind) =>
      f.DB.prepare(
        "INSERT INTO jobs(id,version_id,kind,status,created_at,updated_at) VALUES(?,?,?,'failed',1,1)",
      ).bind(kind, v, kind),
    ),
  ]);
  expect(await (await f.call(doc + '/processing')).json()).toMatchObject({
    canRetryTranscription: true,
    transcription: { completed: 20, failed: 6, budgetLimited: true },
  });

  expect((await f.call(doc + '/versions/replaced/transcript/retry', 'POST')).status).toBe(409);
  await f.DB.prepare("INSERT INTO folder_acl VALUES('private','other','reader')").run();
  f.user.userId = 'other';
  expect(await (await f.call(doc + '/processing')).json()).toMatchObject({
    canRetryTranscription: false,
  });
  expect((await f.call(retry, 'POST')).status).toBe(404);
  expect(sendBatch).not.toHaveBeenCalled();
  f.user.userId = 'writer';
  expect(await (await f.call(retry, 'POST')).json()).toEqual({ queued: 6 });
  expect(await (await f.call(doc + '/processing')).json()).toMatchObject({
    transcription: {
      status: 'transcribing',
      completed: 20,
      failed: 0,
      resumesAt: expect.any(String),
    },
  });
  expect(sendBatch).not.toHaveBeenCalled();
  // Simulate a legacy failure from a previous budget window to exercise immediate retries too.
  await f.DB.prepare(
    "UPDATE jobs SET status='failed',updated_at=1 WHERE error='daily_transcription_budget_exhausted'",
  ).run();
  await f.DB.prepare("UPDATE jobs SET status='failed' WHERE version_id=? AND kind='process'")
    .bind(v)
    .run();
  expect((await f.call(retry + '?stage=invalid', 'POST')).status).toBe(400);
  expect(await (await f.call(retry + '?stage=preparation', 'POST')).json()).toEqual({ queued: 0 });
  const concurrent = await Promise.all([f.call(retry, 'POST'), f.call(retry, 'POST')]);
  expect(await Promise.all(concurrent.map(async (r) => r.json()))).toEqual(
    expect.arrayContaining([{ queued: 6 }, { queued: 0 }]),
  );
  expect(sendBatch).toHaveBeenCalledTimes(1);
  expect(sendBatch).toHaveBeenCalledWith(
    Array.from({ length: 6 }, (_, i) => ({ body: { jobId: 'chunk' + (i + 20), generation: 0 } })),
  );
  expect(await (await f.call(doc + '/processing')).json()).toMatchObject({
    transcription: { status: 'transcribing', completed: 20, failed: 0, total: 26 },
  });
  expect(
    await f.DB.prepare(
      "SELECT count(*) AS n FROM jobs WHERE id LIKE 'chunk%' AND status='done' AND attempts=3",
    ).first('n'),
  ).toBe(20);
  expect(
    await f.DB.prepare("SELECT count(*) AS n FROM jobs WHERE status='failed'").first('n'),
  ).toBe(3);
  expect(
    await f.DB.prepare('SELECT processing_status FROM versions WHERE id=?')
      .bind(v)
      .first('processing_status'),
  ).toBe('processing');

  await f.DB.prepare("DELETE FROM jobs WHERE version_id=? AND kind LIKE 'transcribe:%'")
    .bind(v)
    .run();
  await f.DB.prepare("UPDATE jobs SET status='failed' WHERE version_id=? AND kind='process'")
    .bind(v)
    .run();
  expect(await (await f.call(retry, 'POST')).json()).toEqual({ queued: 0 });
  expect(await (await f.call(retry + '?stage=preparation', 'POST')).json()).toEqual({ queued: 1 });
  expect(
    await f.DB.prepare("SELECT generation,status FROM jobs WHERE version_id=? AND kind='process'")
      .bind(v)
      .first(),
  ).toEqual({ generation: 2, status: 'pending' });
});

test('reserved short ID exposes progress before bytes arrive, activates atomically and survives rename', async () => {
  const f = await fixture();
  await f.DB.prepare("UPDATE organization_members SET role='admin' WHERE user_id='writer'").run();
  const response = await f.call('', 'POST', {
    fileName: 'Résumé Contract.pdf',
    size: 10,
    mimeType: 'application/pdf',
    fingerprint: '7'.repeat(64),
    share: true,
  });
  expect(response.status).toBe(201);
  const { session } = (await response.json()) as any;
  const token = new URL(session.shareUrl).pathname.split('/')[2];
  expect(token).toMatch(/^[A-Za-z0-9_-]{16}$/);
  expect(session.shareUrl).toBe(`https://drive.example/s/${token}/resume-contract`);
  expect((await f.publicGet(token)).status).toBe(200);
  expect((await f.publicFile(token)).status).toBe(404);
  expect(await (await f.publicGet(token)).json()).toMatchObject({
    document: { upload: { bytes: 0, total: 10 } },
  });
  expect((await f.call(`/${session.id}/progress`, 'PUT', { bytes: 6 })).status).toBe(204);
  expect(await (await f.publicGet(token)).json()).toMatchObject({
    document: { upload: { bytes: 6, total: 10, interrupted: false } },
  });
  expect((await f.call(`/${session.id}/progress`, 'PUT', { bytes: 11 })).status).toBe(400);
  f.user.userId = 'other';
  expect((await f.call(`/${session.id}/progress`, 'PUT', { bytes: 9 })).status).toBe(404);
  f.user.userId = 'writer';
  const row = await f.DB.prepare('SELECT * FROM uploads WHERE id=?').bind(session.id).first<any>();
  f.objects.set(row.storage_key, { size: 10 });
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(200);
  expect(await f.DB.prepare('SELECT id,token FROM share_links').first<any>()).toEqual({
    id: token,
    token,
  });
  const shared = (await (await f.publicGet(token)).json()) as any;
  expect(shared.document.upload).toBeUndefined();
  expect(shared.document.uploadedBy).toBeUndefined();
  expect(shared.document.modifiedBy).toBeUndefined();
  expect(JSON.stringify(shared)).not.toContain('@ai.engineer');
  await f.DB.prepare('UPDATE documents SET name=? WHERE id=?')
    .bind('Renamed.pdf', session.documentId)
    .run();
  expect(await (await f.publicGet(token)).json()).toMatchObject({
    document: { name: 'Renamed.pdf' },
  });
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(200);
  expect((await f.DB.prepare('SELECT count(*) n FROM share_links').first<any>()).n).toBe(1);
});
test('pending delegation respects member uploads and account revocation and aborted links are unavailable', async () => {
  const f = await fixture();
  await f.DB.prepare("UPDATE organization_members SET role='admin' WHERE user_id='writer'").run();
  const { session } = (await (
    await f.call('', 'POST', {
      fileName: 'pending.txt',
      size: 9,
      fingerprint: '8'.repeat(64),
      share: true,
    })
  ).json()) as any;
  const token = new URL(session.shareUrl).pathname.split('/')[2];
  await f.call(`/${session.id}/progress`, 'PUT', { bytes: 4, interrupted: true });
  expect(await (await f.publicGet(token)).json()).toMatchObject({
    document: { upload: { interrupted: true } },
  });
  await f.DB.prepare("UPDATE organization_members SET role='member' WHERE user_id='writer'").run();
  expect((await f.publicGet(token)).status).toBe(200);
  await f.DB.prepare("UPDATE users SET disabled_at=1 WHERE id='writer'").run();
  expect((await f.publicGet(token)).status).toBe(410);
  await f.DB.prepare("UPDATE users SET disabled_at=NULL WHERE id='writer'").run();
  const ordinary = (await (
    await f.call('', 'POST', {
      fileName: 'ordinary.txt',
      size: 3,
      fingerprint: '9'.repeat(64),
      share: true,
    })
  ).json()) as any;
  expect(ordinary.session.shareUrl).toContain('/s/');
  await f.DB.prepare("UPDATE organization_members SET role='admin' WHERE user_id='writer'").run();
  await f.call(`/${session.id}`, 'DELETE');
  expect((await f.publicGet(token)).status).toBe(410);
});
test('ID collisions retry with a longer ID, and slug spelling never contributes identity', async () => {
  const f = await fixture();
  const a = (await (
    await f.call('', 'POST', { fileName: 'a.txt', size: 1, fingerprint: 'a'.repeat(64) })
  ).json()) as any;
  const b = (await (
    await f.call('', 'POST', { fileName: 'b.txt', size: 1, fingerprint: 'b'.repeat(64) })
  ).json()) as any;
  const random = vi.spyOn(crypto, 'getRandomValues').mockImplementation((array: any) => {
    array.fill(0);
    return array;
  });
  try {
    const first = await reserveUploadShare(f.env, a.session.id);
    const second = await reserveUploadShare(f.env, b.session.id);
    expect(first).toHaveLength(16);
    expect(second).toHaveLength(20);
    expect(await reserveUploadShare(f.env, b.session.id)).toBe(second);
    expect(shareUrl(f.env, first, 'Different title.pdf').split('/')[4]).toBe(first);
  } finally {
    random.mockRestore();
  }
});

test('member upload links stay scoped to original uploader across replacement versions', async () => {
  const f = await fixture();
  const { session } = (await (
    await f.call('', 'POST', {
      fileName: 'own.txt',
      size: 0,
      fingerprint: 'c'.repeat(64),
      share: true,
    })
  ).json()) as any;
  expect(session.shareUrl).toContain('/s/');
  expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(200);
  f.user.userId = 'other';
  const replacement = (await (
    await f.call('', 'POST', {
      fileName: 'replacement.txt',
      size: 0,
      fingerprint: 'd'.repeat(64),
      documentId: session.documentId,
      share: true,
    })
  ).json()) as any;
  expect(replacement.session.shareUrl).toBeUndefined();
});

test('classifies AppleDouble sidecars by bytes and keeps ordinary media with a dot-underscore name', async () => {
  const f = await fixture();
  const header = new DataView(new ArrayBuffer(26));
  header.setUint32(0, 0x00051607);
  header.setUint32(4, 0x00020000);
  header.setUint16(24, 1);
  const range = vi.fn(async () => new Response(header.buffer));
  Object.assign(f.env.FILES, { get: range });
  for (const [name, entries, expected, fingerprint] of [
    ['._capture.mov', 1, 'application/applefile', 'a'],
    ['._actual.mov', 8, 'video/quicktime', 'b'],
    ['normal.mov', 1, 'video/quicktime', 'c'],
  ] as const) {
    header.setUint16(24, entries);
    const start = await f.call('', 'POST', {
      fileName: name,
      size: 64,
      mimeType: 'video/quicktime',
      fingerprint: fingerprint.repeat(64),
    });
    const { session } = (await start.json()) as any;
    const obj = await f.DB.prepare('SELECT storage_key FROM uploads WHERE id=?')
      .bind(session.id)
      .first<any>();
    f.objects.set(obj.storage_key, { size: 64 });
    expect((await f.call(`/${session.id}/complete`, 'POST', {})).status).toBe(200);
    expect(
      await f.DB.prepare(
        'SELECT d.mime_type AS doc,v.mime_type AS ver FROM documents d JOIN versions v ON d.current_version_id=v.id WHERE d.id=?',
      )
        .bind(session.documentId)
        .first(),
    ).toEqual({ doc: expected, ver: expected });
  }
  expect(range).toHaveBeenCalledTimes(2);
  expect(range).toHaveBeenCalledWith(expect.any(String), { range: { offset: 0, length: 26 } });
});
