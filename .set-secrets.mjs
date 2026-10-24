// One-off: set mail secrets on the new esmeringhoy project. Delete after use.
import fs from 'node:fs';

const toml = fs.readFileSync(
  String(process.env.USERPROFILE) + '\\AppData\\Roaming\\xdg.config\\.wrangler\\config\\default.toml',
  'utf8',
);
const token = /oauth_token\s*=\s*"([^"]+)"/.exec(toml)[1];
const acct = 'cf98c01f68b846049811979f70b7cb74';
const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function putSecret(name, value) {
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${acct}/pages/projects/esmeringhoy/secrets`, {
        method: 'PUT',
        headers: H,
        body: JSON.stringify({ name, value, type: 'secret_text' }),
      });
      const text = await res.text();
      console.log('secret', name, '->', res.status, text.slice(0, 200));
      if (res.ok) return true;
      return false; // got an answer — don't retry the same wrong request
    } catch (e) { console.log('retry', name, e.message); await wait(2500); }
  }
  return false;
}

const keyOk = await putSecret('BREVO_API_KEY', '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');
const fromOk = await putSecret('MAIL_FROM', 'Esmeringhoy <inskepert67@gmail.com>');
console.log('done:', { keyOk, fromOk });
process.exit(keyOk && fromOk ? 0 : 1);
