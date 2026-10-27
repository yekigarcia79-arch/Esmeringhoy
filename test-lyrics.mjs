import { createPlayer } from './functions/_lib/player.js';
import { DEFAULT_ORDER, peekLyrics, forgetLyrics } from './functions/_lib/lyrics.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

function fakeDb() {
  const rows = new Map();
  return {
    rows,
    env: {
      DB: {
        prepare(sql) {
          let args = [];
          const stmt = {
            bind(...a) { args = a; return stmt; },
            async first() {
              if (!/FROM cache WHERE key/.test(sql)) throw new Error(`unexpected first(): ${sql}`);
              const r = rows.get(args[0]);
              return r ? { value: r.value, expires_at: r.expires_at } : null;
            },
            async run() {
              if (!/INSERT INTO cache/.test(sql)) throw new Error(`unexpected run(): ${sql}`);
              rows.set(args[0], { value: args[1], expires_at: args[2] });
              return { meta: { changes: 1 } };
            },
          };
          return stmt;
        },
      },
    },
  };
}

const realNow = Date.now;
let clock = 1_700_000_000;
Date.now = () => clock * 1000;

const track = (videoId = 'vid-a') => ({ videoId, title: 'Song', artist: 'Artist' });

function playerWith(t) {
  return createPlayer({
    initial: { current: t, hasCurrent: true },
    trending: [],
    regionName: 'Nowhere',
  });
}

async function cycling() {
  console.log('\n[1] the source cycle');

  const p = playerWith(track());
  const snap = await p.dispatch({ cmd: 'lyricsCycle', from: 'lyricsplus' });

  check('the source on screen is added to skipSources',
    JSON.stringify(p.S.current.skipSources) === '["lyricsplus"]', String(p.S.current.skipSources));
  check('the snapshot carries it, so the client sees the change',
    JSON.stringify(snap.current.skipSources) === '["lyricsplus"]');
  check('the status names the source that was dropped',
    /LyricsPlus/.test(p.S.status), p.S.status);
  check('the revision moved, so a poll cannot undo it', snap.rev > 0, `rev ${snap.rev}`);

  await p.dispatch({ cmd: 'lyricsCycle', from: 'lrclib' });
  check('a second click accumulates rather than replacing',
    p.S.current.skipSources.join(',') === 'lyricsplus,lrclib', p.S.current.skipSources.join(','));

  await p.dispatch({ cmd: 'lyricsCycle', from: 'not-a-provider' });
  check('an unknown source is not skipped', p.S.current.skipSources.length === 2);
  check('and the status does not claim it was', !/skipping/i.test(p.S.status), p.S.status);

  const p2 = playerWith(track());
  for (const id of DEFAULT_ORDER.slice(0, -1)) {
    await p2.dispatch({ cmd: 'lyricsCycle', from: id });
  }
  check('five of six skipped', p2.S.current.skipSources.length === DEFAULT_ORDER.length - 1,
    `${p2.S.current.skipSources.length}/${DEFAULT_ORDER.length}`);

  await p2.dispatch({ cmd: 'lyricsCycle', from: DEFAULT_ORDER[DEFAULT_ORDER.length - 1] });
  check('skipping the last one starts the chain over', p2.S.current.skipSources.length === 0);
  check('and says so', /starting over/i.test(p2.S.status), p2.S.status);

  const p3 = createPlayer({ initial: null, trending: [], regionName: 'Nowhere' });
  await p3.dispatch({ cmd: 'lyricsCycle', from: 'lrclib' });
  check('nothing playing does not throw', p3.S.status === 'Nothing playing', p3.S.status);
  check('and invents no current track', !p3.S.current);

  const p4 = playerWith(track());
  await p4.dispatch({ cmd: 'lyricsCycle', from: 'lrclib' });
  check('a skip is recorded', p4.S.current.skipSources.length === 1);
  await p4.dispatch({ cmd: 'setLyricSources', sources: ['lrclib', 'lyricsplus'] });
  check('changing the source list clears stale skips',
    p4.S.current.skipSources.length === 0, String(p4.S.current.skipSources));

  const p5 = playerWith(track('vid-b'));
  await p5.dispatch({ cmd: 'play', track: track('vid-c') });
  check('a new track starts with no skips', !p5.S.current.skipSources);
}

async function cache() {
  console.log('\n[2] the cache key carries the skip set');

  const vid = 'dQw4w9WgXcQ';
  const order = DEFAULT_ORDER;
  const plainKey = `lyrics:${vid}:${order.join(',')}`;

  const { env, rows } = fakeDb();
  rows.set(plainKey, {
    value: JSON.stringify({ source: 'lyricsplus', synced: true, lines: [{ t: 0, text: 'hi' }] }),
    expires_at: clock + 3600,
  });

  const skipped = await peekLyrics(env, { videoId: vid, skipSources: ['lyricsplus'] }, order);
  check('a skipped source does not read the un-skipped entry', skipped === null,
    skipped ? 'got the old answer' : 'missed, as it should');

  const plain = await peekLyrics(env, { videoId: vid }, order);
  check('the un-skipped entry still resolves, so existing cache stays valid',
    plain?.source === 'lyricsplus', plain?.source || 'nothing');

  await forgetLyrics(env, { videoId: vid }, order);
  const gone = await peekLyrics(env, { videoId: vid }, order);
  check('forgetLyrics makes the next read miss', gone === null);

  const { env: e2, rows: r2 } = fakeDb();
  await forgetLyrics(e2, { videoId: vid, skipSources: ['lrclib', 'lyricsplus'] }, order);
  await forgetLyrics(e2, { videoId: vid, skipSources: ['lyricsplus', 'lrclib'] }, order);
  check('skip order does not split the cache', r2.size === 1, `${r2.size} keys`);

  const { env: e3, rows: r3 } = fakeDb();
  await forgetLyrics(e3, { videoId: vid, skipSources: ['lrclib'] }, order);
  check('the key differs from the un-skipped one',
    !r3.has(plainKey) && [...r3.keys()][0].includes('lrclib'), [...r3.keys()][0]);

  const { env: e4, rows: r4 } = fakeDb();
  await forgetLyrics(e4, { videoId: vid, skipSources: ['bogus-source'] }, order);
  check('a bogus skip is ignored rather than forking the cache', r4.has(plainKey), [...r4.keys()][0]);

  await forgetLyrics(env, null, order);
  check('no track is a no-op, not a throw', true);
}

await cycling();
await cache();

Date.now = realNow;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
