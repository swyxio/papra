import { afterEach, expect, test, vi } from 'vitest';
import { keepUploadScreenAwake } from './upload-wake-lock.services';

afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const request = vi.fn(async () =>
    Object.assign(new EventTarget(), {
      released: false,
      release: vi.fn(async () => {}),
    }),
  );
  const changed = vi.fn();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('navigator', { wakeLock: { request } });
  const visibility = (state: string) => {
    doc.visibilityState = state;
    doc.dispatchEvent(new Event('visibilitychange'));
  };
  return { request, changed, visibility };
}

test('one lock while visible, reacquired on return and released when the queue finishes', async () => {
  const { request, changed, visibility } = fixture();
  const stop = keepUploadScreenAwake(changed);
  const first = await request.mock.results[0].value;
  expect(changed).toHaveBeenLastCalledWith(true);
  visibility('visible');
  expect(request).toHaveBeenCalledTimes(1);
  visibility('hidden');
  expect(first.release).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenLastCalledWith(false);
  visibility('visible');
  const second = await request.mock.results[1].value;
  first.dispatchEvent(new Event('release'));
  expect(changed).toHaveBeenLastCalledWith(true);
  stop();
  expect(second.release).toHaveBeenCalledOnce();
  visibility('visible');
  expect(request).toHaveBeenCalledTimes(2);
});

test('a late lock is released even if the upload already finished', async () => {
  const { request, changed } = fixture();
  keepUploadScreenAwake(changed)();
  const late = await request.mock.results[0].value;
  expect(late.release).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalledWith(true);
});

test('denial or an OS release does not cause a request loop', async () => {
  const { request, changed, visibility } = fixture();
  request.mockRejectedValueOnce(new Error('Low power'));
  const stop = keepUploadScreenAwake(changed);
  await Promise.resolve();
  expect(changed).not.toHaveBeenCalledWith(true);
  visibility('hidden');
  visibility('visible');
  const held = await request.mock.results[1].value;
  held.dispatchEvent(new Event('release'));
  expect(changed).toHaveBeenLastCalledWith(false);
  expect(request).toHaveBeenCalledTimes(2);
  stop();
});
