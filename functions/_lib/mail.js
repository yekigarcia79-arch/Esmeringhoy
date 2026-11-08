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
  const digits = safe.split('');
  const digitBoxes = digits.map(d => `<td align="center" style="padding:0 3px;"><div style="width:38px;height:48px;line-height:48px;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:8px;font-size:22px;font-weight:700;color:#111111;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">${d}</div></td>`).join('');
  return {
    subject: `${code} - Your Esmeringhoy login code`,
    text:
      `Hi,\n\n` +
      `Enter this code to continue logging in without a password:\n\n` +
      `${code}\n\n` +
      `This code is valid for 10 minutes and can only be used once. By entering this code, you will also confirm the email address associated with your account.\n\n` +
      `If you didn't attempt to log in, you can safely ignore this email.\n\nBest regards,\nEsmeringhoy`,
    html: `
<html><head><style>@keyframes fadeIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}} @keyframes pulseGlow{0%,100%{box-shadow:0 0 0 0 rgba(0,0,0,0.12)}50%{box-shadow:0 0 0 8px rgba(0,0,0,0)}}</style></head>
<body style="margin:0;padding:0;background:#ffffff;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:28px 12px;">
  <tr><td align="center">
    <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;overflow:hidden;">
      <tr><td align="center" style="padding:28px 28px 8px;">
        <img src="https://esmeringhoy.pages.dev/img/icon.png" width="42" height="42" alt="Esmeringhoy" style="display:block;width:42px;height:42px;border-radius:10px;" />
        <div style="margin-top:10px;font-size:11px;letter-spacing:.22em;text-transform:uppercase;color:#6b7280;">Esmeringhoy</div>
      </td></tr>
      <tr><td style="padding:12px 32px 0;">
        <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;color:#111827;">Hi,</div>
        <div style="margin-top:12px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.6;color:#374151;">Enter this code to continue logging in without a password:</div>
      </td></tr>
      <tr><td align="center" style="padding:18px 28px 6px;">
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;">
          <tr>${digitBoxes}</tr>
        </table>
        <div style="margin-top:16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:30px;font-weight:800;letter-spacing:.12em;color:#111827;">${safe}</div>
      </td></tr>
      <tr><td align="center" style="padding:14px 28px 4px;">
        <a href="#" onclick="if(navigator&&navigator.clipboard){navigator.clipboard.writeText('${safe}');this.textContent='Copied!';this.style.background='#16a34a';}else{this.textContent='Code: ${safe}';} return false;" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;font-weight:600;padding:12px 28px;border-radius:999px;">Copy code</a>
        <div style="margin-top:10px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:12px;color:#6b7280;">Tap to copy, or use Gmail's "Code Requested" bar at the top</div>
      </td></tr>
      <tr><td style="padding:18px 32px 8px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.7;color:#374151;">
        This code is valid for <strong>10 minutes</strong> and can only be used once. By entering this code, you will also confirm the email address associated with your account.
      </td></tr>
      <tr><td style="padding:6px 32px 26px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:14px;line-height:1.7;color:#374151;">
        If you didn't attempt to log in, you can safely ignore this email.<br/><br/>
        Best regards,<br/>Esmeringhoy
      </td></tr>
    </table>
    <div style="margin-top:14px;font-size:11px;color:#9ca3af;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">Esmeringhoy • esmeringhoy.pages.dev</div>
  </td></tr>
</table>
</body></html>`.trim(),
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
