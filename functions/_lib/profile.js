/**
 * Profile fields: the display name and the profile picture.
 *
 * Both are validated here rather than in the route so the rules are pure
 * functions the test suite can exercise without a Worker. The picture is
 * stored as a data URL in the users row: the app crops it to a 256 px square
 * before upload, so it is small, it travels with the account to every client,
 * and it needs no bucket or signed URL to serve.
 */

export const MAX_NAME = 40;
/** Decoded bytes. A 256 px JPEG is 10–30 KB; this leaves room for a PNG. */
export const MAX_AVATAR_BYTES = 200 * 1024;
/** The data URL as sent: base64 is 4/3 of the bytes plus the prefix. */
export const MAX_AVATAR_CHARS = 300 * 1024;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * A display name is free text, so the only rules are the ones that keep it
 * from breaking a layout or a log line: no control characters, one space
 * between words, and a length a header can show. An empty name is valid and
 * means "show the username instead".
 */
export function cleanDisplayName(raw) {
  const text = String(raw ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return { ok: true, name: null };
  if (text.length > MAX_NAME) {
    return { ok: false, error: `Keep the name to ${MAX_NAME} characters or fewer.` };
  }
  return { ok: true, name: text };
}

const DATA_URL = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

// The declared type is not trusted on its own: the first bytes have to be the
// signature of the format the data URL claims, otherwise the route would serve
// whatever was uploaded under an image content type.
function sniffsAs(mime, binary) {
  const b = (i) => binary.charCodeAt(i);
  if (mime === 'image/jpeg') return b(0) === 0xff && b(1) === 0xd8 && b(2) === 0xff;
  if (mime === 'image/png') return b(0) === 0x89 && b(1) === 0x50 && b(2) === 0x4e && b(3) === 0x47;
  if (mime === 'image/webp') {
    return b(0) === 0x52 && b(1) === 0x49 && b(2) === 0x46 && b(3) === 0x46
      && b(8) === 0x57 && b(9) === 0x45 && b(10) === 0x42 && b(11) === 0x50;
  }
  return false;
}

export function parseAvatarDataUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, error: 'No picture was sent.' };
  if (text.length > MAX_AVATAR_CHARS) {
    return { ok: false, error: 'That picture is too large. Pick a smaller one.' };
  }
  const match = DATA_URL.exec(text);
  if (!match) return { ok: false, error: 'That file is not a JPEG, PNG or WebP image.' };
  const mime = match[1];
  let binary;
  try {
    binary = atob(match[2]);
  } catch {
    return { ok: false, error: 'That picture could not be read.' };
  }
  if (!binary.length) return { ok: false, error: 'That picture is empty.' };
  if (binary.length > MAX_AVATAR_BYTES) {
    return { ok: false, error: 'That picture is too large. Pick a smaller one.' };
  }
  if (!sniffsAs(mime, binary)) {
    return { ok: false, error: 'That file is not a JPEG, PNG or WebP image.' };
  }
  return { ok: true, mime, dataUrl: `data:${mime};base64,${match[2]}`, bytes: binary.length };
}

/** The stored data URL as the bytes the avatar route answers with. */
export function avatarBytes(dataUrl) {
  const parsed = parseAvatarDataUrl(dataUrl);
  if (!parsed.ok) return null;
  const binary = atob(parsed.dataUrl.slice(parsed.dataUrl.indexOf(',') + 1));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** The URL a client loads the picture from. `v` changes with every upload. */
export function avatarUrl(username, avatarAt) {
  return `/api/avatar/${encodeURIComponent(username)}?v=${Number(avatarAt) || 0}`;
}
