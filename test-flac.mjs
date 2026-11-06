// FLAC serving: genuine stored assets only, Range support, clean 404s.
import { proxyFlac } from './functions/_lib/stream.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

const FLAC_BYTES = new Uint8Array([102, 76, 97, 67, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
const ID = 'dQw4w9WgXcQ';

function mockBucket() {
  const objects = new Map([[ID + '.flac', FLAC_BYTES]]);
  return {
    async head(key) {
      const b = objects.get(key);
      return b ? { size: b.length } : null;
    },
    async get(key, opts) {
      const b = objects.get(key);
      if (!b) return null;
      if (opts?.range) {
        const slice = b.slice(opts.range.offset, opts.range.offset + opts.range.length);
        return { size: slice.length, body: new Response(slice).body };
      }
      return { size: b.length, body: new Response(b).body };
    },
  };
}

const req = (method, headers = {}) => new Request(`https://x/api/stream/${ID}?codec=flac`, { method, headers });

console.log('\n[flac]');

const noBucket = await proxyFlac(req('GET'), ID, {});
check('without an R2 binding it 404s cleanly', noBucket.status === 404, String(noBucket.status));

const env = { FLAC: mockBucket() };

const badId = await proxyFlac(req('GET'), '../evil', env);
check('bad id is refused', badId.status === 400, String(badId.status));

const miss = await proxyFlac(req('GET'), 'aaaaaaaaaaa', env);
check('missing asset 404s (desktop falls back to M4A)', miss.status === 404, String(miss.status));

const full = await proxyFlac(req('GET'), ID, env);
check('full GET serves audio/flac', full.status === 200 && full.headers.get('content-type') === 'audio/flac', `${full.status}`);
const buf = new Uint8Array(await full.arrayBuffer());
check('bytes are the stored FLAC object', buf.length === FLAC_BYTES.length && buf[0] === 102 && buf[3] === 67);

const ranged = await proxyFlac(req('GET', { range: 'bytes=4-7' }), ID, env);
check('Range GET answers 206 with content-range', ranged.status === 206 && ranged.headers.get('content-range') === `bytes 4-7/${FLAC_BYTES.length}`, `${ranged.status} ${ranged.headers.get('content-range')}`);

const oob = await proxyFlac(req('GET', { range: 'bytes=9999-10000' }), ID, env);
check('out-of-range answers 416', oob.status === 416, String(oob.status));

const head = await proxyFlac(req('HEAD'), ID, env);
check('HEAD reports the size with no body', head.status === 200 && head.headers.get('content-length') === String(FLAC_BYTES.length), `${head.status}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
