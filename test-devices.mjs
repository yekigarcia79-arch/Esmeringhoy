import { splitDoc, loadDoc, saveDevice, saveLibrary } from './functions/_lib/db.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

function fakeDb() {
  const lib = new Map();
  const dev = new Map();
  return {
    lib,
    dev,
    env: {
      DB: {
        prepare(sql) {
          let args = [];
          const stmt = {
            bind(...a) { args = a; return stmt; },
            async first() {
              if (/FROM player_state/.test(sql)) {
                const v = lib.get(args[0]);
                return v ? { data: v } : null;
              }
              if (/FROM device_state/.test(sql)) {
                const v = dev.get(`${args[0]}:${args[1]}`);
                return v ? { data: v } : null;
              }
              throw new Error(`unexpected first(): ${sql}`);
            },
            async run() {
              if (/INSERT INTO player_state/.test(sql)) {
                lib.set(args[0], args[1]);
                return { meta: { changes: 1 } };
              }
              if (/INSERT INTO device_state/.test(sql)) {
                dev.set(`${args[0]}:${args[1]}`, args[2]);
                return { meta: { changes: 1 } };
              }
              throw new Error(`unexpected run(): ${sql}`);
            },
          };
          return stmt;
        },
      },
    },
  };
}

async function partition() {
  console.log('\n[1] the document splits cleanly');

  const { library, session } = splitDoc({
    playlists: [{ id: 'p1' }],
    taste: { 'Kanye West': 0.4 },
    artists: ['Kanye West'],
    searches: ['creep'],
    lyricOffsets: { a: 0.5 },
    lyricSources: ['lrclib'],
    current: { videoId: 'a' },
    hasCurrent: true,
    transport: 'playing',
    view: 'queue',
    queue: [{ videoId: 'b' }],
    volume: 40,
  });

  check('playlists stay with the account', Array.isArray(library.playlists) && library.playlists[0].id === 'p1');
  check('taste stays with the account', library.taste['Kanye West'] === 0.4);
  check('artist picks stay with the account', library.artists[0] === 'Kanye West');
  check('lyric settings stay with the account', library.lyricSources[0] === 'lrclib');
  check('what is playing is per device', session.current.videoId === 'a');
  check('so is the transport', session.transport === 'playing');
  check('so is the view', session.view === 'queue');
  check('so is the volume', session.volume === 40);
  check('and nothing is in both halves',
    Object.keys(library).every((k) => !(k in session)));

  const odd = splitDoc({ somethingNew: 1 });
  check('an unknown key defaults to per-device, not shared', odd.session.somethingNew === 1);
}

async function isolation() {
  console.log('\n[2] two devices, one account');

  const { env } = fakeDb();
  await saveLibrary(env, 1, { playlists: [{ id: 'p1' }], taste: { A: 0.5 } });

  await saveDevice(env, 1, 'phone', { current: { videoId: 'phone-track' }, transport: 'playing', view: 'queue' });
  await saveDevice(env, 1, 'desktop', { current: null, transport: 'idle', view: 'home' });

  const phone = await loadDoc(env, 1, 'phone');
  const desk = await loadDoc(env, 1, 'desktop');

  check('the phone has its track', phone.doc.current?.videoId === 'phone-track');
  check('the desktop does not', desk.doc.current === null, String(desk.doc.current));
  check('the desktop keeps its own view', desk.doc.view === 'home' && phone.doc.view === 'queue');
  check('both read the same playlists',
    phone.doc.playlists[0].id === 'p1' && desk.doc.playlists[0].id === 'p1');
  check('both read the same taste', desk.doc.taste.A === 0.5);

  const fresh = await loadDoc(env, 1, 'tablet');
  check('a device that never played starts empty', fresh.doc.current === undefined);
  check('but still sees the account data', fresh.doc.playlists[0].id === 'p1');
}

async function migration() {
  console.log('\n[3] an existing single-blob row');

  const { env, lib } = fakeDb();
  lib.set(1, JSON.stringify({
    playlists: [{ id: 'p1' }],
    taste: { A: 0.5 },
    current: { videoId: 'legacy-track' },
    transport: 'playing',
    view: 'mix',
  }));

  const first = await loadDoc(env, 1, 'phone');
  check('the first device inherits the playback that was already there',
    first.doc.current?.videoId === 'legacy-track');
  check('and the library', first.doc.playlists[0].id === 'p1');

  const again = await loadDoc(env, 1, 'phone');
  check('and still has it on the next poll', again.doc.current?.videoId === 'legacy-track',
    String(again.doc.current?.videoId));

  const rewritten = JSON.parse(lib.get(1));
  check('the shared row is rewritten without playback',
    !('current' in rewritten) && !('transport' in rewritten) && !('view' in rewritten),
    Object.keys(rewritten).join(','));
  check('the library survives the rewrite',
    rewritten.playlists[0].id === 'p1' && rewritten.taste.A === 0.5);

  const second = await loadDoc(env, 1, 'desktop');
  check('a device arriving afterwards does not inherit it', second.doc.current === undefined);
  check('but gets the library', second.doc.playlists[0].id === 'p1');
  check('the row is left alone the second time',
    JSON.parse(lib.get(1)).current === undefined);
}

await partition();
await isolation();
await migration();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
