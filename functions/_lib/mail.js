const RESEND = 'https://api.resend.com/emails';
const BREVO = 'https://api.brevo.com/v3/smtp/email';
const BAVIMAIL = 'https://api.bavimail.com/outbound-emails';

export function mailProvider(env) {
  if (env.RESEND_API_KEY) return 'resend';
  if (env.BAVIMAIL_API_KEY) return 'bavimail';
  if (env.BREVO_API_KEY) return 'brevo';
  return 'none';
}

function parseFrom(raw, fallbackName) {
  const s = String(raw || '').replace(/^"(.*)"$/s, '$1').trim();
  const m = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(s);
  if (m) return { name: m[1] || fallbackName, email: m[2].trim() };
  if (s.includes('@')) return { name: fallbackName, email: s };
  return { name: fallbackName, email: '' };
}

const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function content(code) {
  const safe = escape(code);
  return {
    subject: `${code} is your Esmeringhoy code`,
    text:
      `Your Esmeringhoy sign-in code is ${code}.\n\n` +
      `It expires in 10 minutes and can be used once.\n` +
      `If you did not ask for this, ignore this email.`,
    html: `
<div style="background:#060606;padding:44px 24px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#f7f7f7">
  <div style="max-width:420px;margin:0 auto">
    <p style="margin:0 0 28px;font-size:11px;letter-spacing:.22em;text-transform:uppercase;color:#8a8a8a">Esmeringhoy</p>
    <p style="margin:0 0 10px;font-size:15px;color:#b4b4b4">Your sign-in code</p>
    <p style="margin:0 0 26px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:40px;line-height:1;letter-spacing:.16em;color:#ffffff">${safe}</p>
    <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#8a8a8a">It expires in 10 minutes and can be used once.</p>
    <p style="margin:0;font-size:13px;line-height:1.6;color:#616161">If you did not ask for this, ignore this email.</p>
  </div>
</div>`.trim(),
  };
}

function fail(status, message, owner = '') {
  const err = new Error(message || `HTTP ${status}`);
  err.status = status;
  err.owner = owner;
  return err;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function postJson(url, headers, payload, tries = 3) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });
      if (res.status >= 500 && i < tries - 1) {
        last = fail(res.status, `HTTP ${res.status}`);
        await sleep(350 * (i + 1));
        continue;
      }
      return res;
    } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(350 * (i + 1));
    }
  }
  throw last;
}

async function sendResend(env, to, { subject, text, html }) {
  const from = env.MAIL_FROM || 'Esmeringhoy <onboarding@resend.dev>';
  const res = await postJson(
    RESEND,
    { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
    { from, to: [to], subject, text, html },
  );

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    console.error('[mail] resend said', res.status, raw.slice(0, 400));
    let detail = '';
    let owner = '';
    try {
      const j = JSON.parse(raw);
      detail = String(j?.message || '');
      const m = /\(([^)]+@[^)]+)\)/.exec(detail);
      if (m) owner = m[1];
    } catch {}
    throw fail(res.status, detail, owner);
  }
  return true;
}

async function sendBavimail(env, to, { subject, text, html }) {
  const inboxId = String(env.BAVIMAIL_INBOX_ID || env.BAVIMAIL_ALIAS_ID || '').trim();
  if (!inboxId) {
    throw fail(500, 'BAVIMAIL_INBOX_ID must name the sending inbox id from the Bavimail dashboard.');
  }

  const res = await postJson(
    BAVIMAIL,
    {
      'x-api-key': env.BAVIMAIL_API_KEY,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    {
      inbox_id: inboxId,
      to_emails: [to],
      subject,
      body: html || text,
    },
  );

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    console.error('[mail] bavimail said', res.status, raw.slice(0, 400));
    let detail = '';
    try {
      const j = JSON.parse(raw);
      detail = String(j?.error || j?.message || j?.code || '');
    } catch {}
    throw fail(res.status, detail);
  }
  return true;
}

async function sendBrevo(env, to, { subject, text, html }) {
  const sender = parseFrom(env.MAIL_FROM, 'Esmeringhoy');
  if (!sender.email) {
    throw fail(500, 'MAIL_FROM must name the sender address verified in Brevo.');
  }

  const res = await postJson(
    BREVO,
    {
      'api-key': env.BREVO_API_KEY,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    {
      sender,
      to: [{ email: to }],
      subject,
      htmlContent: html,
      textContent: text,
    },
  );

  if (!res.ok) {
    const raw = await res.text().catch(() => '');
    console.error('[mail] brevo said', res.status, raw.slice(0, 400));
    let detail = '';
    try {
      detail = String(JSON.parse(raw)?.message || '');
    } catch {}
    throw fail(res.status, detail);
  }
  return true;
}

export async function sendOtp(env, to, code) {
  const provider = mailProvider(env);
  const content_ = content(code);

  if (provider === 'resend') return sendResend(env, to, content_);
  if (provider === 'bavimail') return sendBavimail(env, to, content_);
  if (provider === 'brevo') return sendBrevo(env, to, content_);
  throw fail(500, 'No mail provider configured.');
}
