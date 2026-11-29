const previewSeconds = 30;
const audioPath = /^\/audio\/[\w-]+(?:\.[\w-]+)*\.mp3$/u;
const playbackError = "Previzualizarea audio nu a putut fi redată. Încearcă din nou.";

let pauseCurrentPlayer;

function artistKey(name) {
  return typeof name === "string" ? name.trim().normalize("NFD").replace(/\p{Mark}/gu, "").toLowerCase() : "";
}

function durationFor(track, audio) {
  const duration = (value) => Number.isFinite(value) && value > 0 ? value : previewSeconds;
  return Math.min(previewSeconds, duration(track?.durationSeconds), duration(audio?.duration));
}

export function createPreviewPlayer(tracks = [], {
  signal, onChange = () => {}, createAudio = () => new Audio(),
} = {}) {
  const queue = [];
  const sources = new Set();
  const byArtist = new Map();
  for (const track of tracks) {
    const key = artistKey(track?.artist);
    const src = track?.src;
    if (key && typeof src === "string" && src.trim() === src && audioPath.test(src) && !sources.has(src)) {
      if (!byArtist.has(key)) byArtist.set(key, track);
      sources.add(src);
      queue.push(track);
    }
  }
  const ready = (track) => ({
    track, playing: false, pending: false, elapsed: 0, duration: track ? durationFor(track) : 0, error: undefined,
  });
  let state = ready(queue[0]);
  let session;
  let disposed = false;

  function update(patch) {
    if (disposed || Object.entries(patch).every(([key, value]) => state[key] === value)) return;
    state = { ...state, ...patch };
    onChange(state);
  }

  function elapsedAt(audio, duration = state.duration) {
    return Number.isFinite(audio.currentTime) ? Math.max(0, Math.min(audio.currentTime, duration)) : 0;
  }

  function relinquish() {
    if (pauseCurrentPlayer === pause) pauseCurrentPlayer = undefined;
  }

  function finish(current, error, rewind = false) {
    current.wantsPlayback = false;
    current.attempt++;
    current.audio.pause();
    if (rewind) current.audio.currentTime = 0;
    relinquish();
    update({ playing: false, pending: false, elapsed: elapsedAt(current.audio), error });
  }

  function pause() {
    if (session) finish(session, state.error);
  }

  function release() {
    const previous = session;
    session = undefined;
    relinquish();
    if (!previous) return;
    previous.listeners.abort();
    previous.audio.pause();
    previous.audio.removeAttribute("src");
    previous.audio.load();
  }

  function open(track) {
    const audio = createAudio();
    const listeners = new AbortController();
    const current = { audio, listeners, wantsPlayback: false, attempt: 0 };
    const listen = (name, handler) => audio.addEventListener(name, () => {
      if (session === current) handler();
    }, { signal: listeners.signal });

    function syncProgress() {
      const duration = durationFor(track, audio);
      if (audio.currentTime >= duration) {
        finish(current, undefined, true);
        update({ duration });
      } else {
        const elapsed = elapsedAt(audio, duration);
        if (duration !== state.duration || Math.floor(elapsed) !== Math.floor(state.elapsed)) {
          update({ duration, elapsed });
        }
      }
    }

    listen("loadedmetadata", syncProgress);
    listen("durationchange", syncProgress);
    listen("timeupdate", syncProgress);
    listen("playing", () => {
      if (!current.wantsPlayback) audio.pause();
      else if (!audio.paused) update({ playing: true, pending: false, error: undefined });
    });
    listen("waiting", () => {
      if (current.wantsPlayback && !audio.paused) update({ playing: false, pending: true });
    });
    listen("pause", () => {
      if (current.wantsPlayback && audio.paused) finish(current, undefined);
    });
    listen("ended", () => finish(current, undefined, true));
    listen("error", () => {
      if (current.wantsPlayback) finish(current, playbackError);
      else release();
    });
    audio.preload = "none";
    audio.src = track.src;
    return current;
  }

  async function play() {
    if (disposed || !state.track) return;
    if (!session || state.error) {
      release();
      try {
        session = open(state.track);
      } catch {
        update({ playing: false, pending: false, error: playbackError });
        return;
      }
      update({ elapsed: 0, duration: durationFor(state.track) });
    }
    const current = session;
    if (pauseCurrentPlayer !== pause) pauseCurrentPlayer?.();
    pauseCurrentPlayer = pause;
    current.wantsPlayback = true;
    const attempt = ++current.attempt;
    update({ pending: true, error: undefined });
    try {
      await current.audio.play();
      if (session !== current || !current.wantsPlayback) current.audio.pause();
      else if (current.attempt === attempt && !current.audio.paused) {
        update({ playing: true, pending: false });
      }
    } catch {
      if (session === current && current.attempt === attempt) finish(current, playbackError);
    }
  }

  function toggle() {
    return session?.wantsPlayback ? pause() : play();
  }

  function selectTrack(track, startPlayback) {
    if (disposed || !track) return;
    if (track === state.track) return startPlayback ? toggle() : undefined;
    release();
    update(ready(track));
    if (startPlayback) return play();
  }

  function select(artist, { play: startPlayback = true } = {}) {
    const key = artistKey(artist);
    const track = key === artistKey(state.track?.artist) ? state.track : byArtist.get(key);
    return selectTrack(track, startPlayback);
  }

  function next() {
    if (queue.length > 1) return selectTrack(queue[(queue.indexOf(state.track) + 1) % queue.length], true);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener("abort", dispose);
    release();
    state = { ...state, playing: false, pending: false };
  }

  if (signal?.aborted) dispose();
  else signal?.addEventListener("abort", dispose, { once: true });
  return { get state() { return state; }, toggle, select, next, pause, dispose };
}
