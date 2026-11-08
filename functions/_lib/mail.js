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
    subject: `${code} — your Esmeringhoy sign-in code`,
    text:
      `Your Esmeringhoy sign-in code is ${code}.\n\n` +
      `It expires in 10 minutes and can be used once.\n` +
      `If you did not ask for this, ignore this email.`,
    html: `
<table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="background:#050505;margin:0;padding:0;">
  <tr><td align="center" style="padding:36px 16px 28px;">
    <table role="presentation" cellpadding="0" cellspacing="0" width="560" style="max-width:560px;width:100%;background:#0c0c0d;border:1px solid #1f1f21;border-radius:16px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
      <tr><td style="padding:28px 28px 0 28px;">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
          <td align="left" style="vertical-align:middle;">
            <img src="https://esmeringhoy.pages.dev/img/icon.png" width="36" height="36" alt="Esmeringhoy" style="display:block;width:36px;height:36px;border-radius:9px;" />
          </td>
          <td align="right" style="vertical-align:middle;">
            <span style="font-size:10px;letter-spacing:.24em;text-transform:uppercase;color:#8a8a8a;">ESMERINGHOY</span>
          </td>
        </tr></table>
      </td></tr>
      <tr><td align="center" style="padding:26px 28px 4px;">
        <div style="font-size:12px;letter-spacing:.22em;text-transform:uppercase;color:#a3a3a3;">Your sign-in code</div>
        <div style="margin:12px 0 6px;font-size:28px;line-height:1.2;font-weight:700;color:#ffffff;letter-spacing:-0.01em;">Sign in to Esmeringhoy</div>
        <div style="font-size:14px;line-height:1.6;color:#a3a3a3;max-width:420px;">Use this one-time code to finish signing in. It expires in <span style="color:#eaeaea;font-weight:600;">10 minutes</span> and can be used once.</div>
      </td></tr>
      <tr><td align="center" style="padding:22px 28px 6px;">
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;">
          <tr><td align="center" style="background:#111112;border:1px solid #262628;border-radius:14px;padding:18px 34px;">
            <div style="font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:42px;line-height:1;font-weight:700;letter-spacing:.18em;color:#ffffff;">${safe}</div>
          </td></tr>
        </table>
        <div style="margin-top:14px;font-size:13px;line-height:1.5;color:#8a8a8a;">Didn't request this? <span style="color:#d4d4d4;">Ignore this email.</span></div>
      </td></tr>
      <tr><td style="padding:18px 28px 26px;">
        <div style="height:1px;background:#1f1f21;line-height:0;font-size:0;">&nbsp;</div>
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
          <td align="center" style="padding-top:16px;">
            <div style="font-size:12px;line-height:1.6;color:#6b6b6b;">This email was sent by Esmeringhoy. If you need help, reply to this email or contact support.</div>
            <div style="margin-top:8px;font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#5b5b5b;">© 2026 Esmeringhoy • esmeringhoy.pages.dev</div>
          </td>
        </tr></table>
      </td></tr>
    </table>
    <div style="margin-top:12px;font-size:11px;color:#4b4b4b;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">Plain text version attached for email clients that don't render HTML.</div>
  </td></tr>
</table>`.trim(),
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
