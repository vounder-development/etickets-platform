const clipSeconds = 30;
const videoIdPattern = /^[a-zA-Z0-9_-]{11}$/u;
const apiTimeout = 12_000;
const minimumVisible = 0.500001;
const status = { ended: 0, playing: 1, paused: 2, buffering: 3 };
const autoplayBlocked = "Browserul a blocat pornirea automată. Apasă Redare în playerul YouTube.";
const unavailable = "Videoclipul nu poate fi redat aici. Îl poți deschide pe YouTube.";
let apiPromise;
let pauseCurrentPlayer;

function artistKey(name) {
  return typeof name === "string" ? name.trim().normalize("NFD").replace(/\p{Mark}/gu, "").toLowerCase() : "";
}

function iframeApi(view, page) {
  if (view.YT?.Player) return Promise.resolve(view.YT);
  if (apiPromise) return apiPromise;
  apiPromise = new Promise((resolve, reject) => {
    const script = page.createElement("script");
    const previous = view.onYouTubeIframeAPIReady;
    const cleanup = () => {
      view.clearTimeout(timeout);
      if (view.onYouTubeIframeAPIReady === ready) view.onYouTubeIframeAPIReady = previous;
    };
    const fail = () => {
      cleanup();
      script.remove();
      reject(new Error("YouTube IFrame API did not load"));
    };
    const ready = () => {
      if (!view.YT?.Player) return fail();
      cleanup();
      resolve(view.YT);
      previous?.();
    };
    const timeout = view.setTimeout(fail, apiTimeout);
    view.onYouTubeIframeAPIReady = ready;
    script.src = "https://www.youtube.com/iframe_api";
    script.async = true;
    script.addEventListener("error", fail, { once: true });
    page.head.append(script);
  }).catch(error => {
    apiPromise = undefined;
    throw error;
  });
  return apiPromise;
}

function iframeSource(track, origin) {
  const url = new URL(`https://www.youtube-nocookie.com/embed/${track.videoId}`);
  url.search = new URLSearchParams({
    origin, enablejsapi: "1", controls: "1", autoplay: "0", playsinline: "1",
    start: String(track.startSeconds), end: String(track.startSeconds + clipSeconds),
  }).toString();
  return url.href;
}

export function createYoutubePreviewPlayer(tracks = [], {
  signal, onChange = () => {}, view = globalThis.window, page = globalThis.document,
  loadApi = () => iframeApi(view, page),
} = {}) {
  const queue = [];
  const videoIds = new Set();
  for (const track of tracks) {
    const startSeconds = track?.startSeconds ?? 0;
    if (artistKey(track?.artist) && typeof track.videoId === "string" && track.videoId.length === 11
      && videoIdPattern.test(track.videoId) && !videoIds.has(track.videoId)
      && Number.isSafeInteger(startSeconds) && startSeconds >= 0 && startSeconds <= Number.MAX_SAFE_INTEGER - clipSeconds) {
      videoIds.add(track.videoId);
      queue.push({ ...track, startSeconds });
    }
  }
  function ready(track) {
    return { track, open: false, playing: false, pending: false, elapsed: 0, duration: track ? clipSeconds : 0, error: undefined };
  }

  let state = ready(queue[0]);
  let mount;
  let session;
  let requested = false;
  let disposed = false;

  function update(patch) {
    if (disposed || Object.entries(patch).every(([key, value]) => state[key] === value)) return;
    state = { ...state, ...patch };
    onChange(state);
  }

  function claim() {
    if (pauseCurrentPlayer !== pause) pauseCurrentPlayer?.();
    pauseCurrentPlayer = pause;
  }

  function relinquish() {
    if (pauseCurrentPlayer === pause) pauseCurrentPlayer = undefined;
  }

  function visible(current) {
    if (!current?.intersects || page.visibilityState !== "visible" || !current.frame.isConnected) return false;
    const { width, height, left, right, top, bottom } = current.frame.getBoundingClientRect();
    const visibleWidth = Math.max(0, Math.min(right, view.innerWidth) - Math.max(left, 0));
    const visibleHeight = Math.max(0, Math.min(bottom, view.innerHeight) - Math.max(top, 0));
    return width >= 200 && height >= 200 && visibleWidth * visibleHeight > width * height / 2
      && (!current.frame.checkVisibility || current.frame.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  }

  function clearPlayback(current) {
    requested = false;
    relinquish();
    if (!current) return;
    view.clearInterval(current.progressTimer);
    view.clearTimeout(current.playTimer);
    current.progressTimer = undefined;
    current.playTimer = undefined;
    current.issued = false;
  }

  function release() {
    const previous = session;
    session = undefined;
    clearPlayback(previous);
    if (!previous) return;
    view.clearTimeout(previous.readyTimer);
    previous.observer?.disconnect();
    previous.player?.destroy();
    previous.frame.remove();
  }

  function currentTime(current) {
    const videoTime = current.player?.getCurrentTime();
    const fullDuration = current.player?.getDuration();
    const duration = Number.isFinite(fullDuration) && fullDuration > current.track.startSeconds
      ? Math.min(clipSeconds, fullDuration - current.track.startSeconds) : state.duration;
    const elapsed = Number.isFinite(videoTime)
      ? Math.max(0, Math.min(duration, videoTime - current.track.startSeconds)) : state.elapsed;
    return { duration, elapsed };
  }

  function pause() {
    const current = session;
    const closePending = state.pending && (!current?.ready || (current.issued && !current.hasPlayed));
    clearPlayback(current);
    if (closePending) {
      release();
      update({ open: false, playing: false, pending: false });
      return;
    }
    if (current?.ready) {
      update({ ...currentTime(current), playing: false, pending: false });
      current.player.pauseVideo();
    } else {
      update({ playing: false, pending: false });
    }
  }

  function endClip(current) {
    const { duration } = currentTime(current);
    clearPlayback(current);
    current.player.pauseVideo();
    const { videoId, startSeconds } = current.track;
    current.player.cueVideoById({ videoId, startSeconds, endSeconds: startSeconds + clipSeconds });
    update({ playing: false, pending: false, elapsed: 0, duration });
  }

  function progress(current) {
    if (session !== current) return;
    if (!visible(current)) return pause();
    const { duration, elapsed } = currentTime(current);
    if (elapsed >= duration) return endClip(current);
    if (duration !== state.duration || Math.floor(elapsed) !== Math.floor(state.elapsed)) update({ duration, elapsed });
  }

  function blocked(current) {
    if (session !== current || !requested || !current.issued || state.playing) return;
    clearPlayback(current);
    update({ error: autoplayBlocked, pending: false });
  }

  function playIfVisible(current) {
    if (session !== current || !requested || !current.ready || current.issued || !visible(current)) return;
    current.issued = true;
    current.playTimer = view.setTimeout(() => blocked(current), apiTimeout);
    current.player.playVideo();
  }

  function stateChanged(current, event) {
    if (session !== current || !current.ready) return;
    switch (event.data) {
      case status.playing:
        if (!visible(current)) return pause();
        claim();
        requested = true;
        current.hasPlayed = true;
        current.issued = true;
        view.clearTimeout(current.playTimer);
        view.clearInterval(current.progressTimer);
        current.progressTimer = view.setInterval(() => progress(current), 250);
        update({ playing: true, pending: false, error: undefined });
        progress(current);
        break;
      case status.buffering:
        if (!visible(current)) return pause();
        if (requested || current.hasPlayed) update({ playing: false, pending: true });
        break;
      case status.paused: {
        const timing = state.playing || requested ? currentTime(current) : {};
        clearPlayback(current);
        update({ ...timing, playing: false, pending: false });
        break;
      }
      case status.ended:
        endClip(current);
        break;
    }
  }

  function openSession() {
    if (!mount || session || !state.open || !state.track) return;
    const track = state.track;
    const frame = page.createElement("iframe");
    frame.title = `${track.artist} — ${track.title || "YouTube"}`;
    frame.width = "100%";
    frame.height = "200";
    frame.allow = "autoplay; encrypted-media; fullscreen";
    frame.allowFullscreen = true;
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    frame.src = iframeSource(track, view.location.origin);
    const current = { frame, track, intersects: false, ready: false, issued: false, hasPlayed: false };
    session = current;
    const fail = () => {
      if (session !== current) return;
      release();
      update({ open: false, playing: false, pending: false, error: unavailable });
    };

    if (!view.IntersectionObserver) return fail();
    mount.append(frame);
    current.observer = new view.IntersectionObserver(entries => {
      if (session !== current) return;
      current.intersects = entries.some(entry => entry.target === frame && entry.isIntersecting && entry.intersectionRatio >= minimumVisible);
      if (!visible(current) && (current.issued || state.playing)) pause();
      else playIfVisible(current);
    }, { threshold: [0, minimumVisible] });
    current.observer.observe(frame);
    current.readyTimer = view.setTimeout(fail, apiTimeout);
    Promise.resolve().then(loadApi).then(YT => {
      if (session !== current) return;
      current.player = new YT.Player(frame, { events: {
        onReady: ({ target }) => {
          if (session !== current) return;
          current.player = target;
          current.ready = true;
          view.clearTimeout(current.readyTimer);
          playIfVisible(current);
        },
        onStateChange: event => stateChanged(current, event),
        onAutoplayBlocked: () => blocked(current),
        onError: fail,
      } });
    }).catch(fail);
  }

  function attach(element) {
    if (disposed || mount === element) return;
    if (mount) {
      release();
      update({ playing: false, pending: false });
    }
    mount = element;
    if (mount) openSession();
  }

  function play() {
    if (disposed || !state.track || page.visibilityState !== "visible") return;
    claim();
    requested = true;
    update({ open: true, pending: true, error: undefined });
    openSession();
    if (session) playIfVisible(session);
  }

  function toggle() {
    if (state.playing || state.pending) pause();
    else play();
  }

  function selectTrack(track, startPlayback) {
    if (disposed || !track) return;
    if (track === state.track) return startPlayback ? toggle() : undefined;
    release();
    update({ ...ready(track), open: state.open && startPlayback });
    if (startPlayback) play();
  }

  function select(artist, { play: startPlayback = true } = {}) {
    const key = artistKey(artist);
    const track = key === artistKey(state.track?.artist) ? state.track : queue.find(item => artistKey(item.artist) === key);
    return selectTrack(track, startPlayback);
  }

  function next() {
    if (queue.length > 1) selectTrack(queue[(queue.indexOf(state.track) + 1) % queue.length], true);
  }

  function onVisibilityChange() {
    if (page.visibilityState !== "visible") pause();
  }

  function onResize() {
    if (!session) return;
    if (!visible(session) && (session.issued || state.playing)) pause();
    else playIfVisible(session);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener("abort", dispose);
    page?.removeEventListener("visibilitychange", onVisibilityChange);
    view?.removeEventListener("pagehide", pause);
    view?.removeEventListener("resize", onResize);
    release();
    mount = undefined;
    state = { ...state, open: false, playing: false, pending: false };
  }

  if (signal?.aborted) dispose();
  else {
    signal?.addEventListener("abort", dispose, { once: true });
    page?.addEventListener("visibilitychange", onVisibilityChange);
    view?.addEventListener("pagehide", pause);
    view?.addEventListener("resize", onResize);
  }
  return { get state() { return state; }, attach, toggle, select, next, pause, dispose };
}
