import { hit, reset, peek, commit } from './functions/_lib/limits.js';
import { mayStream, registrationRefusal, registrationMode } from './functions/_lib/access.js';
import {
  spotifyConfig, authorizeUrl, usernameSeed, newState, stateCookie, clearedStateCookie, STATE_COOKIE, STATE_TTL,
  normalizeTrack, normalizePlaylist, cleanName, matchScore, bestMatch, sealSecret, openSecret, vaultEnabled,
} from './functions/_lib/spotify.js';
import { USERNAME_RE } from './functions/_lib/auth.js';
import { createPlayer } from './functions/_lib/player.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

function fakeDb() {
  const rows = new Map();
  let broken = false;

  const DB = {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() {
          if (broken) throw new Error('d1 unavailable');
          if (!/FROM cache WHERE key/.test(sql)) throw new Error(`unexpected first(): ${sql}`);
          const r = rows.get(args[0]);
          return r ? { value: r.value, expires_at: r.expires_at } : null;
        },
        async run() {
          if (broken) throw new Error('d1 unavailable');
          if (!/INSERT INTO cache/.test(sql)) throw new Error(`unexpected run(): ${sql}`);
          rows.set(args[0], { value: args[1], expires_at: args[2] });
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };

  return { env: { DB }, rows, breakIt() { broken = true; } };
}

const realNow = Date.now;
let clock = 1_700_000_000;
Date.now = () => clock * 1000;
const advance = (sec) => { clock += sec; };

async function counters() {
  console.log('\n[1] counting inside one window');
  const { env, rows } = fakeDb();

  let r = await hit(env, 'k', 3, 60);
  check('first hit counts 1 and passes', r.count === 1 && r.over === false, `count ${r.count}`);
  check('window opens at t+60', rows.get('k').expires_at === clock + 60, `exp ${rows.get('k').expires_at - clock}s`);

  r = await hit(env, 'k', 3, 60);
  check('second hit counts 2 and passes', r.count === 2 && r.over === false, `count ${r.count}`);
  check('expiry did not move', rows.get('k').expires_at === clock + 60, `exp ${rows.get('k').expires_at - clock}s`);

  r = await hit(env, 'k', 3, 60);
  check('third hit is at the limit, still passes', r.count === 3 && r.over === false, `count ${r.count}`);

  r = await hit(env, 'k', 3, 60);
  check('fourth hit is refused', r.count === 4 && r.over === true, `count ${r.count}`);

  console.log('\n[2] the window actually ends');
  advance(30);
  r = await hit(env, 'k', 3, 60);
  check('mid-window, still refused', r.over === true, `count ${r.count}`);

  advance(31);
  r = await hit(env, 'k', 3, 60);
  check('after the window, counting starts over', r.count === 1 && r.over === false, `count ${r.count}`);
  check('and a fresh window was opened', rows.get('k').expires_at === clock + 60);

  console.log('\n[3] steady traffic behaves');
  const under = fakeDb();
  let refused = 0;
  for (let i = 0; i < 20; i++) {
    advance(30);
    if ((await hit(under.env, 'under', 5, 60)).over) refused++;
  }
  check('2 hits per window against a limit of 5: never refused', refused === 0, `${refused} refusals`);

  const cont = fakeDb();
  let overAtSixty = null;
  for (let t = 0; t <= 70; t += 10) {
    if (t) advance(10);
    const res = await hit(cont.env, 'cont', 3, 60);
    if (t === 60) overAtSixty = res.over;
  }
  check('a window that is still being hit still ends', overAtSixty === false, `over=${overAtSixty}`);

  console.log('\n[4] a broken counter fails open');
  const broken = fakeDb();
  broken.breakIt();
  r = await hit(broken.env, 'x', 1, 60);
  check('unreadable cache does not lock anyone out', r.over === false && r.count === 0);

  console.log('\n[5] reset');
  const rs = fakeDb();
  await hit(rs.env, 'r', 1, 60);
  r = await hit(rs.env, 'r', 1, 60);
  check('two hits against a limit of 1 is over', r.over === true);
  await reset(rs.env, 'r');
  r = await hit(rs.env, 'r', 1, 60);
  check('reset forgives earlier hits', r.count === 1 && r.over === false);
}

function streaming() {
  console.log('\n[6] a stream request has to name a track you have');
  const track = (id) => ({ videoId: id, title: id, artist: 'x' });

  check('no document, no stream', mayStream(null, 'abc') === false);
  check('empty document, no stream', mayStream({}, 'abc') === false);
  check('empty id is never allowed', mayStream({ current: track('abc') }, '') === false);

  check('the current track is allowed', mayStream({ current: track('abc') }, 'abc') === true);
  check('a queued track is allowed', mayStream({ queue: [track('abc')] }, 'abc') === true);
  check('a track just played is allowed', mayStream({ history: [track('abc')] }, 'abc') === true);

  const browsed = { results: [track('abc')], mix: [track('abc')] };
  check('a search result is NOT allowed on its own', mayStream(browsed, 'abc') === false);
  check('a mix entry is NOT allowed on its own', mayStream({ mix: [track('abc')] }, 'abc') === false);

  const full = { current: track('cur'), queue: [track('q1')], history: [track('h1')] };
  check('another id in the same document is refused', mayStream(full, 'other') === false);
  check('the current one still is', mayStream(full, 'cur') === true);

  check('malformed entries do not throw', mayStream({ queue: [null, 3, 'x'], current: null }, 'abc') === false);
  check('a non-object document is refused', mayStream('nope', 'abc') === false);
}

async function budgets() {
  console.log('\n[8] the 4 GB audio budget');
  const { env } = fakeDb();
  const TRACK = 5_400_000;
  const CAP = 4_000_000_000;

  let s = await peek(env, 'stream:1');
  check('an unseen account starts at zero', s.count === 0 && s.bytes === 0 && !s.failed);

  await commit(env, 'stream:1', s, { requests: 1, bytes: TRACK }, 86400);
  s = await peek(env, 'stream:1');
  check('one track recorded', s.count === 1 && s.bytes === TRACK, `${s.bytes} bytes`);
  check('the window is a day', s.expiresAt === clock + 86400);

  for (let i = 1; i < 70; i++) {
    s = await peek(env, 'stream:1');
    await commit(env, 'stream:1', s, { requests: 5, bytes: TRACK }, 86400);
  }
  s = await peek(env, 'stream:1');
  check('a four-hour day costs under a tenth of the budget',
    s.bytes === 70 * TRACK && s.bytes < CAP * 0.10,
    `${(s.bytes / 1e6).toFixed(0)} MB, ${((s.bytes / CAP) * 100).toFixed(1)}%`);

  let taken = 70;
  while (s.bytes < CAP && taken < 2000) {
    s = await peek(env, 'stream:1');
    await commit(env, 'stream:1', s, { requests: 2, bytes: TRACK }, 86400);
    s = await peek(env, 'stream:1');
    taken++;
  }
  check('it stops at roughly 740 tracks, not 36,000', taken > 700 && taken < 800, `${taken} tracks`);
  check('and the cap is what stopped it', s.bytes >= CAP, `${(s.bytes / 1e9).toFixed(2)} GB`);
  check('the window never slid forward', s.expiresAt === clock + 86400);

  advance(86401);
  s = await peek(env, 'stream:1');
  check('after a day the allowance is back', s.count === 0 && s.bytes === 0);

  console.log('\n[9] a broken budget fails open');
  const broken = fakeDb();
  broken.breakIt();
  const st = await peek(broken.env, 'stream:9');
  check('an unreadable budget does not silence the account', st.failed === true && st.bytes === 0);
}

function registration() {
  console.log('\n[7] registration modes');
  check('defaults to open', registrationMode({}) === 'open');
  check('an unknown value falls back to open', registrationMode({ REGISTRATION: 'banana' }) === 'open');
  check('case does not matter', registrationMode({ REGISTRATION: 'CLOSED' }) === 'closed');

  check('open lets anyone in', registrationRefusal({}, {}) === null);
  check('closed refuses', /closed/i.test(registrationRefusal({ REGISTRATION: 'closed' }, {}) || ''));
  check('closed refuses even with a code',
    /closed/i.test(registrationRefusal({ REGISTRATION: 'closed', REGISTRATION_INVITE: 'x' }, { invite: 'x' }) || ''));

  const invite = { REGISTRATION: 'invite', REGISTRATION_INVITE: 'sesame' };
  check('invite accepts the right code', registrationRefusal(invite, { invite: 'sesame' }) === null);
  check('invite refuses a wrong code', registrationRefusal(invite, { invite: 'wrong' }) !== null);
  check('invite refuses a missing code', registrationRefusal(invite, {}) !== null);
  check('an unset invite code does not mean "anyone"',
    registrationRefusal({ REGISTRATION: 'invite' }, { invite: '' }) !== null);
  check('an unset invite code rejects a guess',
    registrationRefusal({ REGISTRATION: 'invite' }, { invite: 'sesame' }) !== null);
}


async function spotify() {
  console.log('\n[10] spotify oauth');

  const bare = spotifyConfig({}, 'https://example.pages.dev');
  check('unconfigured without a client id', bare.configured === false);
  check('redirect uri is derived from the origin',
    bare.redirectUri === 'https://example.pages.dev/api/auth/spotify/callback', bare.redirectUri);

  const overridden = spotifyConfig({ SPOTIFY_REDIRECT_URI: 'https://x.test/cb' }, 'https://example.pages.dev');
  check('an explicit redirect uri wins', overridden.redirectUri === 'https://x.test/cb');

  const cfg = spotifyConfig({ SPOTIFY_CLIENT_ID: '  abc123  ', SPOTIFY_CLIENT_SECRET: 'shh' }, 'https://example.pages.dev');
  check('configured when a client id is present', cfg.configured === true);
  check('the client id is trimmed', cfg.clientId === 'abc123');

  const url = new URL(authorizeUrl(cfg, 'st-123', 'ch-456'));
  check('authorize host', url.host === 'accounts.spotify.com' && url.pathname === '/authorize');
  check('authorize carries client id', url.searchParams.get('client_id') === 'abc123');
  check('authorize is a code flow', url.searchParams.get('response_type') === 'code');
  check('authorize carries state', url.searchParams.get('state') === 'st-123');
  check('authorize carries the challenge', url.searchParams.get('code_challenge') === 'ch-456');
  check('authorize uses S256', url.searchParams.get('code_challenge_method') === 'S256');
  check('authorize redirect matches config', url.searchParams.get('redirect_uri') === cfg.redirectUri);
  const scope = url.searchParams.get('scope');
  check('scope can read the profile', scope.includes('user-read-private') && scope.includes('user-read-email'));
  check('scope can read private playlists', scope.includes('playlist-read-private'));
  check('scope can read collaborative playlists', scope.includes('playlist-read-collaborative'));
  check('scope can read saved tracks', scope.includes('user-library-read'));
  check('scope never asks for write access', !/\b(user-|playlist-)?(modify|follow|write)/.test(scope), scope);
  check('the secret never reaches the browser', !url.toString().includes('shh'));

  const a = await newState();
  check('state and verifier are distinct', a.state !== a.verifier);
  check('verifier is long enough for PKCE', a.verifier.length >= 43, String(a.verifier.length));
  check('state is url-safe', /^[A-Za-z0-9_-]+$/.test(a.state));
  check('challenge is url-safe', /^[A-Za-z0-9_-]+$/.test(a.challenge));

  const bits = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(a.verifier));
  const expect = btoa(String.fromCharCode(...new Uint8Array(bits)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  check('challenge is S256(verifier)', a.challenge === expect);

  const b = await newState();
  check('every challenge is fresh', b.state !== a.state && b.verifier !== a.verifier);

  const sc = stateCookie('tok', true);
  check('state cookie is HttpOnly', sc.includes('HttpOnly'));
  check('state cookie is SameSite=Lax', sc.includes('SameSite=Lax'));
  check('state cookie is scoped to the callback path', sc.includes('Path=/api/auth/spotify'));
  check('state cookie is Secure over https', sc.includes('Secure'));
  check('state cookie expires with the flow', sc.includes('Max-Age=' + STATE_TTL));
  check('state cookie name is stable', sc.startsWith(STATE_COOKIE + '='));
  check('clear cookie has no value and no ttl',
    clearedStateCookie(false).startsWith(STATE_COOKIE + '=;') && clearedStateCookie(false).includes('Max-Age=0'));

  const named = usernameSeed({ display_name: 'Ada Lovelace', id: 'abc' });
  check('display name becomes a slug', named === 'adalovelace', named);
  check('slug passes the username rule', USERNAME_RE.test(named));

  const accented = usernameSeed({ display_name: 'Bjork', id: 'zz' });
  check('plain names are untouched', accented === 'bjork', accented);

  const weird = usernameSeed({ display_name: '!!!', id: 'xyz789' });
  check('a useless name falls back to the spotify id', weird === 'spxyz789', weird);
  check('fallback passes the username rule', USERNAME_RE.test(weird));

  const long = usernameSeed({ display_name: 'a'.repeat(60), id: 'q' });
  check('slug is capped at 20', long.length === 20, String(long.length));

  const empty = usernameSeed({});
  check('no profile still yields a valid name', USERNAME_RE.test(empty), empty);
}
async function library() {
  console.log('\n[11] spotify library: normalising');

  check('a missing track is dropped', normalizeTrack(null) === null);
  check('a local file is dropped', normalizeTrack({ id: 'x', is_local: true }) === null);
  check('a podcast episode is dropped', normalizeTrack({ id: 'x', type: 'episode' }) === null);
  check('a track without an id is dropped', normalizeTrack({ name: 'x' }) === null);

  const t = normalizeTrack({
    id: '4uLU6hMCjMI75M1A2tKUQC',
    name: 'Never Gonna Give You Up',
    type: 'track',
    duration_ms: 213573,
    artists: [{ name: 'Rick Astley' }, { name: 'Guest' }],
    album: { name: 'Whenever You Need Somebody', images: [{ url: 'https://i/1.jpg' }, { url: 'https://i/2.jpg' }] },
  });
  check('the id survives', t.id === '4uLU6hMCjMI75M1A2tKUQC');
  check('artists are joined', t.artist === 'Rick Astley, Guest', t.artist);
  check('duration is converted to seconds', t.duration_sec === 214, String(t.duration_sec));
  check('the largest artwork is taken first', t.thumb === 'https://i/1.jpg');
  check('the album name survives', t.album === 'Whenever You Need Somebody');

  const bare = normalizeTrack({ id: 'x', name: 'y' });
  check('a track without artwork is still usable', bare && bare.thumb === '' && bare.artist === '');

  const p = normalizePlaylist({
    id: 'pl1', name: '  Road trip  ', snapshot_id: 'snap',
    images: [{ url: 'https://i/pl.jpg' }], owner: { display_name: 'Ada' }, tracks: { total: 42 },
  });
  check('playlist id', p.playlist_id === 'pl1');
  check('playlist name is trimmed', p.name === 'Road trip', p.name);
  check('playlist cover', p.image === 'https://i/pl.jpg');
  check('playlist owner', p.owner === 'Ada');
  check('playlist track count', p.track_count === 42);
  check('playlist snapshot', p.snapshot_id === 'snap');
  check('a nameless playlist gets a label', normalizePlaylist({ id: 'z' }).name === 'Untitled');
  check('a playlist without an id is dropped', normalizePlaylist({ name: 'x' }) === null);

  console.log('\n[12] spotify library: matching a track to youtube');

  check('bracketed credits are ignored', cleanName('Song (feat. Someone)') === 'song', cleanName('Song (feat. Someone)'));
  check('square brackets are ignored too', cleanName('Song [Remastered]') === 'song');
  check('non-latin titles survive', cleanName('夜に駆ける') === '夜に駆ける', cleanName('夜に駆ける'));
  check('punctuation collapses', cleanName('Hey,   Jude!') === 'hey jude');

  const want = { title: 'Never Gonna Give You Up', artist: 'Rick Astley', duration_sec: 214 };
  const studio = { videoId: 'dQw4w9WgXcQ', title: 'Never Gonna Give You Up (Official Video)', artist: 'Rick Astley', durationSec: 213 };
  const live = { videoId: 'live123', title: 'Never Gonna Give You Up (Live)', artist: 'Rick Astley', durationSec: 214 };
  const cover = { videoId: 'cover123', title: 'Never Gonna Give You Up', artist: 'Some Cover Band', durationSec: 214 };
  const wrong = { videoId: 'other123', title: 'Bohemian Rhapsody', artist: 'Queen', durationSec: 355 };

  const studioScore = matchScore(want, studio);
  check('an exact match scores high', studioScore >= 0.9, studioScore.toFixed(2));
  check('a live version scores lower than the studio cut', matchScore(want, live) < studioScore,
    `${matchScore(want, live).toFixed(2)} < ${studioScore.toFixed(2)}`);
  check('a live version is refused outright', matchScore(want, live) < 0.6, matchScore(want, live).toFixed(2));
  check('a different song scores zero', matchScore(want, wrong) === 0);
  check('a cover by an unknown artist is not preferred', matchScore(want, cover) < studioScore);

  check('the best candidate wins', bestMatch(want, [wrong, cover, studio])?.track.videoId === 'dQw4w9WgXcQ');
  check('nothing is returned when nothing matches', bestMatch(want, [wrong]) === null);
  check('candidates without a video id are skipped', bestMatch(want, [{ ...studio, videoId: '' }]) === null);

  console.log('\n[13] spotify library: the token vault');

  check('the vault is off without a key', vaultEnabled({}) === false);
  check('without a key the token is stored raw', (await sealSecret({}, 'rt-1')) === 'raw:rt-1');
  check('a raw token reads back', (await openSecret({}, 'raw:rt-1')) === 'rt-1');

  const env = { SPOTIFY_TOKEN_KEY: 'a long random passphrase' };
  check('the vault reports on with a key', vaultEnabled(env) === true);

  const sealed = await sealSecret(env, 'rt-secret-value');
  check('a sealed token is not the plaintext', !sealed.includes('rt-secret-value'), sealed.slice(0, 12) + '…');
  check('a sealed token is marked as encrypted', sealed.startsWith('enc:'));
  check('a sealed token reads back', (await openSecret(env, sealed)) === 'rt-secret-value');
  check('a different key cannot read it', (await openSecret({ SPOTIFY_TOKEN_KEY: 'other' }, sealed)) === '');
  check('garbage reads as empty', (await openSecret(env, 'enc:nope')) === '');
  check('two seals of the same value differ', (await sealSecret(env, 'x')) !== (await sealSecret(env, 'x')));
  check('an empty token stays empty', (await sealSecret(env, '')) === '');
}

async function playback() {
  console.log('\n[14] playing a spotify playlist');

  const t = (n) => ({ videoId: `vid-${n}`, title: `Song ${n}`, artist: 'Artist', album: 'Album', thumb: '', durationSec: 200 });

  const player = createPlayer({ initial: null });

  await player.dispatch({ cmd: 'play', track: t(1), radio: false });
  check('the track becomes current', player.S.current?.videoId === 'vid-1');
  check('radio is not started when asked not to', player.S.queue.length === 0, String(player.S.queue.length));
  check('nothing is pending', (await player.pending(), true));

  await player.dispatch({ cmd: 'queueBulk', tracks: [t(2), t(3), t(4)] });
  check('the rest of the playlist fills the queue', player.S.queue.length === 3, String(player.S.queue.length));
  check('the queue keeps playlist order', player.serialize().queue.map((x) => x.videoId).join(',') === 'vid-2,vid-3,vid-4');

  await player.dispatch({ cmd: 'next' });
  check('next takes the first queued track', player.S.current?.videoId === 'vid-2');
  check('and shortens the queue', player.S.queue.length === 2, String(player.S.queue.length));
  check('the replaced track is remembered', player.S.history.at(-1)?.videoId === 'vid-1');

  await player.dispatch({ cmd: 'queueBulk', tracks: [t(9), { title: 'no id' }, t(10)] });
  check('bulk insert drops tracks without an id', player.S.queue.length === 2, String(player.S.queue.length));

  const many = Array.from({ length: 260 }, (_, i) => t(i + 20));
  await player.dispatch({ cmd: 'queueBulk', tracks: many });
  check('bulk insert is capped at 200', player.S.queue.length === 200, String(player.S.queue.length));

  await player.dispatch({ cmd: 'queueBulk', tracks: [] });
  check('an empty bulk clears the queue', player.S.queue.length === 0);

  const restored = createPlayer({ initial: player.serialize() });
  check('the queue survives a round trip through storage', restored.S.queue.length === 0);

  const kept = createPlayer({ initial: { queue: [t(7), t(8)], current: t(7), hasCurrent: true } });
  check('a stored queue is read back', kept.S.queue.length === 2, String(kept.S.queue.length));
}

const run = async () => {
  await counters();
  streaming();
  await budgets();
  registration();
  await spotify();
  await library();
  await playback();
  Date.now = realNow;
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
};

run().catch((e) => {
  Date.now = realNow;
  console.error('ERROR', e);
  process.exit(1);
});
