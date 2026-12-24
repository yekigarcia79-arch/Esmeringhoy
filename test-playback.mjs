import { shouldAdopt, shouldReplay, resumePoint } from './public/js/playback.js';
import { createPlayer } from './functions/_lib/player.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

console.log('\n[0] whether a snapshot naming the finished track is followed');

check('a different track is always followed', shouldAdopt(false, 5, 5) === true);
check('the finished track is not restarted by the cascade',
  shouldAdopt(true, 5, 5) === false, 'radio loading says "same track", not "replay"');
check('repeat-one is followed: play() moved the sequence',
  shouldAdopt(true, 6, 5) === true);
check('a snapshot with no sequence falls back to following',
  shouldAdopt(true, NaN, 5) === true);

console.log('\n[1] when a finished track may be replayed');

check('a track still playing is never rewound', shouldReplay(false, 10, 10) === true);
check('a finished track whose sequence has not moved is not replayed',
  shouldReplay(true, 10, 10) === false, 'a poll is not a play');
check('a late snapshot carrying an older sequence is not replayed',
  shouldReplay(true, 9, 10) === false);
check('repeat-one is allowed: play() moved the sequence', shouldReplay(true, 11, 10) === true);
check('a snapshot with no sequence falls back to playing',
  shouldReplay(true, NaN, 10) === true);
check('the very first track of a session can end and repeat',
  shouldReplay(true, 0, -1) === true);

console.log('\n[1b] the bug this replaced');

// A track sitting in its last quarter-second while the server reported
// something new — a view change, a volume nudge — but had not started the
// track again. The old rule compared the revision, so any of those rewound it
// to zero; it never reached 'ended' and never advanced, so it played again
// instead of moving on.
check('a newer revision alone cannot rewind a track',
  shouldReplay(true, 5, 5) === false, 'rev moved, playSeq did not');
check('but a real play() still can',
  shouldReplay(true, 6, 5) === true);
check('an unchanged snapshot mid-track is left alone',
  shouldReplay(false, 5, 5) === true, 'not finished, so nothing to decide');

console.log('\n[2] where a reloaded tab resumes');

check('mid-track resumes at the saved point', resumePoint({ id: 'a', t: 95 }, 200) === 95);
check('a tab that never played starts at the top', resumePoint(null, 200) === null);
check('one second in is not worth resuming', resumePoint({ t: 1 }, 200) === null);
check('nothing saved for this track', resumePoint(undefined, 200) === null);
check('a finished track is not resumed into its last seconds',
  resumePoint({ t: 198 }, 200) === null);
check('unknown duration is not guessed', resumePoint({ t: 95 }, NaN) === null);
check('a duration of zero is not guessed', resumePoint({ t: 95 }, 0) === null);
check('a non-numeric position is refused', resumePoint({ t: 'x' }, 200) === null);

console.log('\n[3] the server actually emits that signal');

const A = { videoId: 'aaaaaaaaaaa', title: 'A', artist: 'X', durationSec: 200 };
const B = { videoId: 'bbbbbbbbbbb', title: 'B', artist: 'X', durationSec: 200 };

const p = createPlayer({ initial: null, trending: [], regionName: 'Nowhere' });
await p.dispatch({ cmd: 'queueAppend', track: B });
await p.dispatch({ cmd: 'play', track: A });

check('playing a track moves the sequence', p.S.playSeq === 1, String(p.S.playSeq));
check('and the snapshot carries it', p.snapshot().playSeq === 1);

await p.dispatch({ cmd: 'ended' });
check('the next track moves it again', p.S.playSeq === 2, String(p.S.playSeq));
check('and the next track is what plays', p.S.current.videoId === B.videoId, p.S.current.videoId);

await p.dispatch({ cmd: 'togglePlay' });
check('pausing does not', p.S.playSeq === 2, String(p.S.playSeq));
await p.dispatch({ cmd: 'togglePlay' });
check('resuming does — it is a deliberate start', p.S.playSeq === 3, String(p.S.playSeq));
check('and the status stops saying "loading" once it plays',
  /^Playing /.test(p.S.status), p.S.status);
await p.dispatch({ cmd: 'transport', state: 'paused' });
check('pausing says so', /^Paused/.test(p.S.status), p.S.status);

check('the sequence survives a round trip through the document',
  createPlayer({ initial: p.serialize(), trending: [], regionName: 'X' }).S.playSeq === 3);

console.log('\n[4] the radio fill is additive, never a replacement');

// The queue view promises "radio continues after these". The fill used to
// assign S.queue outright, so playing a song threw away whatever was queued —
// and pressing Next then walked a list the listener had not built.
const panel = (ids) => ({
  contents: {
    musicQueueRenderer: {
      content: {
        playlistPanelRenderer: {
          contents: ids.map((id) => ({
            playlistPanelVideoRenderer: {
              videoId: id,
              playlistItemData: { videoId: id },
              flexColumns: [
                { musicText: { runs: [{ text: `Radio ${id}` }] } },
                { musicText: { runs: [{ text: 'Someone \u2022 Album \u2022 3:20' }] } },
              ],
            },
          })),
        },
      },
    },
  },
});

globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/youtubei/v1/next')) {
    return { ok: true, status: 200, json: async () => panel(['r1', 'r2', 'r3']) };
  }
  return { ok: true, status: 200, json: async () => ({}) };
};

const q = createPlayer({ initial: null, trending: [], regionName: 'X' });
await q.dispatch({ cmd: 'queueAppend', track: B });
await q.dispatch({ cmd: 'queueAppend', track: { videoId: 'ccccccccccc', title: 'C', artist: 'X', durationSec: 200 } });
await q.dispatch({ cmd: 'play', track: A });
await q.pending();

const ids = q.S.queue.map((t) => t.videoId);
check('the queued tracks are still there, in order',
  ids[0] === B.videoId && ids[1] === 'ccccccccccc', ids.join(','));
check('and the fill lands behind them',
  ids.includes('r1') && ids.indexOf('r1') > 1, ids.join(','));
check('the fill is marked, so it can be replaced later',
  q.S.queue.filter((t) => t.radio).length === 3);

await q.dispatch({ cmd: 'next' });
check('Next plays the first queued track, not the radio',
  q.S.current.videoId === B.videoId, q.S.current.videoId);
check('and leaves the rest of the queue alone',
  q.S.queue[0]?.videoId === 'ccccccccccc', q.S.queue[0]?.videoId);

await q.dispatch({ cmd: 'play', track: A });
await q.pending();
check('playing another song does not stack a second fill',
  q.S.queue.filter((t) => t.radio).length === 3, String(q.S.queue.length));

console.log('\n[5] a fill requested while another is running is deferred, not dropped');

// A track can end while its own radio fill is still in flight — a slow fill, or
// a skip right after pressing play. startRadio() used to return on radioBusy,
// so the autoplay never happened: the queue arrived, nothing started it, and
// the player sat on the finished track until Next was pressed by hand.
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/youtubei/v1/next')) {
    await new Promise((r) => setTimeout(r, 120));
    return { ok: true, status: 200, json: async () => panel(['s1', 's2']) };
  }
  return { ok: true, status: 200, json: async () => ({}) };
};

const r = createPlayer({ initial: null, trending: [], regionName: 'X' });
await r.dispatch({ cmd: 'play', track: A });
await r.dispatch({ cmd: 'ended' });
await r.pending();

check('the finished track is not left as the current one',
  r.S.current.videoId !== A.videoId, r.S.current.videoId);
check('the deferred autoplay started a radio track',
  ['s1', 's2'].includes(r.S.current.videoId), r.S.current.videoId);
check('and the queue behind it was filled',
  r.S.queue.length >= 1, String(r.S.queue.length));

console.log('\n[6] a track queued after a fill plays next, not last');

// The fill puts ~50 radio tracks in the queue. Appending onto the end put the
// listener's own track at position 51, so Next played radio and the song they
// queued never came up.
const z = createPlayer({ initial: null, trending: [], regionName: 'X' });
await z.dispatch({ cmd: 'play', track: A });
await z.pending();
check('the fill populated the queue', z.S.queue.length > 0, String(z.S.queue.length));
check('and it is marked as fill', z.S.queue.every((t) => t.radio));

await z.dispatch({ cmd: 'queueAppend', track: B });
check('the queued track sits ahead of the fill',
  z.S.queue[0]?.videoId === B.videoId, z.S.queue[0]?.videoId);

await z.dispatch({ cmd: 'queueAppend', track: { videoId: 'ccccccccccc', title: 'C', artist: 'X' } });
check('a second one queues behind the first, still ahead of the fill',
  z.S.queue[0]?.videoId === B.videoId && z.S.queue[1]?.videoId === 'ccccccccccc',
  z.S.queue.slice(0, 3).map((t) => t.videoId).join(','));

await z.dispatch({ cmd: 'next' });
check('Next plays the queued track', z.S.current.videoId === B.videoId, z.S.current.videoId);

await z.dispatch({ cmd: 'next' });
check('then the one after it', z.S.current.videoId === 'ccccccccccc', z.S.current.videoId);

await z.dispatch({ cmd: 'next' });
check('only then does the radio take over', z.S.current.videoId === 's1', z.S.current.videoId);

const y = createPlayer({ initial: null, trending: [], regionName: 'X' });
await y.dispatch({ cmd: 'play', track: A });
await y.pending();
await y.dispatch({ cmd: 'queueNext', track: B });
check('queueNext still jumps the whole line', y.S.queue[0]?.videoId === B.videoId, y.S.queue[0]?.videoId);

globalThis.fetch = undefined;

console.log('\n[7] a running playlist stays inside the playlist');

const T = (n) => ({ videoId: `pl${n}aaaaaaa`, title: `P${n}`, artist: 'X', durationSec: 100 });

const w = createPlayer({ initial: null, trending: [], regionName: 'X' });
await w.dispatch({ cmd: 'playlistCreate', name: 'List' });
const pid = w.S.playlists[0].id;
for (const n of [1, 2, 3]) await w.dispatch({ cmd: 'playlistAdd', id: pid, track: T(n) });
await w.dispatch({ cmd: 'playlistPlay', id: pid, index: 0 });
check('the playlist started', w.S.current.videoId === T(1).videoId, w.S.current.title);

await w.dispatch({ cmd: 'queueAppend', track: B });
await w.dispatch({ cmd: 'next' });
check('Next stays inside the playlist, not the queued track',
  w.S.current.videoId === T(2).videoId, w.S.current.title);

await w.dispatch({ cmd: 'next' });
check('and the playlist plays on',
  w.S.current.videoId === T(3).videoId, w.S.current.title);

await w.dispatch({ cmd: 'next' });
check('a finished playlist stops instead of spilling to radio',
  w.S.transport === 'idle', w.S.transport);

// Starting a playlist drops whatever the radio was going to play next, or that
// fill would now outrank the playlist and the album would never start.
const v = createPlayer({ initial: null, trending: [], regionName: 'X' });
await v.dispatch({ cmd: 'playlistCreate', name: 'L2' });
const pid2 = v.S.playlists[0].id;
for (const n of [1, 2]) await v.dispatch({ cmd: 'playlistAdd', id: pid2, track: T(n) });
v.S.queue.push({ ...T(8), radio: true });
v.S.queue.push({ ...T(9), radio: true });
await v.dispatch({ cmd: 'playlistPlay', id: pid2, index: 0 });
check('starting a playlist drops the stale radio fill',
  v.S.queue.length === 0, String(v.S.queue.length));
await v.dispatch({ cmd: 'next' });
check('and the playlist plays on', v.S.current.videoId === T(2).videoId, v.S.current.title);

console.log('\n[8] shuffle reorders the list instead of picking at random');

// Next used to take a random index while the queue view kept showing the
// original order, so the row labelled "next" was not the track that played.
const sh = createPlayer({ initial: null, trending: [], regionName: 'X' });
const pool = Array.from({ length: 8 }, (_, i) => ({
  videoId: `sh${i}aaaaaaa`, title: `S${i}`, artist: 'X', durationSec: 100,
}));
for (const t of pool) await sh.dispatch({ cmd: 'queueAppend', track: t });
const original = sh.S.queue.map((t) => t.videoId).join(',');

await sh.dispatch({ cmd: 'shuffle' });
check('shuffle is on', sh.S.shuffle === true);
check('the list itself was reordered',
  sh.S.queue.map((t) => t.videoId).join(',') !== original);
check('and kept every track', sh.S.queue.length === pool.length, String(sh.S.queue.length));

const head = sh.S.queue[0].videoId;
await sh.dispatch({ cmd: 'next' });
check('Next plays the top row of the list', sh.S.current.videoId === head, sh.S.current.title);

console.log('\n[9] an album\'s Play button plays only the album');

const alb = createPlayer({ initial: null, trending: [], regionName: 'X' });
const A1 = { videoId: 'al1aaaaaaa', title: 'A1', artist: 'X', durationSec: 100 };
const A2 = { videoId: 'al2aaaaaaa', title: 'A2', artist: 'X', durationSec: 100 };
const A3 = { videoId: 'al3aaaaaaa', title: 'A3', artist: 'X', durationSec: 100 };
const OUT = { videoId: 'outaaaaaaa', title: 'Out', artist: 'Y', durationSec: 100 };

// Something else was playing before the album, and the radio had already
// queued its next pick: neither may leak into the album.
await alb.dispatch({ cmd: 'play', track: OUT });
await alb.pending();
alb.S.queue.push({ ...OUT, videoId: 'radaaaaaaa', radio: true });
await alb.dispatch({ cmd: 'playAlbum', tracks: [A1, A2, A3] });
check('the album starts at its first track', alb.S.current.videoId === A1.videoId, alb.S.current.title);
check('the rest of the album is the queue',
  alb.S.queue.map((t) => t.videoId).join(',') === [A2.videoId, A3.videoId].join(','),
  alb.S.queue.map((t) => t.title).join(','));
check('the album owns the queue', alb.S.playlistCtx.active === true);

await alb.dispatch({ cmd: 'next' });
check('Next plays the next album track', alb.S.current.videoId === A2.videoId, alb.S.current.title);
await alb.dispatch({ cmd: 'next' });
check('and the last one', alb.S.current.videoId === A3.videoId, alb.S.current.title);
await alb.dispatch({ cmd: 'next' });
check('after the last track the album stops instead of starting a radio',
  alb.S.transport === 'idle' && alb.S.status === 'Album finished', `${alb.S.transport} / ${alb.S.status}`);
check('and the finished track is cleared so the engine stops',
  alb.S.current === null && alb.S.hasCurrent === false);
check('and nothing outside the album was queued', alb.S.queue.length === 0, String(alb.S.queue.length));

await alb.dispatch({ cmd: 'prev' });
check('Previous goes back inside the album', alb.S.current.videoId === A2.videoId, alb.S.current.title);
await alb.dispatch({ cmd: 'prev' });
check('down to the first track', alb.S.current.videoId === A1.videoId, alb.S.current.title);
await alb.dispatch({ cmd: 'prev' });
check('and stops at the start of the album, not the track before it',
  alb.S.current.videoId === A1.videoId && alb.S.status === 'Start of the album', alb.S.status);

// Repeat all loops the album itself, never the library.
const alb2 = createPlayer({ initial: null, trending: [], regionName: 'X' });
await alb2.dispatch({ cmd: 'playAlbum', tracks: [A1, A2] });
await alb2.dispatch({ cmd: 'repeat' });
await alb2.dispatch({ cmd: 'next' });
await alb2.dispatch({ cmd: 'next' });
check('repeat all restarts the album', alb2.S.current.videoId === A1.videoId, alb2.S.current.title);
await alb2.dispatch({ cmd: 'next' });
check('and plays through it again', alb2.S.current.videoId === A2.videoId, alb2.S.current.title);

// Playing something else afterwards leaves the album behind.
await alb2.dispatch({ cmd: 'play', track: OUT });
check('a hand-picked track drops the album context', alb2.S.playlistCtx.active === false);

console.log('\n[10] Previous then Next returns to the same track');

// Previous used to pop the history without putting the track that was
// playing back at the front of the queue, so Next after Previous skipped
// it and played the one after it instead.
const pq = createPlayer({ initial: null, trending: [], regionName: 'X' });
const Q1 = { videoId: 'q1aaaaaaaaa', title: 'Q1', artist: 'X', durationSec: 100 };
const Q2 = { videoId: 'q2aaaaaaaaa', title: 'Q2', artist: 'X', durationSec: 100 };
const Q3 = { videoId: 'q3aaaaaaaaa', title: 'Q3', artist: 'X', durationSec: 100 };
await pq.dispatch({ cmd: 'play', track: Q1 });
await pq.pending();
pq.S.queue = [Q2, Q3];
await pq.dispatch({ cmd: 'next' });
check('Next plays the queued track', pq.S.current.videoId === Q2.videoId, pq.S.current.title);
await pq.dispatch({ cmd: 'prev' });
check('Previous goes back', pq.S.current.videoId === Q1.videoId, pq.S.current.title);
await pq.dispatch({ cmd: 'next' });
check('Next again plays the track that was playing, not the one after it',
  pq.S.current.videoId === Q2.videoId, pq.S.current.title);
await pq.dispatch({ cmd: 'next' });
check('and the queue carries on from there', pq.S.current.videoId === Q3.videoId, pq.S.current.title);
await pq.dispatch({ cmd: 'prev' });
await pq.dispatch({ cmd: 'prev' });
check('two Previous presses walk back through the history',
  pq.S.current.videoId === Q1.videoId, pq.S.current.title);
await pq.dispatch({ cmd: 'next' });
check('and Next still returns to the track that was playing',
  pq.S.current.videoId === Q2.videoId, pq.S.current.title);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
