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

// A finished track should only be rewound and replayed when the server has
// said something new since it ended — that is repeat-one. A snapshot carrying
// the same revision is just a poll, and replaying on it is what restarted the
// song you had already heard.
export function shouldReplay(finished, rev, endedRev) {
  if (!finished) return true;
  if (!Number.isFinite(rev)) return true;
  return rev > endedRev;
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
