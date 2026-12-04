import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { Miniflare } from 'miniflare';
import { Hono } from 'hono';
import { afterEach, expect, test, vi } from 'vitest';
import type { AppEnv, Env, Identity } from './types';
import { purgeExpiredTrash, registerDocumentRoutes } from './documents';

const mocks = vi.hoisted(() => ({ destroy: vi.fn() }));
vi.mock('@cloudflare/containers', () => ({ getContainer: () => ({ destroy: mocks.destroy }) }));
const instances: Miniflare[] = [];
afterEach(async () => {
  vi.clearAllMocks();
  for (const mf of instances.splice(0)) await mf.dispose();
});

test('raw HTML retains sandboxed download bytes and reports preview and integrity independently', async () => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: '2026-07-21',
    d1Databases: ['DB'],
    r2Buckets: ['FILES'],
  });
  instances.push(mf);
  const DB = await mf.getD1Database('DB');
  await DB.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  await DB.batch([
    DB.prepare(
      "INSERT INTO users(id,google_sub,email,name,created_at,updated_at) VALUES('u','sub','u@smol.ai','User',1,1)",
    ),
    DB.prepare("INSERT INTO organizations(id,name,created_at,updated_at) VALUES('o','Org',1,1)"),
    DB.prepare(
      "INSERT INTO organization_members(id,organization_id,user_id,role,created_at,updated_at) VALUES('m','o','u','owner',1,1)",
    ),
    DB.prepare(
      "INSERT INTO folders(id,organization_id,name,is_home,created_by,created_at,updated_at) VALUES('fld_home_o','o','Home',1,'u',1,1)",
    ),
    DB.prepare(
      "INSERT INTO documents(id,organization_id,created_by,name,mime_type,current_version_id,home_folder_id,created_at,updated_at) VALUES('d','o','u','Untrusted','text/html','v','fld_home_o',1,1)",
    ),
    DB.prepare(
      "INSERT INTO versions(id,document_id,storage_key,original_name,size,mime_type,created_by,created_at) VALUES('v','d','originals/v','untrusted.html',10,'text/html','u',1)",
    ),
  ]);
  const body = '<script>fetch("/api/users/me")</script>';
  const FILES = await mf.getR2Bucket('FILES');
  await FILES.put('originals/v', body);
  const env = {
    DB,
    FILES,
    R2_ENDPOINT: 'https://storage.example.com',
    R2_BUCKET: 'test',
    R2_ACCESS_KEY_ID: 'test-key',
    R2_SECRET_ACCESS_KEY: 'test-secret',
  } as unknown as Env;
  const identity: Identity = {
    userId: 'u',
    email: 'u@smol.ai',
    name: 'User',
    isOwner: false,
    organizations: [{ id: 'o', name: 'Org', role: 'owner' }],
    session: { id: 's', expiresAt: new Date(Date.now() + 3600000) },
  };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('identity', identity);
    await next();
  });
  registerDocumentRoutes(app);
  const response = await app.request('/api/organizations/o/documents/d/file', {}, env);
  expect(response.status).toBe(200);
  expect(response.headers.get('Content-Disposition')).toBe('attachment');
  expect(response.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'");
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(await response.text()).toBe(body);
  const download = await app.request('/api/organizations/o/documents/d/download', {}, env);
  expect(download.status).toBe(200);
  expect(download.headers.get('Location')).toBeNull();
  expect(download.headers.get('Content-Disposition')).toBe(
    "attachment; filename*=UTF-8''untrusted.html",
  );
  expect(download.headers.get('Cache-Control')).toBe('private, no-store, no-transform');
  expect(download.headers.get('Content-Security-Policy')).toBe("sandbox; default-src 'none'");
  expect(await download.text()).toBe(body);
  const versionDownload = await app.request(
    '/api/organizations/o/documents/d/versions/v/download',
    {},
    env,
  );
  expect(versionDownload.status).toBe(200);
  expect(versionDownload.headers.get('Location')).toBeNull();
  expect(versionDownload.headers.get('Content-Disposition')).toBe(
    "attachment; filename*=UTF-8''untrusted.html",
  );
  expect(await versionDownload.text()).toBe(body);
  expect(
    (
      await app.request(
        '/api/organizations/o/documents/d/versions/not-this-document/download',
        {},
        env,
      )
    ).status,
  ).toBe(404);
  expect((await app.request('/api/organizations/other/documents/d/download', {}, env)).status).toBe(
    404,
  );
  await DB.prepare("UPDATE versions SET size=? WHERE id='v'")
    .bind(32 * 1024 ** 2 + 1)
    .run();
  const current = '/api/organizations/o/documents/d/download';
  const pinned = '/api/organizations/o/documents/d/versions/v/download';
  const large = await app.request(current, {}, env);
  expect(large.status).toBe(302);
  expect(large.headers.get('Location')).toBe(pinned);
  const head = await app.request(pinned, { method: 'HEAD' }, env);
  expect(head.status).toBe(200);
  expect(head.headers.get('Accept-Ranges')).toBe('bytes');
  expect(head.headers.get('Content-Length')).toBe(String(body.length));
  expect(await head.text()).toBe('');
  const etag = head.headers.get('etag')!;
  expect(etag).toMatch(/^".+"$/);
  const ranged = async (range: string, ifRange?: string) =>
    app.request(
      pinned,
      {
        headers: { Range: range, ...(ifRange && { 'If-Range': ifRange }) },
      },
      env,
    );
  for (const [range, start, end] of [
    ['bytes=10-', 10, body.length - 1],
    ['bytes=-4', body.length - 4, body.length - 1],
    ['bytes=0-0', 0, 0],
    ['bytes=1-9999999999999', 1, body.length - 1],
  ] as const) {
    const part = await ranged(range, etag);
    expect(part.status).toBe(206);
    expect(part.headers.get('Content-Range')).toBe(`bytes ${start}-${end}/${body.length}`);
    expect(part.headers.get('Content-Length')).toBe(String(end - start + 1));
    expect(part.headers.get('ETag')).toBe(etag);
    expect(await part.text()).toBe(body.slice(start, end + 1));
  }
  const headSpy = vi.spyOn(FILES, 'head');
  const directChunk = await ranged('bytes=0-4');
  expect(directChunk.status).toBe(206);
  expect(directChunk.headers.get('Content-Range')).toBe(`bytes 0-4/${body.length}`);
  expect(await directChunk.text()).toBe(body.slice(0, 5));
  expect(headSpy).not.toHaveBeenCalled();
  headSpy.mockRestore();
  const pastEnd = await ranged(`bytes=${body.length}-`);
  expect(pastEnd.status).toBe(416);
  expect(pastEnd.headers.get('Content-Range')).toBe(`bytes */${body.length}`);
  expect(await pastEnd.text()).toBe('');
  const stale = await ranged('bytes=10-', '"old"');
  expect(stale.status).toBe(200);
  expect(await stale.text()).toBe(body);
  // An existing download must still point to the same bytes after the current version changes.
  await DB.prepare("UPDATE documents SET current_version_id=NULL WHERE id='d'").run();
  expect((await app.request(current, {}, env)).status).toBe(409);
  expect(await (await ranged('bytes=10-', etag)).text()).toBe(body.slice(10));
  await DB.prepare("UPDATE documents SET current_version_id='v' WHERE id='d'").run();
  await DB.prepare("UPDATE versions SET size=? WHERE id='v'").bind(body.length).run();
  const preview = async () => app.request('/api/organizations/o/documents/d/preview', {}, env);
  expect(await (await preview()).json()).toMatchObject({
    url: null,
    status: 'unavailable',
    integrityStatus: 'verifying',
    reason: 'No visual preview is available for this file.',
  });
  await DB.prepare("UPDATE versions SET sha256=?, processing_status='ready' WHERE id='v'")
    .bind('a'.repeat(64))
    .run();
  expect(await (await preview()).json()).toMatchObject({
    status: 'unavailable',
    integrityStatus: 'verified',
    sha256: 'a'.repeat(64),
  });
  await DB.batch([
    DB.prepare("UPDATE documents SET mime_type='image/png' WHERE id='d'"),
    DB.prepare(
      "UPDATE versions SET mime_type='image/png',sha256=NULL,processing_status='pending' WHERE id='v'",
    ),
    DB.prepare(
      "INSERT INTO jobs(id,version_id,kind,status,created_at,updated_at) VALUES('hash','v','hash','failed',1,1)",
    ),
  ]);
  expect(await (await preview()).json()).toMatchObject({
    status: 'pending',
    integrityStatus: 'failed',
    reason: null,
  });
  await DB.prepare("UPDATE documents SET is_deleted=1 WHERE id='d'").run();
  expect((await ranged('bytes=10-', etag)).status).toBe(404);
  expect((await app.request('/api/organizations/o/documents/d/download', {}, env)).status).toBe(
    404,
  );
  await DB.prepare("UPDATE documents SET is_deleted=0 WHERE id='d'").run();
  await DB.prepare(
    "DELETE FROM organization_members WHERE organization_id='o' AND user_id='u'",
  ).run();
  expect((await ranged('bytes=10-', etag)).status).toBe(403);
});

test('failed purge cancels processing before storage deletion and resumes without the retention delay', async () => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: '2026-07-21',
    d1Databases: ['DB'],
  });
  instances.push(mf);
  const DB = await mf.getD1Database('DB');
  await DB.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  await DB.batch([
    DB.prepare(
      "INSERT INTO users(id,google_sub,email,name,created_at,updated_at) VALUES('u','sub','u@smol.ai','User',1,1)",
    ),
    DB.prepare("INSERT INTO organizations(id,name,created_at,updated_at) VALUES('o','Org',1,1)"),
    DB.prepare(
      "INSERT INTO documents(id,organization_id,created_by,name,mime_type,created_at,updated_at,is_deleted,deleted_at) VALUES('d','o','u','Doc','text/plain',1,1,1,1)",
    ),
    DB.prepare(
      "INSERT INTO documents(id,organization_id,created_by,name,mime_type,created_at,updated_at) VALUES('active','o','u','Keep','text/plain',1,1)",
    ),
    DB.prepare(
      "INSERT INTO versions(id,document_id,storage_key,original_name,size,created_by,created_at) VALUES('v','d','originals/v','doc.txt',10,'u',1)",
    ),
    DB.prepare(
      "INSERT INTO jobs(id,version_id,kind,status,lease_token,generation,created_at,updated_at) VALUES('j','v','process','processing','lease',7,1,1)",
    ),
  ]);
  let fail = true;
  const deletion = vi.fn(async () => {
    expect(
      await DB.prepare('SELECT status,lease_token FROM jobs WHERE id=?').bind('j').first(),
    ).toEqual({ status: 'cancelled', lease_token: null });
    expect(mocks.destroy).toHaveBeenCalled();
    if (fail) throw new Error('temporary_storage_failure');
  });
  const env = {
    DB,
    PROCESSOR: {},
    FILES: { delete: deletion, list: async () => ({ objects: [], truncated: false }) },
    BACKUPS: { delete: vi.fn(), list: async () => ({ objects: [], truncated: false }) },
    INDEX: { deleteByIds: vi.fn() },
  } as unknown as Env;
  await expect(purgeExpiredTrash(env)).rejects.toThrow('temporary_storage_failure');
  expect(await DB.prepare('SELECT is_deleted FROM documents WHERE id=?').bind('d').first()).toEqual(
    { is_deleted: 2 },
  );
  await DB.prepare('UPDATE documents SET deleted_at=? WHERE id=?').bind(Date.now(), 'd').run();
  fail = false;
  await purgeExpiredTrash(env);
  expect(mocks.destroy).toHaveBeenCalledTimes(2);
  expect(await DB.prepare('SELECT id FROM documents WHERE id=?').bind('d').first()).toBeNull();
  expect(await DB.prepare('SELECT id FROM versions WHERE id=?').bind('v').first()).toBeNull();
  expect(await DB.prepare('SELECT id FROM jobs WHERE id=?').bind('j').first()).toBeNull();
  expect(await DB.prepare('SELECT id FROM documents WHERE id=?').bind('active').first()).toEqual({
    id: 'active',
  });
});

test('default delete preserves bytes and versions for restoration; permanent delete requires trash', async () => {
  const mf = new Miniflare({
    modules: true,
    script: 'export default {fetch(){return new Response("ok")}}',
    compatibilityDate: '2026-07-21',
    d1Databases: ['DB'],
  });
  instances.push(mf);
  const DB = await mf.getD1Database('DB');
  await DB.exec(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  await DB.batch([
    DB.prepare(
      "INSERT INTO users(id,google_sub,email,name,created_at,updated_at) VALUES('u','sub','u@smol.ai','User',1,1)",
    ),
    DB.prepare("INSERT INTO organizations(id,name,created_at,updated_at) VALUES('o','Org',1,1)"),
    DB.prepare(
      "INSERT INTO organization_members(id,organization_id,user_id,role,created_at,updated_at) VALUES('m','o','u','owner',1,1)",
    ),
    DB.prepare(
      "INSERT INTO folders(id,organization_id,name,is_home,created_by,created_at,updated_at) VALUES('fld_home_o','o','Home',1,'u',1,1)",
    ),
    DB.prepare(
      "INSERT INTO documents(id,organization_id,created_by,name,mime_type,current_version_id,home_folder_id,created_at,updated_at) VALUES('d','o','u','TEST ONLY','text/plain','v','fld_home_o',1,1)",
    ),
    DB.prepare(
      "INSERT INTO versions(id,document_id,storage_key,original_name,size,mime_type,created_by,created_at) VALUES('v','d','originals/v','test.txt',4,'text/plain','u',1)",
    ),
    DB.prepare(
      "INSERT INTO versions(id,document_id,storage_key,original_name,size,mime_type,created_by,created_at) VALUES('old','d','originals/old','test.txt',3,'text/plain','u',1)",
    ),
  ]);
  const filesDelete = vi.fn(),
    backupsDelete = vi.fn();
  const env = {
    DB,
    FILES: {
      delete: filesDelete,
      list: async () => ({ objects: [], truncated: false }),
      get: async () => ({ body: 'test', size: 4, uploaded: new Date(0), httpEtag: '"test"' }),
    },
    BACKUPS: { delete: backupsDelete, list: async () => ({ objects: [], truncated: false }) },
    INDEX: { deleteByIds: vi.fn() },
  } as unknown as Env;
  const identity: Identity = {
    userId: 'u',
    email: 'u@smol.ai',
    name: 'User',
    isOwner: false,
    organizations: [{ id: 'o', name: 'Org', role: 'owner' }],
    session: { id: 's', expiresAt: new Date(Date.now() + 3600000) },
  };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('identity', identity);
    await next();
  });
  registerDocumentRoutes(app);
  const base = '/api/organizations/o/documents';
  const request = async (path: string, method = 'GET') =>
    app.request(`${base}${path}`, { method }, env);
  expect((await request('/trash/d', 'DELETE')).status).toBe(409);
  expect(filesDelete).not.toHaveBeenCalled();
  expect((await request('/d', 'DELETE')).status).toBe(204);
  expect(
    await DB.prepare("SELECT is_deleted,deleted_by FROM documents WHERE id='d'").first(),
  ).toEqual({ is_deleted: 1, deleted_by: 'u' });
  expect(await DB.prepare("SELECT count(*) n FROM versions WHERE document_id='d'").first()).toEqual(
    { n: 2 },
  );
  expect(filesDelete).not.toHaveBeenCalled();
  expect(backupsDelete).not.toHaveBeenCalled();
  expect(await (await request('')).json()).toMatchObject({ documentsCount: 0 });
  expect(await (await request('/deleted')).json()).toMatchObject({ documentsCount: 1 });
  expect((await request('/d/download')).status).toBe(404);
  await purgeExpiredTrash(env);
  expect(filesDelete).not.toHaveBeenCalled();
  expect((await request('/d/restore', 'POST')).status).toBe(204);
  expect(
    await DB.prepare("SELECT is_deleted,deleted_at FROM documents WHERE id='d'").first(),
  ).toEqual({ is_deleted: 0, deleted_at: null });
  expect(await (await request('')).json()).toMatchObject({ documentsCount: 1 });
  expect(await (await request('/d/download')).text()).toBe('test');
  expect(await DB.prepare("SELECT count(*) n FROM versions WHERE document_id='d'").first()).toEqual(
    { n: 2 },
  );
  expect((await request('/d', 'DELETE')).status).toBe(204);
  expect((await request('/trash/d', 'DELETE')).status).toBe(204);
  expect(await DB.prepare("SELECT id FROM documents WHERE id='d'").first()).toBeNull();
  expect(await DB.prepare("SELECT count(*) n FROM versions WHERE document_id='d'").first()).toEqual(
    { n: 0 },
  );
  for (const key of ['originals/v', 'originals/old']) {
    expect(filesDelete).toHaveBeenCalledWith(key);
    expect(backupsDelete).toHaveBeenCalledWith(key);
  }
});
