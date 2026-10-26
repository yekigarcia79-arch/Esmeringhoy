export function mayStream(doc, videoId) {
  if (!doc || typeof doc !== 'object' || !videoId) return false;

  const isIt = (t) => t && typeof t === 'object' && t.videoId === videoId;
  if (isIt(doc.current)) return true;

  for (const list of [doc.queue, doc.history]) {
    if (Array.isArray(list) && list.some(isIt)) return true;
  }
  return false;
}

export const REGISTRATION_MODES = ['open', 'invite', 'closed'];

export function registrationMode(env) {
  const m = String(env?.REGISTRATION || 'open').toLowerCase();
  return REGISTRATION_MODES.includes(m) ? m : 'open';
}

export function registrationRefusal(env, body) {
  const mode = registrationMode(env);
  if (mode === 'open') return null;

  if (mode === 'invite') {
    const want = String(env?.REGISTRATION_INVITE || '');
    const got = String(body?.invite || '');
    if (want && got && got === want) return null;
    return 'Registration is invite-only. Enter the invite code, or ask for one.';
  }

  return 'Registration is closed on this server.';
}
