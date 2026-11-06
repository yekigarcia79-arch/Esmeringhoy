// Spotify embed import: URL parsing + __NEXT_DATA__ track extraction.
import { spotifyEntityId, parseSpotifyEmbed, fetchSpotifyPlaylist } from './functions/_lib/spotify-embed.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

console.log('\n[spotify-embed]');

check('open.spotify.com playlist link parses', spotifyEntityId('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=x')?.id === '37i9dQZF1DXcBWIGoYBM5M');
check('embed link parses', spotifyEntityId('https://embed.spotify.com/album/4aawyAB9vmqN3uQ7FjRGTy')?.type === 'album');
check('spotify: URI parses', spotifyEntityId('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M')?.id === '37i9dQZF1DXcBWIGoYBM5M');
check('foreign host rejected', spotifyEntityId('https://example.com/playlist/37i9dQZF1DXcBWIGoYBM5M') === null);
check('garbage rejected', spotifyEntityId('not a link') === null);

const fixtureJson = JSON.stringify({
  props: { pageProps: { state: { data: { entity: {
    type: 'playlist', title: 'Test Mix', trackList: [
      { title: 'Stop The Wedding!', subtitle: 'Ashe', duration: 198840, isPlayable: true },
      { title: 'Loser', subtitle: 'Tame Impala', duration: 223069, isPlayable: true },
      { title: 'Loser', subtitle: 'Tame Impala', duration: 223069, isPlayable: true },
      { title: '', subtitle: 'Nobody', duration: 1000 },
    ],
  } } } } },
});
const fixture = `<!DOCTYPE html><html><head></head><body>
<script id="__NEXT_DATA__" type="application/json">${fixtureJson}</script>
</body></html>`;

const parsed = parseSpotifyEmbed(fixture);
check('fixture name', parsed.name === 'Test Mix', parsed.name);
check('fixture rows (dedupe + skip empties)', parsed.rows.length === 2, String(parsed.rows.length));
check('fixture first row', parsed.rows[0]?.title === 'Stop The Wedding!' && parsed.rows[0]?.artist === 'Ashe' && parsed.rows[0]?.dur === 199, JSON.stringify(parsed.rows[0]));
check('fixture second row', parsed.rows[1]?.title === 'Loser' && parsed.rows[1]?.dur === 223);

let threw = false;
try { parseSpotifyEmbed('<html>no data</html>'); } catch { threw = true; }
check('missing state throws', threw);

try {
  const live = await fetchSpotifyPlaylist('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M');
  check('live embed fetch', live.rows.length > 5 && live.rows[0]?.title?.length > 0, `${live.name} · ${live.rows.length} tracks`);
} catch (e) {
  console.log(`  SKIP  live embed fetch (${e.message})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
