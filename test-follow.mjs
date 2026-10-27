import { createPlayer } from './functions/_lib/player.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

// Following an artist is the same list the mix is built from, so these assert
// the list and the visible consequences of it — not the search that follows,
// which is fired in the background and needs the network.

console.log('\n[0] following');

const p = createPlayer({ initial: null, trending: [], regionName: 'X' });
let snap = await p.dispatch({ cmd: 'followArtist', name: 'Drake', on: true });

check('the artist is on the list', snap.selectedArtists.includes('Drake'), JSON.stringify(snap.selectedArtists));
check('the first-run gate is settled', snap.artistGate === false);
check('and the status says so', /Following Drake/.test(snap.status), snap.status);

snap = await p.dispatch({ cmd: 'followArtist', name: 'Drake', on: true });
check('following twice does not duplicate it',
  snap.selectedArtists.filter((a) => a === 'Drake').length === 1, JSON.stringify(snap.selectedArtists));

snap = await p.dispatch({ cmd: 'followArtist', name: 'Drake' });
check('with no explicit state it toggles off', !snap.selectedArtists.includes('Drake'), JSON.stringify(snap.selectedArtists));

snap = await p.dispatch({ cmd: 'followArtist', name: 'Drake', on: false });
check('unfollowing someone you do not follow changes nothing', snap.selectedArtists.length === 0);

snap = await p.dispatch({ cmd: 'followArtist', name: '   ' });
check('a blank name is ignored', snap.selectedArtists.length === 0);

console.log('\n[1] the mix follows the list');

const two = createPlayer({ initial: null, trending: [], regionName: 'X' });
await two.dispatch({ cmd: 'followArtist', name: 'SZA', on: true });
snap = await two.dispatch({ cmd: 'followArtist', name: 'Kendrick Lamar', on: true });
check('two follows, two artists', snap.selectedArtists.length === 2, JSON.stringify(snap.selectedArtists));
check('the mix reports it is building from both',
  /Building|alternating/.test(snap.status) || snap.mixLoading === true, snap.status);

console.log('\n[2] the last unfollow');

const last = createPlayer({
  initial: { artists: ['SZA'], mix: [{ videoId: 'aaaaaaaaaaa', title: 'Snooze', artist: 'SZA' }] },
  trending: [],
  regionName: 'X',
});
check('the mix started with something in it', last.snapshot().mixCount === 1, String(last.snapshot().mixCount));

snap = await last.dispatch({ cmd: 'followArtist', name: 'SZA', on: false });
check('unfollowing the last artist empties the mix', snap.mixCount === 0, String(snap.mixCount));
check('and the list is empty', snap.selectedArtists.length === 0);

console.log('\n[3] the ceiling');

const many = Array.from({ length: 40 }, (_, i) => `Artist ${i}`);
const full = createPlayer({ initial: { artists: many }, trending: [], regionName: 'X' });
snap = await full.dispatch({ cmd: 'followArtist', name: 'One Too Many', on: true });

check('40 is the limit', snap.selectedArtists.length === 40, String(snap.selectedArtists.length));
check('the 41st is refused', !snap.selectedArtists.includes('One Too Many'));
check('and it says why', /40/.test(snap.status), snap.status);

snap = await full.dispatch({ cmd: 'followArtist', name: 'Artist 0', on: false });
check('unfollowing still works at the limit', snap.selectedArtists.length === 39, String(snap.selectedArtists.length));

console.log('\n[4] it survives a reload');

const saved = p.serialize();
check('the list is part of the document', Array.isArray(saved.artists), typeof saved.artists);

const restored = createPlayer({ initial: { artists: ['Drake', 'SZA'] }, trending: [], regionName: 'X' });
check('and comes back on the next load',
  restored.snapshot().selectedArtists.join(',') === 'Drake,SZA',
  restored.snapshot().selectedArtists.join(','));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
