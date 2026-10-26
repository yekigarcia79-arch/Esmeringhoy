// Access rules, as pure functions.
//
// Kept out of the router on purpose: each of these answers a question about
// data it is handed, so they can be exercised without a server, a database or
// a clock. The router supplies the document and the environment; nothing here
// reaches for either.

// ---- who may stream ---------------------------------------------------------
//
// The stream endpoint used to serve any video id a signed-in caller named,
// which made it a general-purpose relay for YouTube audio: an account was the
// only thing between a stranger and any track on the service, and the id was
// the only thing they had to know.
//
// The allowed set is deliberately narrow. `current` is what the audio element
// is pointed at; `queue` covers the next-track prefetch; `history` covers the
// tail of a track that has just ended and is still finishing its Range
// requests. Search results and the mix are NOT included: the client never
// streams from them directly — playing sets `current` first — so allowing them
// would hand out streaming rights for a hundred tracks per search.
export function mayStream(doc, videoId) {
  if (!doc || typeof doc !== 'object' || !videoId) return false;

  const isIt = (t) => t && typeof t === 'object' && t.videoId === videoId;
  if (isIt(doc.current)) return true;

  for (const list of [doc.queue, doc.history]) {
    if (Array.isArray(list) && list.some(isIt)) return true;
  }
  return false;
}

// ---- who may register -------------------------------------------------------
//
// Registration is the only real limit on who can use the relay, so it is the
// one that has to be adjustable per deployment. `open` is the default and
// matches the behaviour this app shipped with. Existing accounts are never
// affected in any mode: a code sign-in for an address that already has one
// still works, because refusing that would lock people out of their own music.

export const REGISTRATION_MODES = ['open', 'invite', 'closed'];

export function registrationMode(env) {
  const m = String(env?.REGISTRATION || 'open').toLowerCase();
  return REGISTRATION_MODES.includes(m) ? m : 'open';
}

// null when allowed, otherwise the sentence to show the person.
export function registrationRefusal(env, body) {
  const mode = registrationMode(env);
  if (mode === 'open') return null;

  if (mode === 'invite') {
    const want = String(env?.REGISTRATION_INVITE || '');
    const got = String(body?.invite || '');
    // An unset code must not silently mean "invite anyone".
    if (want && got && got === want) return null;
    return 'Registration is invite-only. Enter the invite code, or ask for one.';
  }

  return 'Registration is closed on this server.';
}
