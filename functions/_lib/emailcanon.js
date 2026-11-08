// Canonical form of an email address — no imports on purpose.
//
// Both the policy module and the schema migration need this, and db.js cannot
// import emailpolicy.js (emailpolicy imports db for the blocklist cache). A
// leaf module with no dependencies keeps that acyclic.

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

// Gmail ignores dots in the local part and treats googlemail.com as the same
// mailbox. Nothing else does — Proton, Outlook and Tuta all treat dots as
// significant characters, so they are passed through untouched.
export function canonicalEmail(raw) {
  const email = String(raw || '').trim().toLowerCase();
  const at = email.lastIndexOf('@');
  if (at < 1) return email;

  const local = email.slice(0, at);
  const domain = email.slice(at + 1);

  if (GMAIL_DOMAINS.has(domain)) {
    return `${local.replace(/\./g, '')}@gmail.com`;
  }
  return `${local}@${domain}`;
}

export { GMAIL_DOMAINS };
