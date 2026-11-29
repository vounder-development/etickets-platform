import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPreviewPlayer } from '../../apps/web/src/preview-player.mjs';

class AudioStub extends EventTarget {
  paused = true;
  duration = Number.NaN;
  currentTime = 0;
  preload = '';
  src = '';
  released = false;
  playCalls = 0;
  start?: () => Promise<void>;

  mediaEvent(name: string) {
    this.dispatchEvent(new Event(name));
  }

  play() {
    this.playCalls++;
    if (this.start) return this.start();
    this.paused = false;
    this.mediaEvent('playing');
    return Promise.resolve();
  }

  pause() {
    if (this.paused) return;
    this.paused = true;
    this.mediaEvent('pause');
  }

  removeAttribute(name: string) {
    assert.equal(name, 'src');
    this.src = '';
  }

  load() {
    this.released = true;
  }
}

const tracks = [
  { artist: 'Artist A', title: 'Prima mostră', src: '/audio/artist-first.mp3' },
  { artist: 'Artist A', title: 'A doua mostră', src: '/audio/artist-second.mp3' },
];

test('loads only from a control action, advances by unique source and tracks measured progress', async t => {
  const audio: AudioStub[] = [];
  const player = createPreviewPlayer(tracks, { createAudio() {
    const instance = new AudioStub();
    audio.push(instance);
    return instance;
  } });
  t.after(() => player.dispose());
  assert.equal(player.state.track, tracks[0]);
  assert.equal(player.state.playing, false);
  assert.deepEqual(audio, []);

  await player.toggle();
  assert.equal(audio[0]?.src, '/audio/artist-first.mp3');
  assert.equal(audio[0]?.preload, 'none');
  assert.equal(player.state.playing, true);
  const first = audio[0]!;
  first.duration = 21;
  first.currentTime = 5;
  first.mediaEvent('loadedmetadata');
  assert.equal(player.state.duration, 21);
  assert.equal(player.state.elapsed, 5);
  await player.toggle();
  assert.equal(player.state.playing, false);
  assert.equal(player.state.elapsed, 5);
  await player.toggle();
  assert.equal(audio.length, 1);
  assert.equal(player.state.elapsed, 5);

  await player.next();
  assert.equal(first.paused, true);
  assert.equal(first.released, true);
  assert.equal(player.state.track, tracks[1]);
  assert.equal(player.state.elapsed, 0);
  assert.equal(player.state.playing, true);
  const second = audio[1]!;
  second.duration = 30.04;
  second.currentTime = 30;
  second.mediaEvent('timeupdate');
  assert.equal(second.paused, true);
  assert.equal(player.state.playing, false);
  assert.equal(player.state.duration, 30);
  assert.equal(player.state.elapsed, 0);
  await player.next();
  assert.equal(player.state.track, tracks[0]);
});

test('a new player interrupts loading on the old one and cancellation keeps later events from playing audio', async t => {
  const firstAudio = new AudioStub();
  const secondAudio = new AudioStub();
  const inFlight = Promise.withResolvers<void>();
  firstAudio.start = () => inFlight.promise;
  const first = createPreviewPlayer(tracks, { createAudio: () => firstAudio });
  const second = createPreviewPlayer(tracks, { createAudio: () => secondAudio });
  t.after(() => { first.dispose(); second.dispose(); });
  const oldPlay = first.toggle();
  assert.equal(first.state.pending, true);
  await second.toggle();
  assert.equal(second.state.playing, true);
  assert.equal(first.state.pending, false);
  firstAudio.paused = false;
  firstAudio.mediaEvent('playing');
  inFlight.resolve();
  await oldPlay;
  assert.equal(firstAudio.paused, true);
  assert.equal(first.state.playing, false);
  assert.equal(first.state.error, undefined);

  secondAudio.mediaEvent('waiting');
  assert.equal(second.state.pending, true);
  await second.toggle();
  assert.equal(secondAudio.paused, true);
  assert.equal(second.state.pending, false);
  assert.equal(second.state.playing, false);
});

test('browser errors can retry, and abort prevents stale updates and unloads the media', async () => {
  const failed = new AudioStub();
  failed.start = async () => { throw new Error('Unsupported media'); };
  const replacement = new AudioStub();
  const queue = [failed, replacement];
  const abort = new AbortController();
  let updates = 0;
  const player = createPreviewPlayer(tracks, {
    signal: abort.signal, createAudio: () => queue.shift()!, onChange: () => { updates++; },
  });
  await player.toggle();
  assert.equal(player.state.playing, false);
  assert.match(player.state.error ?? '', /nu a putut fi redată/);
  assert.equal(player.state.pending, false);
  await player.toggle();
  assert.equal(failed.released, true);
  assert.equal(player.state.error, undefined);
  assert.equal(player.state.playing, true);
  abort.abort();
  const count = updates;
  replacement.mediaEvent('error');
  await player.toggle();
  assert.equal(replacement.released, true);
  assert.equal(replacement.paused, true);
  assert.equal(player.state.playing, false);
  assert.equal(updates, count);
});

test('ignores sources outside the static preview path and can select an artist without starting', async t => {
  const invalid = [
    { artist: 'Invalid', src: '//sound.example.invalid/tracks.mp3' },
    { artist: 'External', src: 'https://sound.example.invalid/audio/tracks.mp3' },
    { artist: 'Wrong file', src: '/audio/folder/blocked.mp3' },
    { artist: 'Wrong path', src: '/assets/tracks.mp3' },
    { artist: 'Invalid offset', src: '/audio/blocked.mp3', startSeconds: -1 },
  ];
  const valid = { artist: 'Țară', src: '/audio/tracks.mp3' };
  const loaded = new AudioStub();
  const player = createPreviewPlayer([...invalid, ...tracks, valid], { createAudio: () => loaded });
  t.after(() => player.dispose());
  assert.ok(invalid.every(track => !player.hasTrack(track.artist)));
  assert.equal(player.hasTrack('tara'), true);
  assert.equal(player.canSkip, true);
  await player.select('Invalid');
  assert.equal(player.state.track, tracks[0]);
  await player.select('tara', { play: false });
  assert.equal(player.state.track, valid);
  assert.equal(player.state.playing, false);
  assert.equal(loaded.src, '');
  await player.toggle();
  assert.equal(loaded.src, valid.src);
});

test('the first click starts playback at the configured offset and measures a 30-second excerpt', async t => {
  const audio = new AudioStub();
  const selected = { artist: 'Artist B', title: 'Piesa B', src: '/audio/artist-b.mp3', startSeconds: 42.5 };
  const player = createPreviewPlayer([selected], { createAudio: () => audio });
  t.after(() => player.dispose());

  const play = player.select('Artist B');
  assert.equal(audio.playCalls, 1);
  assert.equal(audio.currentTime, 42.5);
  await play;
  assert.equal(player.state.playing, true);
  assert.equal(player.canSkip, false);
  audio.currentTime = 0;
  audio.duration = 120;
  audio.mediaEvent('loadedmetadata');
  assert.equal(audio.currentTime, 42.5);
  assert.equal(player.state.elapsed, 0);
  assert.equal(player.state.duration, 30);

  audio.currentTime = 55;
  audio.mediaEvent('timeupdate');
  assert.equal(player.state.elapsed, 12.5);
  player.pause();
  assert.equal(player.state.elapsed, 12.5);
  await player.toggle();
  assert.equal(audio.currentTime, 55);
  audio.currentTime = 72.5;
  audio.mediaEvent('timeupdate');
  assert.equal(player.state.playing, false);
  assert.equal(player.state.elapsed, 0);
  assert.equal(audio.currentTime, 42.5);

  audio.duration = 60;
  audio.mediaEvent('durationchange');
  assert.equal(player.state.duration, 17.5);
});

test('pauses hidden pages and pagehide without automatically replaying', async t => {
  const audio = new AudioStub();
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const view = new EventTarget();
  const player = createPreviewPlayer(tracks, { createAudio: () => audio, page, view });
  t.after(() => player.dispose());

  await player.toggle();
  audio.currentTime = 5;
  page.visibilityState = 'hidden';
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(audio.paused, true);
  assert.equal(player.state.elapsed, 5);
  await player.toggle();
  assert.equal(audio.playCalls, 1);
  page.visibilityState = 'visible';
  page.dispatchEvent(new Event('visibilitychange'));
  assert.equal(audio.playCalls, 1);
  await player.toggle();
  assert.equal(audio.playCalls, 2);
  view.dispatchEvent(new Event('pagehide'));
  assert.equal(audio.paused, true);
  assert.equal(player.state.playing, false);
});
