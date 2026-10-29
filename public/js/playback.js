// Pure playback decisions, kept out of app.js so they can be tested without a
// browser. Both of these exist because of one bug: coming back to a
// backgrounded tab restarted the track that had already finished.

// Whether a snapshot naming the track we just finished should be adopted.
//
// The cascade can leave `current` pointing at the finished track while radio
// loads — the server is saying "nothing new yet", not "play that again".
// Adopting it restarts the song. Only a real play() bumps playSeq, which is
// what repeat-one does.
export function shouldAdopt(sameTrack, playSeq, endedSeq) {
  if (!sameTrack) return true;
  if (!Number.isFinite(playSeq)) return true;
  return playSeq > endedSeq;
}

// A finished track should only be rewound and replayed when the server started
// *this* track again — that is repeat-one. A snapshot that merely reports the
// same state is a poll, and replaying on it is what restarted the song you had
// already heard.
//
// The signal is the play sequence, not the revision. rev moves for every
// command — a view change, a volume nudge, a lyrics lookup — while playSeq
// moves only when play() runs. Gating on rev meant that a track sitting in its
// last quarter-second was sent back to zero by whatever snapshot happened to
// land there, so it never reached 'ended' and never advanced: it played again
// instead of moving on.
export function shouldReplay(finished, playSeq, endedSeq) {
  if (!finished) return true;
  if (!Number.isFinite(playSeq)) return true;
  return playSeq > endedSeq;
}

// Where a reloaded or discarded tab should resume. Null means start from the
// top: no memory of this track, or it was close enough to the end that
// resuming would just replay the last few seconds.
export function resumePoint(saved, duration) {
  if (!saved || typeof saved.t !== 'number' || !Number.isFinite(saved.t)) return null;
  if (!Number.isFinite(duration) || duration <= 0) return null;
  if (saved.t <= 1) return null;
  if (saved.t >= duration - 3) return null;
  return saved.t;
}
