import { viewCount, outranks, rankCandidate } from './functions/_lib/innertube.js';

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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
