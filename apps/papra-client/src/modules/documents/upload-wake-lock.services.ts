// A screen lock can disappear when the tab is hidden or the OS needs power.
// A denied request must never block the transfer.
export function keepUploadScreenAwake(onChange: (held: boolean) => void) {
  let pending = false;
  let stopped = false;
  let lock: WakeLockSentinel | undefined;

  function release() {
    const previous = lock;
    lock = undefined;
    onChange(false);
    if (previous) void previous.release().catch(() => {});
  }

  async function sync() {
    if (document.visibilityState !== 'visible') return release();
    if (stopped || pending || lock || !navigator.wakeLock) return;
    pending = true;
    try {
      const next = await navigator.wakeLock.request('screen');
      if (stopped || document.visibilityState !== 'visible') {
        await next.release();
        return;
      }
      if (next.released) return;
      lock = next;
      next.addEventListener(
        'release',
        () => {
          if (lock !== next) return;
          lock = undefined;
          onChange(false);
        },
        { once: true },
      );
      onChange(true);
    } catch {
      // The panel already shows the manual guidance when no lock is held.
    } finally {
      pending = false;
    }
  }

  document.addEventListener('visibilitychange', sync);
  void sync();
  return () => {
    stopped = true;
    document.removeEventListener('visibilitychange', sync);
    release();
  };
}
