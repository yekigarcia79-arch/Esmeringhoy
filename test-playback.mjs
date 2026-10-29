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

check('the sequence survives a round trip through the document',
  createPlayer({ initial: p.serialize(), trending: [], regionName: 'X' }).S.playSeq === 3);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
