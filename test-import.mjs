import { parseCsv, parsePlaylistExport } from './public/js/spotify.js';
import { createPlayer } from './functions/_lib/player.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

// The header Exportify writes today, straight from its README.
const EXPORTIFY = [
  'Track URI,ISRC,Track Name,Album Name,Artist Name(s),Release Date,Duration (ms),Popularity,Explicit,Added By,Added At,Genres,Record Label',
  'spotify:track:1,US1,luther,GNX,"Kendrick Lamar, SZA",2024-11-22,178000,90,false,me,2024-11-23T00:00:00Z,rap,pgLang',
  'spotify:track:2,US2,"Not Like Us",,"Kendrick Lamar",2024-05-04,275000,95,true,me,2024-05-05T00:00:00Z,rap,Interscope',
].join('\n');

console.log('\n[0] a file exported by Exportify');

const a = parsePlaylistExport(EXPORTIFY);
check('both tracks are read', a.rows.length === 2, String(a.rows.length));
check('title', a.rows[0]?.title === 'luther', a.rows[0]?.title);
check('a quoted artist keeps its comma', a.rows[0]?.artist === 'Kendrick Lamar, SZA', a.rows[0]?.artist);
check('album', a.rows[0]?.album === 'GNX', a.rows[0]?.album);
check('milliseconds become seconds', a.rows[0]?.dur === 178, String(a.rows[0]?.dur));
check('an empty column stays empty', a.rows[1]?.album === '', JSON.stringify(a.rows[1]?.album));
check('the second row survives the blank field', a.rows[1]?.dur === 275, String(a.rows[1]?.dur));

console.log('\n[1] quoted CSV, done properly');

const csv = parseCsv('a,"b,c","d""e"\r\n"f\ng",h,i');
check('a comma inside quotes is not a separator', csv[0]?.[1] === 'b,c', csv[0]?.[1]);
check('"" is one quote', csv[0]?.[2] === 'd"e', csv[0]?.[2]);
check('a newline inside quotes stays in the field', csv[1]?.[0] === 'f\ng', JSON.stringify(csv[1]?.[0]));
check('the row after it is still a row', csv[1]?.[2] === 'i', csv[1]?.[2]);

const bom = parsePlaylistExport('\uFEFFTrack Name,Artist Name(s)\r\nSong,Artist\r\n');
check('a byte-order mark does not break the header', bom.rows.length === 1 && bom.rows[0].title === 'Song');

console.log('\n[2] header variants');

const old = parsePlaylistExport(
  'Track URI,Track Name,Artist Name,Album Name,Duration (ms)\nspotify:track:3,Ordinary,Alex Warren,Ordinary,187000',
);
check('the older header works too', old.rows[0]?.title === 'Ordinary' && old.rows[0]?.dur === 187);

const reordered = parsePlaylistExport(
  'Duration (ms),Artist Name(s),Track Name,Album Name\n176000,ROSÉ & Bruno Mars,APT.,APT.',
);
check('columns are found by name, not position',
  reordered.rows[0]?.title === 'APT.' && reordered.rows[0]?.dur === 176);

const plain = parsePlaylistExport('Artist - Title\nDrake - Cold Shoulder');
check('a plain "Artist - Title" list still works',
  plain.rows.length === 1 && plain.rows[0].title === 'Cold Shoulder' && plain.rows[0].artist === 'Drake',
  JSON.stringify(plain.rows[0]));

console.log('\n[3] durations in whatever form they arrive');

const durs = parsePlaylistExport('Track Name,Artist Name(s),Duration\na,A,178\nb,B,2:58\nc,C,178000\nd,D,');
check('seconds', durs.rows[0]?.dur === 178, String(durs.rows[0]?.dur));
check('mm:ss', durs.rows[1]?.dur === 178, String(durs.rows[1]?.dur));
check('milliseconds', durs.rows[2]?.dur === 178, String(durs.rows[2]?.dur));
check('an unreadable length is 0, not NaN', durs.rows[3]?.dur === 0, String(durs.rows[3]?.dur));

console.log('\n[4] a JSON export');

const json = parsePlaylistExport(JSON.stringify([
  { name: 'luther', artists: [{ name: 'Kendrick Lamar' }, { name: 'SZA' }], album: { name: 'GNX' }, duration_ms: 178000 },
  { title: 'Ordinary', artist: 'Alex Warren', duration: 187 },
]));
check('objects are read', json.rows.length === 2, String(json.rows.length));
check('artist objects are joined', json.rows[0]?.artist === 'Kendrick Lamar, SZA', json.rows[0]?.artist);
check('album objects are unwrapped', json.rows[0]?.album === 'GNX', json.rows[0]?.album);
check('duration_ms', json.rows[0]?.dur === 178, String(json.rows[0]?.dur));

console.log('\n[5] cleaning up a real-world file');

const messy = parsePlaylistExport([
  'Track Name,Artist Name(s),Duration (ms)',
  'Song,Artist,1000',
  'song,artist,1000',
  ',Nobody,1000',
  'Other,Someone,2000',
].join('\n'));
check('a row with no title is dropped', messy.rows.length === 2, String(messy.rows.length));
check('the same song twice is one row', messy.rows[0]?.title === 'Song');
check('and it says how many were dropped', messy.skipped === 1, String(messy.skipped));

const capped = parsePlaylistExport(EXPORTIFY, 1);
check('the limit is respected', capped.rows.length === 1, String(capped.rows.length));

console.log('\n[6] the import command');

const A = { videoId: 'aaaaaaaaaaa', title: 'A', artist: 'x', durationSec: 100 };
const B = { videoId: 'bbbbbbbbbbb', title: 'B', artist: 'y', durationSec: 200 };

const p = createPlayer({ initial: null, trending: [], regionName: 'X' });
let snap = await p.dispatch({ cmd: 'playlistImport', name: 'From Spotify', tracks: [A, B, { ...A }] });

check('one playlist is created', snap.playlists.length === 1, String(snap.playlists.length));
check('under the name it was given', snap.playlists[0].name === 'From Spotify', snap.playlists[0].name);
check('duplicate video ids collapse', snap.playlists[0].count === 2, String(snap.playlists[0].count));
check('and the client is told which one it is',
  snap.lastPlaylistId === snap.playlists[0].id, snap.lastPlaylistId);

const full = p.fullPlaylist(snap.lastPlaylistId);
check('the tracks are really in it', full?.tracks?.length === 2, String(full?.tracks?.length));

snap = await p.dispatch({ cmd: 'playlistImport', name: 'From Spotify', tracks: [B] });
check('a second import with the same name gets a suffix',
  snap.playlists[1].name === 'From Spotify (2)', snap.playlists[1].name);

const before = snap.playlists.length;
snap = await p.dispatch({ cmd: 'playlistImport', name: 'Empty', tracks: [] });
check('an empty import creates nothing', snap.playlists.length === before, String(snap.playlists.length));
check('and does not claim a playlist id', snap.lastPlaylistId === '', snap.lastPlaylistId);

snap = await p.dispatch({ cmd: 'playlistImport', name: 'Junk', tracks: [{ title: 'no id' }, null] });
check('tracks with no video id are refused', snap.playlists.length === before);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
