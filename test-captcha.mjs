// Gate tests. No dependencies: the correct position is found by sweeping,
// which also proves the tolerance window behaves.
//
//   node test-captcha.mjs

const BASE = process.env.BASE || 'http://127.0.0.1:8788';

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
};

// A previous suite (test-otp) shells out to `wrangler d1 execute`, which locks
// the local database for a moment. A request landing in that window fails to
// connect, so retry rather than report a product failure that is really test
// setup.
async function req(url, opts, tries = 4) {
  for (let i = 0; ; i++) {
    try {
      return await fetch(url, opts);
    } catch (e) {
      if (i >= tries) throw e;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
}

const challenge = async () => (await req(`${BASE}/api/captcha`)).json();

const verify = async (body) => {
  const res = await req(`${BASE}/api/captcha/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, cookie: (res.headers.getSetCookie?.() || [])[0] || '' };
};

const run = async () => {
  console.log('\n[1] challenge shape');
  const c = await challenge();
  check('id present', typeof c.id === 'string' && c.id.length > 8);
  check('art is an svg data uri', c.bg.startsWith('data:image/svg+xml') && c.piece.startsWith('data:image/svg+xml'));
  check('piece and canvas sized', c.w === 56 && c.h === 56 && c.fullW === 320 && c.fullH === 180);
  check('vertical offset in range', c.y >= 0 && c.y <= c.fullH - c.h, String(c.y));

  const c2 = await challenge();
  check('art differs per challenge', c2.bg !== c.bg && c2.piece !== c.piece);

  console.log('\n[2] rejection paths');
  let r = await verify({ id: c.id, x: 0, moves: 12, ms: 900 });
  check('wrong position rejected', r.status === 400 && r.json.reason === 'position', r.json.reason);

  let d = await challenge();
  r = await verify({ id: d.id, x: 100, moves: 1, ms: 900 });
  check('too few move events rejected', r.status === 400 && r.json.reason === 'human', r.json.reason);

  d = await challenge();
  r = await verify({ id: d.id, x: 100, moves: 12, ms: 30 });
  check('too fast rejected', r.status === 400 && r.json.reason === 'human', r.json.reason);

  d = await challenge();
  r = await verify({ id: 'not-a-real-id', x: 100, moves: 12, ms: 900 });
  check('unknown id rejected', r.status === 400, r.json.reason);

  console.log('\n[3] solving by sweep');
  let solved = null;
  let attempts = 0;
  for (let x = 0; x <= 320; x += 8) {
    const ch = await challenge();
    attempts++;
    const res = await verify({ id: ch.id, x, moves: 12, ms: 900 });
    if (res.status === 200) { solved = { x, cookie: res.cookie, id: ch.id }; break; }
  }
  check('a position in the window is accepted', Boolean(solved), solved ? `x=${solved.x} after ${attempts} tries` : 'never');
  check('human cookie issued', Boolean(solved?.cookie.startsWith('esm_hp=')));

  console.log('\n[4] single use');
  if (solved) {
    r = await verify({ id: solved.id, x: solved.x, moves: 12, ms: 900 });
    check('replay rejected', r.status === 400, r.json.reason);
  }

  console.log('\n[5] gate respects the pass');
  if (solved) {
    const g = await (await fetch(`${BASE}/api/gate`, { headers: { cookie: solved.cookie } })).json();
    check('gate opens with the pass', g.required === false);
  }
  const forged = await (await fetch(`${BASE}/api/gate`, { headers: { cookie: 'esm_hp=forged' } })).json();
  check('forged pass does not crash the gate', typeof forged.required === 'boolean', 'required=' + forged.required);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
};

run().catch((e) => { console.error('ERROR', e); process.exit(1); });
