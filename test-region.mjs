import { getCatalog, warmCatalog, regionName } from './functions/_lib/catalog.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

function fakeDb() {
  const rows = new Map();
  return {
    rows,
    env: {
      DB: {
        prepare(sql) {
          let args = [];
          const stmt = {
            bind(...a) { args = a; return stmt; },
            async first() {
              if (!/FROM cache WHERE key/.test(sql)) throw new Error(`unexpected first(): ${sql}`);
              const r = rows.get(args[0]);
              return r ? { value: r.value, expires_at: r.expires_at } : null;
            },
            async run() {
              if (!/INSERT INTO cache/.test(sql)) throw new Error(`unexpected run(): ${sql}`);
              rows.set(args[0], { value: args[1], expires_at: args[2] });
              return { meta: { changes: 1 } };
            },
          };
          return stmt;
        },
      },
    },
  };
}

const jsonRes = (obj) => ({
  ok: true,
  status: 200,
  json: async () => obj,
  text: async () => JSON.stringify(obj),
});

const realFetch = globalThis.fetch;
const calls = [];

globalThis.fetch = async (url, opts) => {
  const u = String(url);
  let body = null;
  try { body = opts?.body ? JSON.parse(opts.body) : null; } catch {}
  const gl = body?.context?.client?.gl;
  const browseId = body?.browseId;
  calls.push({ url: u, gl, browseId });

  if (u.includes('music.youtube.com')) {
    if (browseId === 'FEmusic_charts') {
      return jsonRes({
        contents: [{
          musicResponsiveListItemRenderer: {
            flexColumns: [{
              musicResponsiveListItemFlexColumnRenderer: {
                text: { runs: [{ text: `Artist ${gl}` }] },
              },
            }],
          },
        }],
      });
    }
    return jsonRes({});
  }

  if (u.includes('kworb.net')) {
    return { ok: true, status: 200, text: async () => '<html>no artists here</html>' };
  }

  return jsonRes({});
};

async function run() {
  console.log('\n[1] names');

  check('a code in the table resolves', regionName('PH') === 'Philippines', regionName('PH'));
  check('Singapore resolves', regionName('SG') === 'Singapore', regionName('SG'));
  check('no country means Worldwide', regionName('GLOBAL') === 'Worldwide', regionName('GLOBAL'));
  check('an empty code means Worldwide', regionName('') === 'Worldwide', regionName(''));

  console.log('\n[2] one catalogue per country');

  const { env, rows } = fakeDb();

  const sg = await getCatalog(env, 'SG');
  check('a country with no cache is stale', sg.stale === true);
  check('and is labelled from its code', sg.name === 'Singapore', sg.name);

  await warmCatalog(env, sg, 'SG');
  check('warming stores it under its own key', rows.has('catalog:v3:SG'), [...rows.keys()].join(','));

  const sg2 = await getCatalog(env, 'SG');
  check('the catalogue is then ready', sg2.stale === false);
  check('and holds SG artists', sg2.artists?.country?.[0]?.name === 'Artist SG',
    sg2.artists?.country?.[0]?.name);

  const ph = await getCatalog(env, 'PH');
  check('another country does not inherit that catalogue', ph.stale === true);
  check('and gets its own label', ph.name === 'Philippines', ph.name);

  await warmCatalog(env, ph, 'PH');
  const ph2 = await getCatalog(env, 'PH');
  check('PH holds PH artists', ph2.artists?.country?.[0]?.name === 'Artist PH',
    ph2.artists?.country?.[0]?.name);
  check('SG is untouched by the PH warm',
    (await getCatalog(env, 'SG')).artists?.country?.[0]?.name === 'Artist SG');
  check('two countries, two rows', rows.size === 2, `${rows.size} rows`);

  console.log('\n[3] the market actually reaches YouTube');

  const charts = calls.filter((c) => c.browseId === 'FEmusic_charts').map((c) => c.gl);
  check('the SG chart was requested with gl=SG', charts.includes('SG'), charts.join(','));
  check('the PH chart was requested with gl=PH', charts.includes('PH'), charts.join(','));
  check('no chart request went out with the default market',
    !charts.includes('US'), charts.join(','));

  const homes = calls.filter((c) => c.browseId === 'FEmusic_home').map((c) => c.gl);
  check('trending was fetched per market too',
    homes.includes('SG') && homes.includes('PH'), homes.join(','));
}

try {
  await run();
} finally {
  globalThis.fetch = realFetch;
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
