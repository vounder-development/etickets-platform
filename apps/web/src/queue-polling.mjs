const maximumTimer = 2_147_483_647;

export function queuePollDelay(interval, random = Math.random()) {
  const base = Number.isFinite(interval) && interval >= 1000 ? interval : 5000;
  return base + Math.floor(base * .2 * random);
}

export function queueRetryDelay(failures, retryAfter, random = Math.random()) {
  const backoff = Math.min(60_000, 3000 * 2 ** (failures - 1));
  return Math.max(backoff, retryAfter ?? 0) + Math.floor(backoff * .2 * random);
}

export function queueRetryDeadline(eventId) {
  const key = `eps:queue-retry-at:${eventId}`;

  function read() {
    try {
      const deadline = Number(window.localStorage.getItem(key));
      return Number.isSafeInteger(deadline) && deadline > Date.now() ? deadline : 0;
    } catch { return 0; }
  }

  function record(deadline) {
    try { window.localStorage.setItem(key, String(Math.max(read(), deadline))); }
    catch { /* The current tab still keeps its own retry deadline. */ }
  }

  return { read, record };
}

export async function waitForQueueRequest(nextTime, signal) {
  while (!signal.aborted) {
    const delay = nextTime() - Date.now();
    if (delay <= 0) return;
    await new Promise(resolve => {
      const timeout = window.setTimeout(complete, Math.min(delay, maximumTimer));
      function complete() {
        window.clearTimeout(timeout);
        signal.removeEventListener("abort", complete);
        resolve();
      }
      signal.addEventListener("abort", complete, { once: true });
    });
  }
}

export function useVisibleQueueTab({ eventId, signal, run, onWaiting, onError }) {
  let task;
  let pageActive = true;
  let finished = false;

  async function connect(controller) {
    function runHere() {
      if (controller.signal.aborted) return;
      onWaiting(false);
      return run(controller.signal);
    }
    if (!navigator.locks) return runHere();
    let granted = false;
    const notice = window.setTimeout(() => { if (!controller.signal.aborted) onWaiting(true); }, 150);
    try {
      await navigator.locks.request(`eps:queue:${eventId}`, { signal: controller.signal }, () => {
        granted = true;
        window.clearTimeout(notice);
        return runHere();
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      if (granted) throw error;
      window.clearTimeout(notice);
      await runHere();
    } finally {
      window.clearTimeout(notice);
    }
  }

  function start() {
    if (signal.aborted || finished || task || !pageActive || document.hidden) return;
    const controller = new AbortController();
    task = controller;
    void connect(controller).catch(onError).finally(() => {
      task = undefined;
      if (!controller.signal.aborted) finished = true;
      start();
    });
  }

  function onVisibilityChange() {
    if (document.hidden) task?.abort();
    else start();
  }

  function onPageHide() { pageActive = false; task?.abort(); }
  function onPageShow() { pageActive = true; start(); }

  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  signal.addEventListener("abort", () => {
    task?.abort();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
  }, { once: true });
  start();
}
