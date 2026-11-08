const RESEND = 'https://api.resend.com/emails';
const BREVO = 'https://api.brevo.com/v3/smtp/email';
const BAVIMAIL = 'https://api.bavimail.com/outbound-emails';

import { writeCache } from './db.js';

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

const escape = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Where the links in these emails point. Set PUBLIC_BASE_URL in production if
// the site ever moves off pages.dev; every template reads it from here.
export function baseUrl(env) {
  const raw = String(env?.PUBLIC_BASE_URL || 'https://esmeringhoy.pages.dev').trim();
  return raw.replace(/\/+$/, '');
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

// One layout for every mail we send. Table-based and inline-styled because
// Outlook and Gmail strip <style> blocks; 520px max width with width:100% so
// it collapses cleanly on a phone.
function layout(env, { preheader, heading, paragraphs = [], button, extra = '', afterButton = '', note = '' }) {
  const base = baseUrl(env);
  const body = paragraphs
    .map(
      (p) =>
        `<tr><td style="padding:0 32px 14px;font-family:${FONT};font-size:15px;line-height:1.65;color:#374151;">${p}</td></tr>`,
    )
    .join('');

  const cta = button
    ? `<tr><td align="center" style="padding:10px 32px 6px;">
         <a href="${escape(button.href)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;font-family:${FONT};font-size:15px;font-weight:600;padding:14px 32px;border-radius:999px;">${escape(button.label)}</a>
       </td></tr>
       <tr><td align="center" style="padding:12px 32px 0;font-family:${FONT};font-size:12px;line-height:1.6;color:#6b7280;">
         If the button does not work, paste this link into your browser:<br/>
         <span style="color:#111827;word-break:break-all;">${escape(button.href)}</span>
       </td></tr>`
    : '';

  const trailing = afterButton
    ? `<tr><td style="padding:18px 32px 6px;font-family:${FONT};font-size:14px;line-height:1.7;color:#374151;">${afterButton}</td></tr>`
    : '';

  const footerNote = note
    ? `<tr><td style="padding:4px 32px 26px;font-family:${FONT};font-size:13px;line-height:1.7;color:#6b7280;">${note}</td></tr>`
    : '';

  return `
<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta charset="utf-8"></head>
<body style="margin:0;padding:0;background:#ffffff;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escape(preheader || '')}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:28px 12px;">
  <tr><td align="center">
    <table role="presentation" width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:18px;overflow:hidden;">
      <tr><td align="center" style="padding:28px 28px 8px;">
        <img src="${escape(base)}/img/icon.png" width="42" height="42" alt="Esmeringhoy" style="display:block;width:42px;height:42px;border-radius:10px;" />
        <div style="margin-top:10px;font-size:11px;letter-spacing:.22em;text-transform:uppercase;color:#6b7280;font-family:${FONT};">Esmeringhoy</div>
      </td></tr>
      <tr><td style="padding:8px 32px 16px;font-family:${FONT};font-size:20px;font-weight:700;line-height:1.35;color:#111827;">${heading}</td></tr>
      ${body}
      ${extra}
      ${cta}
      ${trailing}
      ${footerNote}
      <tr><td style="padding:0 32px 26px;font-family:${FONT};font-size:14px;line-height:1.7;color:#374151;">
        Best regards,<br/>Esmeringhoy
      </td></tr>
    </table>
    <div style="margin-top:14px;font-size:11px;color:#9ca3af;font-family:${FONT};">Esmeringhoy • ${escape(base.replace(/^https?:\/\//, ''))}</div>
  </td></tr>
</table>
</body></html>`.trim();
}

// ---------------------------------------------------------------- templates

function otpContent(env, code, to) {
  const safe = escape(code);
  const digits = safe.split('');
  const digitBoxes = digits
    .map(
      (d) =>
        `<td align="center" style="padding:0 3px;"><div style="width:38px;height:48px;line-height:48px;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:8px;font-size:22px;font-weight:700;color:#111111;font-family:${FONT};">${d}</div></td>`,
    )
    .join('');

  const base = baseUrl(env);

  return {
    subject: `${code} - Your Esmeringhoy login code`,
    text:
      `Hi,\n\n` +
      `Enter this code to continue logging in without a password:\n\n` +
      `${code}\n\n` +
      `This code is valid for 10 minutes and can only be used once.\n\n` +
      `If you didn't attempt to log in, you can safely ignore this email.\n\nBest regards,\nEsmeringhoy`,
    html: layout(env, {
      preheader: `Your Esmeringhoy login code is ${code}`,
      heading: 'Your sign-in code',
      paragraphs: ['Enter this code to continue logging in without a password:'],
      extra: `<tr><td align="center" style="padding:6px 28px 4px;">
        <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 auto;"><tr>${digitBoxes}</tr></table>
        <div style="margin-top:16px;font-family:${FONT};font-size:30px;font-weight:800;letter-spacing:.12em;color:#111827;">${safe}</div>
      </td></tr>`,
      // The address travels with the link. Without it the client can prefill
      // the code but has no idea which mailbox it belongs to, and the verify
      // call goes out with an empty email.
      button: { href: `${base}/login?code=${encodeURIComponent(code)}&email=${encodeURIComponent(to)}`, label: 'Copy code' },
      note: "This code is valid for <strong>10 minutes</strong> and can only be used once.<br/><br/>If you didn't attempt to log in, you can safely ignore this email.",
    }),
  };
}

function activationContent(env, { username, link, hours }) {
  return {
    subject: 'Activate your Esmeringhoy account',
    text:
      `Hi${username ? ` ${username}` : ''},\n\n` +
      `Confirm your email address to finish setting up your Esmeringhoy account:\n\n` +
      `${link}\n\n` +
      `This link expires in ${hours} hours and can only be used once.\n\n` +
      `If you didn't create an account, you can ignore this email — nothing is activated until the link is opened.\n\nBest regards,\nEsmeringhoy`,
    html: layout(env, {
      preheader: 'One click to activate your Esmeringhoy account',
      heading: 'Activate your account',
      paragraphs: [
        `Hi${username ? ` ${escape(username)}` : ''},`,
        'Confirm your email address to finish setting up your Esmeringhoy account.',
      ],
      button: { href: link, label: 'Activate account' },
      note: `This link expires in <strong>${hours} hours</strong> and can only be used once.<br/><br/>If you didn't create an account, you can ignore this email — nothing is activated until the link is opened.`,
    }),
  };
}

function resetContent(env, { username, link, minutes }) {
  return {
    subject: 'Reset your Esmeringhoy password',
    text:
      `Hi${username ? ` ${username}` : ''},\n\n` +
      `Someone asked to reset the password for this Esmeringhoy account. Choose a new one here:\n\n` +
      `${link}\n\n` +
      `This link expires in ${minutes} minutes and can only be used once.\n\n` +
      `If this wasn't you, no action is needed — your password stays as it is.\n\nBest regards,\nEsmeringhoy`,
    html: layout(env, {
      preheader: 'Reset your Esmeringhoy password',
      heading: 'Reset your password',
      paragraphs: [
        `Hi${username ? ` ${escape(username)}` : ''},`,
        'Someone asked to reset the password for this Esmeringhoy account. Choose a new one here.',
      ],
      button: { href: link, label: 'Choose a new password' },
      note: `This link expires in <strong>${minutes} minutes</strong> and can only be used once.<br/><br/>If this wasn't you, no action is needed — your password stays as it is.`,
    }),
  };
}

function changedContent(env, { username }) {
  const base = baseUrl(env);
  return {
    subject: 'Your Esmeringhoy password was changed',
    text:
      `Hi${username ? ` ${username}` : ''},\n\n` +
      `The password on your Esmeringhoy account was just changed, and every other signed-in device was signed out.\n\n` +
      `If this wasn't you, reset your password immediately: ${base}/forgot\n\nBest regards,\nEsmeringhoy`,
    html: layout(env, {
      preheader: 'Your password was changed',
      heading: 'Password changed',
      paragraphs: [
        `Hi${username ? ` ${escape(username)}` : ''},`,
        'The password on your Esmeringhoy account was just changed, and every other signed-in device was signed out.',
      ],
      button: { href: `${base}/forgot`, label: 'Reset it again' },
      note: "If this wasn't you, use the button above right away — whoever changed it still has access until you do.",
    }),
  };
}

function activatedContent(env, { username }) {
  const base = baseUrl(env);
  return {
    subject: 'Your Esmeringhoy account is active',
    text:
      `Hi${username ? ` ${username}` : ''},\n\n` +
      `Your email address is confirmed and your Esmeringhoy account is now active. You can sign in whenever you like.\n\n` +
      `${base}/login\n\nBest regards,\nEsmeringhoy`,
    html: layout(env, {
      preheader: 'Your account is active',
      heading: 'You are all set',
      paragraphs: [
        `Hi${username ? ` ${escape(username)}` : ''},`,
        'Your email address is confirmed and your Esmeringhoy account is now active. Your queue, playlists and mix are waiting.',
      ],
      button: { href: `${base}/login`, label: 'Sign in' },
      note: 'You are receiving this because this address was used to create an Esmeringhoy account.',
    }),
  };
}

// Sent when someone asks for a sign-in code on an address that has no account.
// It cannot say "you have no account" in the API response without turning that
// endpoint into an account oracle, so the mailbox itself carries the message.
function signupInviteContent(env, { link }) {
  return {
    subject: 'Finish setting up your Esmeringhoy account',
    text:
      `Hi,\n\n` +
      `Someone asked for a sign-in code for this address, but there is no Esmeringhoy account on it yet.\n\n` +
      `Create one here — the address is already filled in:\n\n` +
      `${link}\n\n` +
      `You will pick a username and password, then confirm this address from the email we send next.\n\n` +
      `If this wasn't you, ignore this email. Nothing was created.\n\nBest regards,\nEsmeringhoy`,
    html: layout(env, {
      preheader: 'No account on this address yet — create one in a few clicks',
      heading: 'One more step',
      paragraphs: [
        'Someone asked for a sign-in code for this address, but there is no Esmeringhoy account on it yet.',
        'Create one here — the address is already filled in. You pick a username and password, then confirm this address from the email we send next.',
      ],
      button: { href: link, label: 'Create your account' },
      note: "If this wasn't you, ignore this email. Nothing was created.",
    }),
  };
}

// ---------------------------------------------------------------- transport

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

async function deliver(env, to, content) {
  // Local development and the test suite have no mailbox and no API key.
  // In test mode the message is parked in the cache for the test runner to
  // read, and nothing is sent. AUTH_TEST_MODE is never set in production.
  if (String(env.AUTH_TEST_MODE || '') === '1') {
    const t = Math.floor(Date.now() / 1000);
    await writeCache(env, `devmail:${String(to).toLowerCase()}`, { subject: content.subject, text: content.text, html: content.html }, t + 3600);
    return true;
  }

  const provider = mailProvider(env);
  if (provider === 'resend') return sendResend(env, to, content);
  if (provider === 'bavimail') return sendBavimail(env, to, content);
  if (provider === 'brevo') return sendBrevo(env, to, content);
  throw fail(500, 'No mail provider configured.');
}

// Every public entry point keeps the same shape so callers do not care which
// provider is live.

export async function sendOtp(env, to, code) {
  return deliver(env, to, otpContent(env, code, to));
}

export async function sendActivation(env, to, opts) {
  return deliver(env, to, activationContent(env, opts));
}

export async function sendPasswordReset(env, to, opts) {
  return deliver(env, to, resetContent(env, opts));
}

export async function sendPasswordChanged(env, to, opts) {
  return deliver(env, to, changedContent(env, opts));
}

export async function sendActivated(env, to, opts) {
  return deliver(env, to, activatedContent(env, opts));
}

export async function sendSignupInvite(env, to, opts) {
  return deliver(env, to, signupInviteContent(env, opts));
}

export const __testing = { layout, otpContent, activationContent, resetContent };
