import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createYoutubePreviewPlayer } from '../../apps/web/src/preview-player.mjs';

const tracks = [
  { artist: 'Artist A', title: 'Piesa A', videoId: 'ABCDEFGHIJK', startSeconds: 60 },
  { artist: 'Artist B', title: 'Piesa B', videoId: 'ZYXWVUTSRQP' },
];

class Frame {
  isConnected = false;
  src = '';
  allow = '';
  width = '';
  height = '';
  referrerPolicy = '';
  parentElement?: Surface;
  bounds = { width: 200, height: 200, left: 0, right: 200, top: 0, bottom: 200 };

  getBoundingClientRect() {
    return this.bounds;
  }

  remove() {
    this.isConnected = false;
  }
}

class Surface {
  isConnected = true;
  parentElement?: Surface;
  bounds = { width: 200, height: 200, left: 0, right: 200, top: 0, bottom: 200 };
  style = { visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible' };
  clientLeft = 0;
  clientTop = 0;
  clientWidth = 200;
  clientHeight = 200;

  getBoundingClientRect() { return this.bounds; }

  append(frame: Frame) {
    frame.isConnected = true;
    frame.parentElement = this;
    frame.bounds = { ...this.bounds };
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
  destroyed = false;
  current: number;
  duration = 240;
  providerState = -1;
  readonly frame: Frame;
  readonly events: YoutubeEvents;

  constructor(frame: Frame, { events }: { events: YoutubeEvents }) {
    this.frame = frame;
    this.events = events;
    this.current = Number(new URL(frame.src).searchParams.get('start'));
  }

  playVideo() { this.plays++; }
  getPlayerState() { return this.providerState; }
  getCurrentTime() { return this.current; }
  getDuration() { return this.duration; }
  destroy() { this.destroyed = true; this.frame.remove(); }
  ready() { this.events.onReady({ target: this }); }
  emit(data: number) { this.providerState = data; this.events.onStateChange({ data }); }
}

function fixture() {
  const players: YoutubePlayer[] = [];
  const frames: Frame[] = [];
  const timers = new Map<number, { callback: () => void; delay: number }>();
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
    navigator: { userActivation: { isActive: false } },
    innerWidth: 1000,
    innerHeight: 1000,
    getComputedStyle(element: Surface) { return element.style; },
    setTimeout(callback: () => void, delay: number) { timers.set(++timerId, { callback, delay }); return timerId; },
    clearTimeout(id: number) { timers.delete(id); },
    setInterval(callback: () => void) { intervals.set(++timerId, callback); return timerId; },
    clearInterval(id: number) { intervals.delete(id); },
    IntersectionObserver: class {
      constructor(callback: ObserverCallback) { intersection = callback; }
      observe(frame: Frame) { observedFrame = frame; }
      disconnect() {}
    },
  });
  const mount = new Surface();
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
    player, view, page, frames, players, mount,
    get loads() { return loads; },
    intersection(ratio: number) {
      assert.ok(observedFrame && intersection);
      intersection([{ target: observedFrame, isIntersecting: ratio > 0, intersectionRatio: ratio }]);
    },
    progress() { for (const callback of [...intervals.values()]) callback(); },
    expire(through = Infinity) {
      for (const [id, { callback, delay }] of [...timers].sort((left, right) => left[1].delay - right[1].delay)) {
        if (delay <= through && timers.delete(id)) callback();
      }
    },
  };
}

test('a visible first gesture asks the browser to start before the widget API and never requests playback twice', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  app.view.navigator.userActivation.isActive = true;
  player.toggle();
  player.attach(app.mount);
  assert.equal(app.loads, 0);
  assert.equal(new URL(app.frames[0]!.src).searchParams.get('autoplay'), '1');
  app.view.navigator.userActivation.isActive = false;
  await setImmediate();
  const native = app.players[0]!;
  native.providerState = 1;
  native.ready();
  assert.equal(player.state.playing, true);
  assert.equal(player.state.pending, false);
  app.intersection(1);
  app.expire(2_000);
  assert.equal(native.plays, 0);
});

test('one recovery command retries a visible unstarted native autoplay request', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  app.view.navigator.userActivation.isActive = true;
  player.toggle();
  player.attach(app.mount);
  await setImmediate();
  const native = app.players[0]!;
  native.ready();
  assert.equal(native.plays, 0);
  app.expire(2_000);
  assert.equal(native.plays, 1);
  native.ready();
  app.expire(2_000);
  assert.equal(native.plays, 1);
  native.emit(1);
  assert.equal(player.state.playing, true);
});

test('a detected autoplay block suppresses recovery and allows the provider control to start playback', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  app.view.navigator.userActivation.isActive = true;
  player.toggle();
  player.attach(app.mount);
  await setImmediate();
  const native = app.players[0]!;
  native.ready();
  native.events.onAutoplayBlocked();
  app.expire(2_000);
  assert.equal(native.plays, 0);
  assert.equal(player.state.open, true);
  assert.equal(player.state.pending, false);
  assert.match(player.state.error ?? '', /Browserul a blocat/);
  native.emit(1);
  assert.equal(player.state.playing, true);
});

test('a cropped iframe never requests autoplay under the gesture and only starts after becoming more than half visible', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  const clip = new Surface();
  clip.style.overflowX = 'hidden';
  clip.clientWidth = 100;
  app.mount.parentElement = clip;
  app.view.navigator.userActivation.isActive = true;
  player.toggle();
  player.attach(app.mount);
  assert.equal(new URL(app.frames[0]!.src).searchParams.get('autoplay'), '0');
  await setImmediate();
  const native = app.players[0]!;
  native.ready();
  app.intersection(.51);
  assert.equal(native.plays, 0);
  clip.clientWidth = 160;
  app.intersection(.8);
  assert.equal(native.plays, 1);
});

test('a stalled browser start offers the native control without claiming the browser blocked autoplay', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  app.view.navigator.userActivation.isActive = true;
  player.toggle();
  player.attach(app.mount);
  await setImmediate();
  const native = app.players[0]!;
  native.ready();
  app.expire();
  assert.equal(player.state.open, true);
  assert.equal(player.state.pending, false);
  assert.equal(player.state.error, 'Redarea nu a pornit. Apasă Redare în playerul video.');
  assert.equal(native.plays, 1);
});

test('loads a visible 200px iframe only on request and resumes from relative playback time up to the original clip end', async t => {
  const app = fixture();
  const { player } = app;
  t.after(() => player.dispose());
  assert.equal(player.state.open, false);
  assert.equal(player.state.track?.title, tracks[0]?.title);
  assert.equal(player.hasTrack('artist a'), true);
  assert.equal(player.hasTrack('Unknown'), false);
  assert.equal(player.canSkip, true);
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
    origin: 'https://eps.test', enablejsapi: '1', controls: '1', autoplay: '0', playsinline: '1', start: '60', end: '90',
  });
  assert.equal(frame.width, '200');
  assert.equal(frame.height, '200');
  assert.equal(frame.referrerPolicy, 'strict-origin-when-cross-origin');
  assert.match(frame.allow, /autoplay/);

  native.ready();
  app.intersection(.5);
  assert.equal(native.plays, 0);
  app.intersection(.75);
  assert.equal(native.plays, 1);
  assert.equal(player.state.playing, false);
  native.emit(2);
  assert.equal(player.state.open, true);
  assert.equal(player.state.pending, true);
  native.emit(3);
  assert.equal(player.state.pending, true);
  native.emit(1);
  assert.equal(player.state.playing, true);
  native.current = 69.6;
  app.progress();
  assert.equal(player.state.elapsed, 69.6 - 60);
  player.toggle();
  assert.equal(player.state.open, false);
  assert.equal(player.state.playing, false);
  assert.equal(player.state.elapsed, 69.6 - 60);
  assert.equal(native.destroyed, true);
  assert.equal(frame.isConnected, false);
  native.emit(1);
  assert.equal(player.state.open, false);
  player.attach(null);

  player.toggle();
  player.attach(app.mount);
  await setImmediate();
  const resumed = app.players[1]!;
  const resumedUrl = new URL(resumed.frame.src);
  assert.equal(resumedUrl.searchParams.get('start'), '69');
  assert.equal(resumedUrl.searchParams.get('end'), '90');
  resumed.ready();
  app.intersection(1);
  assert.equal(resumed.plays, 1);
  resumed.emit(1);
  resumed.current = 90;
  app.progress();
  assert.equal(resumed.destroyed, true);
  assert.equal(player.state.open, false);
  assert.equal(player.state.playing, false);
  assert.equal(player.state.elapsed, 0);
});

test('closes the frame on scroll, tab hiding or resize, and waits for a new user action before playback', async t => {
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
  native.current = 63;
  app.intersection(.1);
  assert.equal(native.destroyed, true);
  assert.equal(player.state.open, false);
  assert.equal(player.state.playing, false);
  assert.equal(player.state.elapsed, 3);
  app.intersection(1);
  assert.equal(native.plays, 1);

  player.toggle();
  await setImmediate();
  const resumed = app.players[1]!;
  resumed.ready();
  app.intersection(1);
  resumed.emit(1);
  app.page.visibilityState = 'hidden';
  app.page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(resumed.destroyed, true);
  assert.equal(player.state.open, false);
  assert.equal(player.state.playing, false);
  app.page.visibilityState = 'visible';
  app.page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(resumed.plays, 1);

  player.toggle();
  await setImmediate();
  const resized = app.players[2]!;
  resized.ready();
  app.intersection(1);
  resized.emit(1);
  resized.frame.bounds.width = 199;
  resized.frame.bounds.right = 199;
  app.view.dispatchEvent(new Event('resize'));
  assert.equal(resized.destroyed, true);
  assert.equal(player.state.open, false);
  assert.equal(player.state.playing, false);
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
  assert.match(player.state.error ?? '', /Apasă Redare în playerul video/);
  first.emit(1);
  assert.equal(player.state.playing, true);
  assert.equal(player.state.error, undefined);
  first.current = 65;
  first.emit(2);
  assert.equal(first.destroyed, true);
  assert.equal(player.state.open, false);
  assert.equal(player.state.elapsed, 5);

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
  assert.equal(new URL(second.frame.src).searchParams.get('start'), '0');
  second.duration = 18;
  second.emit(1);
  assert.equal(player.state.duration, 18);
  second.events.onError({ data: 150 });
  assert.equal(second.destroyed, true);
  assert.equal(player.state.open, false);
  assert.equal(player.state.error, 'Previzualizarea nu este disponibilă.');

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
  assert.equal(first.player.state.open, false);
  assert.equal(first.players[0]!.destroyed, true);
  second.player.attach(second.mount);
  await setImmediate();
  second.players[0]!.ready();
  second.intersection(1);
  second.players[0]!.emit(1);
  assert.equal(second.player.state.playing, true);
  second.player.dispose();
  assert.equal(second.players[0]!.destroyed, true);
});
