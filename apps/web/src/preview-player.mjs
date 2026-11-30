const clipSeconds = 30;
const videoIdPattern = /^[a-zA-Z0-9_-]{11}$/u;
const apiTimeout = 12_000;
const autoplayRecoveryDelay = 1_750;
const minimumVisible = 0.500001;
const status = { ended: 0, playing: 1, paused: 2, buffering: 3 };
const autoplayBlocked = "Browserul a blocat pornirea automată. Apasă Redare în playerul video.";
const startupPending = "Redarea nu a pornit. Apasă Redare în playerul video.";
const controlsPending = "Controlul din pagină se încarcă mai lent. Poți folosi butonul Redare din playerul video.";
const unavailable = "Previzualizarea nu este disponibilă.";
const embedDenied = "YouTube nu permite redarea acestui videoclip în playerul din pagină.";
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

function iframeSource(track, origin, elapsed, autoplay) {
  const url = new URL(`https://www.youtube-nocookie.com/embed/${track.videoId}`);
  url.search = new URLSearchParams({
    origin, enablejsapi: "1", controls: "1", autoplay: autoplay ? "1" : "0", playsinline: "1",
    start: String(track.startSeconds + Math.floor(elapsed)), end: String(track.startSeconds + clipSeconds),
  }).toString();
  return url.href;
}

export function createYoutubePreviewPlayer(tracks = [], {
  signal, onChange = () => {}, view = globalThis.window, page = globalThis.document,
  loadApi = () => iframeApi(view, page),
} = {}) {
  const queue = [];
  const identities = new Set();
  const byArtist = new Map();
  for (const track of tracks) {
    const key = artistKey(track?.artist);
    const startSeconds = track?.startSeconds ?? 0;
    if (!key || typeof track.videoId !== "string" || track.videoId.length !== 11 || !videoIdPattern.test(track.videoId)
      || !Number.isSafeInteger(startSeconds) || startSeconds < 0 || startSeconds > Number.MAX_SAFE_INTEGER - clipSeconds) continue;
    const identity = JSON.stringify([key, track.videoId, startSeconds]);
    if (identities.has(identity)) continue;
    const item = { ...track, startSeconds };
    if (!byArtist.has(key)) byArtist.set(key, item);
    identities.add(identity);
    queue.push(item);
  }
  function ready(track) {
    return { track, open: false, playing: false, pending: false, elapsed: 0, duration: track ? clipSeconds : 0, error: undefined };
  }

  let state = ready(queue[0]);
  let mount;
  let session;
  let requested = false;
  let attemptedPreload = false;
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

  function visibleElement(element) {
    if (page.visibilityState !== "visible" || !element.isConnected
      || element.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) return false;
    const style = view.getComputedStyle(element);
    if (style.visibility !== "visible" || style.opacity === "0") return false;
    const bounds = element.getBoundingClientRect();
    if (bounds.width < 200 || bounds.height < 200) return false;
    const viewport = view.visualViewport;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    let left = Math.max(bounds.left, viewportLeft);
    let top = Math.max(bounds.top, viewportTop);
    let right = Math.min(bounds.right, viewportLeft + (viewport?.width ?? view.innerWidth));
    let bottom = Math.min(bounds.bottom, viewportTop + (viewport?.height ?? view.innerHeight));
    for (let parent = element.parentElement; parent && parent !== page.documentElement; parent = parent.parentElement) {
      const style = view.getComputedStyle(parent);
      if (style.visibility !== "visible" || style.opacity === "0") return false;
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const rect = parent.getBoundingClientRect();
      if (style.overflowX !== "visible") {
        left = Math.max(left, rect.left + parent.clientLeft);
        right = Math.min(right, rect.left + parent.clientLeft + parent.clientWidth);
      }
      if (style.overflowY !== "visible") {
        top = Math.max(top, rect.top + parent.clientTop);
        bottom = Math.min(bottom, rect.top + parent.clientTop + parent.clientHeight);
      }
    }
    return Math.max(0, right - left) * Math.max(0, bottom - top) > bounds.width * bounds.height / 2;
  }

  function visible(current) {
    return !!current?.intersects && visibleElement(current.frame);
  }

  function clearPlayback(current, keepOwner = false) {
    requested = false;
    if (!keepOwner) relinquish();
    if (!current) return;
    view.clearInterval(current.progressTimer);
    view.clearTimeout(current.playTimer);
    view.clearTimeout(current.recoveryTimer);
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
    if (!state.open) return;
    const { duration, elapsed } = session?.hasPlayed ? currentTime(session) : state;
    release();
    update({ open: false, playing: false, pending: false, error: undefined, duration, elapsed: elapsed >= duration ? 0 : elapsed });
  }

  function endClip(current) {
    const { duration } = currentTime(current);
    release();
    update({ open: false, playing: false, pending: false, elapsed: 0, duration });
  }

  function progress(current) {
    if (session !== current) return;
    if (!visible(current)) return pause();
    const { duration, elapsed } = currentTime(current);
    if (elapsed >= duration) return endClip(current);
    if (duration !== state.duration || Math.floor(elapsed) !== Math.floor(state.elapsed)) update({ duration, elapsed });
  }

  function showNativePlay(current, error) {
    if (session !== current || !requested || !current.issued || state.playing) return;
    clearPlayback(current, true);
    update({ error, pending: false });
  }

  function beginPlaybackAttempt(current) {
    current.issued = true;
    current.playTimer = view.setTimeout(() => showNativePlay(current, startupPending), apiTimeout);
  }

  function playIfVisible(current) {
    if (session !== current || !requested || !current.ready || current.issued || !visible(current)) return;
    const prepared = current.standby;
    current.standby = false;
    beginPlaybackAttempt(current);
    current.player.playVideo();
    if (prepared) recoverStalledAutoplay(current);
  }

  function recoverStalledAutoplay(current) {
    const pending = () => session === current && requested && current.issued && !current.hasPlayed;
    if (current.recoveryScheduled || !pending()) return;
    current.recoveryScheduled = true;
    current.recoveryTimer = view.setTimeout(() => {
      if (!pending() || !visible(current)) return;
      const providerState = current.player.getPlayerState();
      if (providerState === status.playing) stateChanged(current, { data: providerState });
      else current.player.playVideo();
    }, autoplayRecoveryDelay);
  }

  function stateChanged(current, event) {
    if (session !== current) return;
    if (!state.open) {
      if (event.data === status.playing) release();
      return;
    }
    if (!current.ready) {
      current.lastState = event.data;
      if (event.data === status.playing) current.hasPlayed = true;
      return;
    }
    switch (event.data) {
      case status.playing:
        if (!visible(current)) return pause();
        claim();
        requested = true;
        current.hasPlayed = true;
        current.issued = true;
        view.clearTimeout(current.playTimer);
        view.clearTimeout(current.recoveryTimer);
        view.clearInterval(current.progressTimer);
        current.progressTimer = view.setInterval(() => progress(current), 250);
        update({ playing: true, pending: false, error: undefined });
        progress(current);
        break;
      case status.buffering:
        if (!visible(current) && (current.issued || current.hasPlayed)) return pause();
        if (requested) update({ playing: false, pending: true });
        break;
      case status.paused:
        if (current.hasPlayed) pause();
        break;
      case status.ended:
        endClip(current);
        break;
    }
  }

  function failSession(current, error) {
    if (session !== current) return;
    release();
    if (state.open) update({ open: false, playing: false, pending: false, error });
  }

  function connectApi(current) {
    if (session !== current || current.connecting || current.player) return;
    function delayed() {
      if (session !== current || current.ready) return;
      if (!state.open) return release();
      clearPlayback(current, true);
      update({ pending: false, error: controlsPending });
    }
    current.connecting = true;
    current.readyTimer = view.setTimeout(delayed, apiTimeout);
    Promise.resolve().then(loadApi).then(YT => {
      if (session !== current) return;
      current.player = new YT.Player(current.frame, { events: {
        onReady: ({ target }) => {
          if (session !== current) return;
          current.player = target;
          current.ready = true;
          view.clearTimeout(current.readyTimer);
          const providerState = current.player.getPlayerState();
          if (Number.isInteger(providerState)) stateChanged(current, { data: providerState });
          else if (current.lastState !== undefined) stateChanged(current, { data: current.lastState });
          if (current.autoplay) recoverStalledAutoplay(current);
          playIfVisible(current);
        },
        onStateChange: event => stateChanged(current, event),
        onAutoplayBlocked: () => showNativePlay(current, autoplayBlocked),
        onError: ({ data }) => failSession(current, data === 101 || data === 150 ? embedDenied : unavailable),
      } });
    }).catch(() => {
      view.clearTimeout(current.readyTimer);
      delayed();
    }).finally(() => { current.connecting = false; });
  }

  function openSession(standby = false) {
    if (!mount || session || !state.track || (!standby && !state.open)) return;
    const track = state.track;
    const frame = page.createElement("iframe");
    frame.title = `${track.artist} — ${track.title || "YouTube"}`;
    frame.width = "200";
    frame.height = "200";
    frame.allow = "autoplay; encrypted-media; fullscreen";
    frame.allowFullscreen = true;
    frame.referrerPolicy = "strict-origin-when-cross-origin";
    const current = { frame, track, standby, intersects: false, wasVisible: false, ready: false, issued: false, hasPlayed: false };
    session = current;
    if (!view.IntersectionObserver) return failSession(current, unavailable);
    mount.append(frame);
    current.autoplay = !standby && !!view.navigator?.userActivation?.isActive && requested
      && visibleElement(mount) && visibleElement(frame);
    if (current.autoplay) {
      current.intersects = true;
      current.wasVisible = true;
      beginPlaybackAttempt(current);
    }
    frame.src = iframeSource(track, view.location.origin, state.elapsed, current.autoplay);
    current.observer = new view.IntersectionObserver(entries => {
      if (session !== current) return;
      const entry = entries.at(-1);
      if (entry?.target !== frame || entry.time < current.revealedAt) return;
      current.intersects = entry.isIntersecting && entry.intersectionRatio >= minimumVisible;
      updateVisibility(current);
    }, { threshold: [0, minimumVisible] });
    current.observer.observe(frame);
    connectApi(current);
  }

  function preloadDefault() {
    if (!mount || !state.track || state.open || attemptedPreload || page.visibilityState !== "visible") return;
    attemptedPreload = true;
    openSession(true);
  }

  function activateVisible() {
    if (!requested || !state.open || !mount || !visibleElement(mount)) return;
    if (session?.standby && !session.ready) {
      release();
      claim();
      requested = true;
    }
    if (!session) openSession();
    const current = session;
    if (!current || !visibleElement(current.frame)) return;
    current.intersects = true;
    current.wasVisible = true;
    current.revealedAt = view.performance?.now();
    connectApi(current);
    playIfVisible(current);
  }

  function attach(element) {
    if (disposed || mount === element) return;
    if (mount) {
      if (state.open) pause();
      else release();
    }
    mount = element;
    if (state.open) openSession();
    else preloadDefault();
  }

  function play() {
    if (disposed || !state.track || page.visibilityState !== "visible") return;
    claim();
    requested = true;
    update({ open: true, pending: true, error: undefined });
    activateVisible();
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
    const track = key === artistKey(state.track?.artist) ? state.track : byArtist.get(key);
    return selectTrack(track, startPlayback);
  }

  function next() {
    if (queue.length > 1) selectTrack(queue[(queue.indexOf(state.track) + 1) % queue.length], true);
  }

  function onVisibilityChange() {
    if (page.visibilityState !== "visible") pause();
    else preloadDefault();
  }

  function updateVisibility(current) {
    if (!state.open) return;
    if (visible(current)) {
      current.wasVisible = true;
      playIfVisible(current);
    } else if (current.wasVisible || current.issued) {
      pause();
    }
  }

  function onResize() {
    if (session) updateVisibility(session);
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
  return {
    get state() { return state; },
    canSkip: queue.length > 1, hasTrack: artist => byArtist.has(artistKey(artist)),
    attach, activateVisible, toggle, select, next, pause, dispose,
  };
}
