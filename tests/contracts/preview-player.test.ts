import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createYoutubePreviewPlayer } from '../../apps/web/src/preview-player.mjs';

const tracks = [
  { artist: 'Artist A', title: 'Piesa A', videoId: 'ABCDEFGHIJK', startSeconds: 15 },
  { artist: 'Artist B', title: 'Piesa B', videoId: 'ZYXWVUTSRQP' },
];

class Frame {
  isConnected = false;
  src = '';
  allow = '';
  referrerPolicy = '';
  bounds = { width: 320, height: 200, left: 0, right: 320, top: 0, bottom: 200 };

  getBoundingClientRect() {
    return this.bounds;
  }

  remove() {
    this.isConnected = false;
  }
}

type ObserverCallback = (entries: { target: Frame; isIntersecting: boolean; intersectionRatio: number }[]) => void;
type YoutubeEvents = {
  onReady(event: { target: YoutubePlayer }): void;
  onStateChange(event: { data: number }): void;
  onAutoplayBlocked(): void;
  onError(event: { data: number }): void;
};

class YoutubePlayer {
  plays = 0;
  pauses = 0;
  destroyed = false;
  current = 15;
  duration = 240;
  cues: { videoId: string; startSeconds: number; endSeconds: number }[] = [];
  readonly frame: Frame;
  readonly events: YoutubeEvents;

  constructor(frame: Frame, { events }: { events: YoutubeEvents }) {
    this.frame = frame;
    this.events = events;
  }

  playVideo() { this.plays++; }
  pauseVideo() { this.pauses++; }
  getCurrentTime() { return this.current; }
  getDuration() { return this.duration; }
  cueVideoById(clip: typeof this.cues[number]) { this.cues.push(clip); }
  destroy() { this.destroyed = true; this.frame.remove(); }
  ready() { this.events.onReady({ target: this }); }
  emit(data: number) { this.events.onStateChange({ data }); }
}

function fixture() {
  const players: YoutubePlayer[] = [];
  const frames: Frame[] = [];
  const timers = new Map<number, () => void>();
  const intervals = new Map<number, () => void>();
  let timerId = 0;
  let intersection: ObserverCallback | undefined;
  let observedFrame: Frame | undefined;
  let loads = 0;

  const page = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    createElement(tag: string) {
      assert.equal(tag, 'iframe');
      const frame = new Frame();
      frames.push(frame);
      return frame;
    },
  });
  const view = Object.assign(new EventTarget(), {
    location: { origin: 'https://eps.test' },
    innerWidth: 1000,
    innerHeight: 1000,
    setTimeout(callback: () => void) { timers.set(++timerId, callback); return timerId; },
    clearTimeout(id: number) { timers.delete(id); },
    setInterval(callback: () => void) { intervals.set(++timerId, callback); return timerId; },
    clearInterval(id: number) { intervals.delete(id); },
    IntersectionObserver: class {
      constructor(callback: ObserverCallback) { intersection = callback; }
      observe(frame: Frame) { observedFrame = frame; }
      disconnect() {}
    },
  });
  const mount = { append(frame: Frame) { frame.isConnected = true; } };
  const player = createYoutubePreviewPlayer(tracks, {
    view, page,
    async loadApi() {
      loads++;
      return { Player: class extends YoutubePlayer {
        constructor(frame: Frame, options: { events: YoutubeEvents }) {
          super(frame, options);
          players.push(this);
        }
      } };
    },
  });
  return {
    player, page, frames, players, mount,
    get loads() { return loads; },
    intersection(ratio: number) {
      assert.ok(observedFrame && intersection);
      intersection([{ target: observedFrame, isIntersecting: ratio > 0, intersectionRatio: ratio }]);
    },
    progress() { for (const callback of [...intervals.values()]) callback(); },
  };
}

test('loads an annotated visible YouTube iframe only on request and shows actual player progress to the clip boundary', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  assert.equal(player.state.open, false);
  assert.equal(player.state.track?.title, tracks[0]?.title);
  assert.equal(app.loads, 0);
  assert.deepEqual(app.frames, []);

  player.toggle();
  assert.equal(player.state.open, true);
  assert.equal(player.state.pending, true);
  assert.equal(app.loads, 0);
  player.attach(app.mount);
  await setImmediate();
  assert.equal(app.loads, 1);
  const frame = app.frames[0]!;
  const native = app.players[0]!;
  const url = new URL(frame.src);
  assert.equal(url.origin, 'https://www.youtube-nocookie.com');
  assert.equal(url.pathname, '/embed/ABCDEFGHIJK');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    origin: 'https://eps.test', enablejsapi: '1', controls: '1', autoplay: '0', playsinline: '1', start: '15', end: '45',
  });
  assert.equal(frame.referrerPolicy, 'strict-origin-when-cross-origin');
  assert.match(frame.allow, /autoplay/);

  native.ready();
  app.intersection(.5);
  assert.equal(native.plays, 0);
  app.intersection(.75);
  assert.equal(native.plays, 1);
  assert.equal(player.state.playing, false);
  native.emit(3);
  assert.equal(player.state.pending, true);
  native.emit(1);
  assert.equal(player.state.playing, true);
  native.current = 24;
  app.progress();
  assert.equal(player.state.elapsed, 9);
  player.toggle();
  assert.equal(player.state.playing, false);
  assert.equal(player.state.elapsed, 9);
  native.emit(2);
  player.toggle();
  assert.equal(native.plays, 2);
  native.emit(1);
  native.current = 45;
  app.progress();
  assert.equal(player.state.playing, false);
  assert.equal(player.state.elapsed, 0);
  assert.deepEqual(native.cues, [{ videoId: 'ABCDEFGHIJK', startSeconds: 15, endSeconds: 45 }]);
});

test('pauses when either the visible frame or tab is lost and never resumes without an explicit play', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  player.toggle();
  player.attach(app.mount);
  await setImmediate();
  const native = app.players[0]!;
  native.ready();
  app.intersection(1);
  native.emit(1);
  assert.equal(player.state.playing, true);
  app.intersection(.1);
  assert.equal(player.state.playing, false);
  assert.equal(native.pauses, 1);
  app.intersection(1);
  assert.equal(native.plays, 1);

  player.toggle();
  native.emit(1);
  app.page.visibilityState = 'hidden';
  app.page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(native.pauses, 2);
  assert.equal(player.state.playing, false);
  app.page.visibilityState = 'visible';
  app.page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(native.plays, 2);
});

test('handles autoplay blocking through native play and tears down errors, switches and pending playback', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  player.toggle();
  player.attach(app.mount);
  await setImmediate();
  const first = app.players[0]!;
  first.ready();
  app.intersection(1);
  first.events.onAutoplayBlocked();
  assert.equal(player.state.open, true);
  assert.equal(player.state.pending, false);
  assert.match(player.state.error ?? '', /Apasă Redare în playerul YouTube/);
  first.emit(1);
  assert.equal(player.state.playing, true);
  assert.equal(player.state.error, undefined);

  player.next();
  await setImmediate();
  const second = app.players[1]!;
  assert.equal(first.destroyed, true);
  assert.equal(player.state.track?.title, tracks[1]?.title);
  assert.equal(player.state.playing, false);
  first.emit(1);
  assert.equal(player.state.playing, false);
  second.ready();
  app.intersection(1);
  second.events.onError({ data: 150 });
  assert.equal(second.destroyed, true);
  assert.equal(player.state.open, false);
  assert.match(player.state.error ?? '', /deschide pe YouTube/);

  player.toggle();
  await setImmediate();
  const last = app.players[2]!;
  player.toggle();
  assert.equal(last.destroyed, true);
  last.ready();
  assert.equal(last.plays, 0);
  assert.equal(player.state.open, false);
});

test('leaves only one active player across separate surfaces', async t => {
  const first = fixture();
  const second = fixture();
  t.after(() => { first.player.dispose(); second.player.dispose(); });
  first.player.toggle();
  first.player.attach(first.mount);
  await setImmediate();
  first.players[0]!.ready();
  first.intersection(1);
  first.players[0]!.emit(1);
  assert.equal(first.player.state.playing, true);
  second.player.toggle();
  assert.equal(first.player.state.playing, false);
  assert.equal(first.players[0]!.pauses, 1);
  second.player.attach(second.mount);
  await setImmediate();
  second.players[0]!.ready();
  second.intersection(1);
  second.players[0]!.emit(1);
  assert.equal(second.player.state.playing, true);
  second.player.dispose();
  assert.equal(second.players[0]!.destroyed, true);
});
