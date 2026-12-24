// Profile rules: the display name and the profile picture.
//
// Pure functions only — no Worker, no database. The route tests live in the
// suites that run against the dev server; these pin the validation that keeps
// a bad name or a non-image out of the users row.

import {
  cleanDisplayName, parseAvatarDataUrl, avatarBytes, avatarUrl,
  MAX_NAME, MAX_AVATAR_BYTES,
} from './functions/_lib/profile.js';
import { publicUser } from './functions/_lib/db.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const JPEG = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50];
const dataUrl = (mime, bytes) => `data:${mime};base64,${b64(bytes)}`;

console.log('\n[0] the display name');

check('a name is trimmed and its inner runs of space collapse',
  cleanDisplayName('  Ada   Lovelace ').name === 'Ada Lovelace');
check('an empty name is valid and means "use the username"',
  cleanDisplayName('   ').ok === true && cleanDisplayName('   ').name === null);
check('a missing name is the same as an empty one',
  cleanDisplayName(undefined).ok === true && cleanDisplayName(undefined).name === null);
check('control characters become spaces, not part of the name',
  cleanDisplayName('Ada\nLovelace\t1791').name === 'Ada Lovelace 1791');
check(`exactly ${MAX_NAME} characters is allowed`, cleanDisplayName('a'.repeat(MAX_NAME)).ok === true);
check(`${MAX_NAME + 1} characters is refused`,
  cleanDisplayName('a'.repeat(MAX_NAME + 1)).ok === false);
check('the refusal names the limit',
  /40/.test(cleanDisplayName('a'.repeat(MAX_NAME + 1)).error || ''));

console.log('\n[1] the picture: what is accepted');

const jpeg = parseAvatarDataUrl(dataUrl('image/jpeg', JPEG));
check('a JPEG data URL is accepted', jpeg.ok === true && jpeg.mime === 'image/jpeg');
check('the bytes are counted', jpeg.bytes === JPEG.length, String(jpeg.bytes));
check('the stored form is the same data URL', jpeg.dataUrl === dataUrl('image/jpeg', JPEG));
check('a PNG data URL is accepted', parseAvatarDataUrl(dataUrl('image/png', PNG)).ok === true);
check('a WebP data URL is accepted', parseAvatarDataUrl(dataUrl('image/webp', WEBP)).ok === true);

console.log('\n[2] the picture: what is refused');

check('an empty body is refused', parseAvatarDataUrl('').ok === false);
check('plain text is refused', parseAvatarDataUrl('hello').ok === false);
check('an SVG is refused — it is a script, not a picture',
  parseAvatarDataUrl(dataUrl('image/svg+xml', [0x3c, 0x73, 0x76, 0x67])).ok === false);
check('a data URL that is not an image is refused',
  parseAvatarDataUrl(dataUrl('text/html', [0x3c, 0x68, 0x74])).ok === false);
check('a PNG declared as a JPEG is refused — the signature has to match',
  parseAvatarDataUrl(dataUrl('image/jpeg', PNG)).ok === false);
check('a JPEG declared as a PNG is refused',
  parseAvatarDataUrl(dataUrl('image/png', JPEG)).ok === false);
check('a WebP declared as a JPEG is refused',
  parseAvatarDataUrl(dataUrl('image/jpeg', WEBP)).ok === false);
check('a base64 payload with junk in it is refused',
  parseAvatarDataUrl('data:image/jpeg;base64,@@@@').ok === false);
check('a picture over the byte ceiling is refused',
  parseAvatarDataUrl(dataUrl('image/jpeg', [...JPEG, ...new Array(MAX_AVATAR_BYTES).fill(0)])).ok === false);

console.log('\n[3] the bytes the avatar route answers with');

const bytes = avatarBytes(dataUrl('image/png', PNG));
check('the bytes come back as a Uint8Array', bytes instanceof Uint8Array);
check('the signature survives the round trip',
  bytes && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47);
check('a stored value that is not a picture yields nothing', avatarBytes('nonsense') === null);

console.log('\n[4] the account object every client sees');

const full = publicUser({
  id: 7, username: 'Ada', email_lc: 'ada@example.com', display_name: 'Ada Lovelace', avatar_at: 1700000000000,
});
check('the id is a number', full.id === 7);
check('the display name is carried', full.displayName === 'Ada Lovelace');
check('the avatar is a URL, not the image', full.avatar === '/api/avatar/Ada?v=1700000000000', String(full.avatar));
check('the email is carried', full.email === 'ada@example.com');

const bare = publicUser({ user_id: 9, username: 'grace', email_lc: null, display_name: null, avatar_at: 0 });
check('a session row (user_id) works too', bare.id === 9);
check('no display name is null, not empty', bare.displayName === null);
check('no picture is null, not a URL', bare.avatar === null);

check('the avatar URL encodes the username', avatarUrl('a b', 3) === '/api/avatar/a%20b?v=3');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
