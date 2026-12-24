import { viewCount, outranks, rankCandidate, bestMatch, extractTracks } from './functions/_lib/innertube.js';
import { parseSearch, scoreResult, youTubeId, pickBest } from './functions/_lib/imvdb.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

console.log('\n[0] reading a view count');

check('"5.2M views"', viewCount('5.2M views') === 5_200_000, String(viewCount('5.2M views')));
check('"1.9B views"', viewCount('1.9B views') === 1_900_000_000, String(viewCount('1.9B views')));
check('"581 views"', viewCount('581 views') === 581, String(viewCount('581 views')));
check('"1,234 views"', viewCount('1,234 views') === 1234, String(viewCount('1,234 views')));
check('"3.2M plays" counts too', viewCount('3.2M plays') === 3_200_000, String(viewCount('3.2M plays')));
check('an album name is not a count', viewCount('GNX') === 0, String(viewCount('GNX')));
check('an empty string is 0, not NaN', viewCount('') === 0 && Number.isFinite(viewCount('')));

console.log('\n[1] what makes a candidate the right upload');

const song = (t, a) => rankCandidate(t, 'luther', 'Kendrick Lamar & SZA', true, 178);
const mv = song({ title: 'luther', artist: 'Kendrick Lamar & SZA', durationSec: 312, views: 69_000_000 });
const audio = song({ title: 'luther', artist: 'Kendrick Lamar & SZA', durationSec: 178, views: 184_000_000 });
const cover = song({ title: 'luther (Lyrics)', artist: 'Rap Samurai', durationSec: 178, views: 18_000_000 });
const other = song({ title: 'All The Stars', artist: 'Kendrick Lamar & SZA', durationSec: 235, views: 765_000_000 });

check('the music video scores: artist + title', mv.score === 3, String(mv.score));
check('a third-party lyric upload does not match the artist', cover.score === 1, String(cover.score));
check('a different song by the same artist only matches the artist', other.score === 2, String(other.score));
check('a lyric upload is not clean', cover.clean === false);
check('the video is longer than the song', mv.videoish === true);
check('the song-length upload is not', audio.videoish === false);
check('the artist\'s own channel is exact', mv.exact === true);

console.log('\n[2] the order');

const beat = (a, b) => outranks(a, b, true, 178);

check('a better name wins over popularity', beat(mv, other), 'score first');
check('a clean upload beats a lyric re-upload', beat(mv, cover));
check('the longer upload beats the song-length one when views are close',
  beat(mv, audio), '69M vs 184M is not enough to flip it');
check('an exact channel beats a fan upload of the same song',
  beat(mv, { ...mv, exact: false, views: 999_000_000 }));

console.log('\n[3] popularity is the fallback');

// The real case this exists for: Lady Gaga & Bruno Mars, where the official
// video is the same length as the song and a longer upload is not it.
const official = rankCandidate(
  { title: 'Die With A Smile', artist: 'Lady Gaga & Bruno Mars', durationSec: 253, views: 1_900_000_000 },
  'Die With A Smile', 'Lady Gaga & Bruno Mars', true, 252,
);
const longer = rankCandidate(
  { title: 'Die With A Smile', artist: 'Lady Gaga & Bruno Mars', durationSec: 282, views: 98_000_000 },
  'Die With A Smile', 'Lady Gaga & Bruno Mars', true, 252,
);

check('the longer one looks more like a video', longer.videoish === true && official.videoish === false);
check('but 19x the audience wins', outranks(official, longer, true, 252), '1.9B vs 98M');
check('and the reverse does not hold', !outranks(longer, official, true, 252));

check('a 2x gap does not flip it', !outranks({ ...official, views: 138_000_000 }, longer, true, 252));
check('a 3x gap does', outranks({ ...official, views: 294_000_000 }, longer, true, 252));

console.log('\n[4] songs are picked by name and length, not by audience');

const pickSong = (t) => rankCandidate(t, 'luther', 'Kendrick Lamar & SZA', false, 178);
const right = pickSong({ title: 'luther', artist: 'Kendrick Lamar & SZA', durationSec: 178 });
const live = pickSong({ title: 'luther', artist: 'Kendrick Lamar & SZA', durationSec: 240, views: 5_000_000 });

check('a song is never "video-ish"', right.videoish === false && live.videoish === false);
check('the closest length wins', outranks(right, live, false, 178));
check('an (Audio) title is not clean', pickSong({ title: 'Snooze (Audio)', artist: 'SZA', durationSec: 204 }).clean === false);

console.log('\n[5] the wrong video, and the wrong length');

const weeknd = (t) => rankCandidate(t, 'Out of Time', 'The Weeknd', true, 214);
const realVideo = weeknd({ title: 'Out of Time (Official Video)', artist: 'The Weeknd', durationSec: 234, views: 172_000_000 });
const loop = weeknd({ title: 'Out of Time (1 hour loop)', artist: 'The Weeknd', durationSec: 3600, views: 9_000_000 });
const liveTake = weeknd({ title: 'Out of Time (Live at SoFi Stadium)', artist: 'The Weeknd', durationSec: 260, views: 4_000_000 });
const otherSong = weeknd({ title: 'Time', artist: 'The Weeknd', durationSec: 210, views: 300_000_000 });

check('the real video fits the song length', realVideo.fits === true);
check('an hour-long loop does not fit', loop.fits === false);
check('a loop is not a clean title', loop.clean === false);
check('a live version is not clean', liveTake.clean === false);
check('a different song does not match the title', otherSong.score === 2, String(otherSong.score));
check('the real video beats the loop despite fewer views', outranks(realVideo, loop, true, 214));
check('and beats the different song', outranks(realVideo, otherSong, true, 214));

console.log('\n[6] the name has to be the name');

const named = (t) => rankCandidate(t, 'Out of Time', 'The Weeknd', true, 214);
check('a decorated official video still matches',
  named({ title: 'Out of Time (Official Video)', artist: 'The Weeknd', durationSec: 234 }).score === 3);
check('an artist-prefixed title matches',
  named({ title: 'The Weeknd - Out of Time', artist: 'The Weeknd', durationSec: 234 }).score === 3);
check('a 4K tag on the end does not hide it',
  named({ title: 'Out of Time (Official Video) [4K]', artist: 'The Weeknd', durationSec: 234 }).score === 3);
check('a longer title that only starts with the name does not',
  rankCandidate({ title: 'Sana All', artist: 'The Weeknd', durationSec: 214 }, 'Sana', 'The Weeknd', true, 214).score === 2);
check('a bracketed subtitle is the song',
  rankCandidate({ title: "Rawstarr 'Til I Die (Batang Pasaway)", artist: 'Psychedelic Boyz', durationSec: 242 },
    'Batang Pasaway', 'Psychedelic Boyz', true, 240).score === 3);
check('a title that only ends with the name does not',
  rankCandidate({ title: 'Autumn Leaves', artist: 'The Weeknd', durationSec: 214 }, 'Leaves', 'The Weeknd', true, 214).score === 2);

console.log('\n[7] IMVDb, the catalogue of music videos');

const SEARCH_HTML = `
<a class="srTop" href="https://imvdb.com/video/the-weeknd/out-of-time">
 <span class="srTopThumb"><img src="x.jpg" alt=""></span>
 <span class="srTopText">
  <span class="srKind">Video</span>
  <strong class="srTopTitle">Out of Time <span class="srYear">(2022)</span></strong>
  <span class="srTopSub">The Weeknd</span>
  <span class="srDirs"><em>Dir.</em> Cliqua</span>
 </span>
</a>
<a class="srVideo" href="https://imvdb.com/video/the-weeknd/out-of-time">
 <strong class="srTitle">Out of Time <span class="srYear">(2022)</span></strong>
 <span class="srSub">The Weeknd</span>
</a>
<a class="srVideo" href="https://imvdb.com/video/someone-else/out-of-time">
 <strong class="srTitle">Out of Time <span class="srYear">(2019)</span></strong>
 <span class="srSub">Someone Else</span>
</a>
<a class="srVideo" href="https://imvdb.com/video/the-weeknd/time">
 <strong class="srTitle">Time <span class="srYear">(2011)</span></strong>
 <span class="srSub">The Weeknd</span>
</a>`;

const found = parseSearch(SEARCH_HTML);
check('the top result and the grid are one entry', found.length === 3, String(found.length));
check('the year is not part of the name', found[0].title === 'Out of Time', found[0].title);
check('the artist comes with it', found[0].artist === 'The Weeknd', found[0].artist);
check('the right entry wins', scoreResult(found[0], 'Out of Time', 'The Weeknd') > scoreResult(found[1], 'Out of Time', 'The Weeknd'));
check('a right artist cannot rescue a wrong name',
  scoreResult(found[2], 'Out of Time', 'The Weeknd') < 20, String(scoreResult(found[2], 'Out of Time', 'The Weeknd')));
check('a decorated name still matches',
  scoreResult({ title: 'Out of Time (Official Video)', artist: 'The Weeknd' }, 'Out of Time', 'The Weeknd') >= 20);

const VIDEO_HTML = '<meta property="og:video" content="http://www.youtube.com/v/2fDzCWNS3ig?version=3&amp;autohide=1">';
check('the upload id comes off the page', youTubeId(VIDEO_HTML) === '2fDzCWNS3ig', youTubeId(VIDEO_HTML));
check('a watch link works too', youTubeId('<a href="https://www.youtube.com/watch?v=2fDzCWNS3ig">x</a>') === '2fDzCWNS3ig');
check('a page with no upload has no id', youTubeId('<p>nothing</p>') === '');

check('the lookup picks the right entry', pickBest(found, 'Out of Time', 'The Weeknd')?.url === 'https://imvdb.com/video/the-weeknd/out-of-time');
check('a title that only shares a word is no entry at all',
  pickBest([{ url: 'https://imvdb.com/video/the-weeknd/time', title: 'Time', artist: 'The Weeknd' }], 'Out of Time', 'The Weeknd') === null);

const versions = [
  { url: 'https://imvdb.com/video/billie-eilish/birds-of-a-feather/2', title: 'Birds of a Feather (BILLIE BY FINNEAS)', artist: 'Billie Eilish' },
  { url: 'https://imvdb.com/video/billie-eilish/birds-of-a-feather', title: 'Birds of a Feather (Version 1)', artist: 'Billie Eilish' },
];
check('the unnumbered page is the main video',
  pickBest(versions, 'Birds of a Feather', 'Billie Eilish')?.url === 'https://imvdb.com/video/billie-eilish/birds-of-a-feather');

console.log('\n[8] a lyric re-upload is not the video');

const pool = [
  { videoId: 'sped', title: 'Song [ sped up ] lyrics', artist: 'Channel', durationSec: 200 },
  { videoId: 'cover', title: 'Song (Piano Tutorial)', artist: 'Channel', durationSec: 200 },
];
check('a pool of lyric uploads has no video', bestMatch(pool, 'Song', 'Artist', true, 200) === null);
check('a clean upload in the same pool is the video',
  bestMatch([...pool, { videoId: 'real', title: 'Song (Official Video)', artist: 'Artist', durationSec: 230 }], 'Song', 'Artist', true, 200)?.videoId === 'real');
check('the reverse lookup still accepts an audio upload',
  bestMatch([{ videoId: 'audio', title: 'Song (Audio)', artist: 'Artist', durationSec: 200 }], 'Song', 'Artist', false, 200)?.videoId === 'audio');

console.log('\n[9] the web search page rows');

const row = (cols) => ({
  playlistItemData: { videoId: 'vid00000001' },
  flexColumns: cols.map((text) => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text }] } } })),
});
const htmlSong = extractTracks({ a: { musicResponsiveListItemRenderer: row(['Euphoria', 'Song \u2022 Maero, Djy Biza & MDU a.k.a TRP', '22K plays']) } })[0];
check('the kind is not the artist', htmlSong.artist === 'Maero, Djy Biza & MDU a.k.a TRP', htmlSong.artist);
check('the third column is the play count', htmlSong.views === 22000 && htmlSong.plays === '22K plays', htmlSong.plays);
const htmlVideo = extractTracks({ a: { musicResponsiveListItemRenderer: row(['Euphoria', 'Video \u2022 Kai Straw \u2022 150K views']) } })[0];
check('a video row keeps its artist', htmlVideo.artist === 'Kai Straw', htmlVideo.artist);
check('and its view count', htmlVideo.views === 150000, String(htmlVideo.views));
const apiSong = extractTracks({ a: { musicResponsiveListItemRenderer: row(['24K Magic', 'Bruno Mars \u2022 24K Magic \u2022 3:46']) } })[0];
check('a JSON song row is unchanged', apiSong.artist === 'Bruno Mars' && apiSong.album === '24K Magic' && apiSong.durationSec === 226, `${apiSong.artist} | ${apiSong.album} | ${apiSong.durationSec}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
