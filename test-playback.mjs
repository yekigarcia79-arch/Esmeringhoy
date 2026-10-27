import { shouldReplay, resumePoint } from './public/js/playback.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

console.log('\n[1] when a finished track may be replayed');

check('a track still playing is never rewound', shouldReplay(false, 10, 10) === true);
check('a finished track on the same revision is not replayed',
  shouldReplay(true, 10, 10) === false, 'this was the bug');
check('a poll that arrives late with an older revision is not replayed',
  shouldReplay(true, 9, 10) === false);
check('repeat-one is allowed: the server moved on', shouldReplay(true, 11, 10) === true);
check('a snapshot with no revision falls back to playing',
  shouldReplay(true, NaN, 10) === true);
check('the very first track of a session can end and repeat',
  shouldReplay(true, 0, -1) === true);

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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
