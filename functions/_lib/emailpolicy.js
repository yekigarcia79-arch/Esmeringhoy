// Who is allowed to have an account.
//
// Two jobs, deliberately kept apart:
//
//   1. canonicalEmail() — turns an address into the key we store and compare.
//      Gmail ignores dots in the local part, so john.smith@ and johnsmith@ are
//      the same mailbox. Nothing else gets that treatment: Proton, Outlook and
//      Tuta all treat dots as significant.
//
//   2. checkEmail() — decides whether the address may register at all, by
//      provider allowlist first and disposable blocklist second.
//
// The allowlist is the load-bearing check. A blocklist is always behind the
// throwaway domain of the week, so it can only ever be defence in depth.

import { readCache, writeCache } from './db.js';
import { canonicalEmail, GMAIL_DOMAINS } from './emailcanon.js';

const now = () => Math.floor(Date.now() / 1000);

export { canonicalEmail };

// Gmail. googlemail.com is the same mailbox with a different label, so it
// normalises to gmail.com — otherwise one person could hold two accounts.
const PROVIDERS = [
  {
    id: 'gmail',
    name: 'Gmail',
    domains: GMAIL_DOMAINS,
  },
  {
    id: 'proton',
    name: 'Proton Mail',
    domains: new Set(['proton.me', 'protonmail.com', 'protonmail.ch', 'pm.me']),
  },
  {
    id: 'outlook',
    name: 'Outlook',
    domains: new Set([
      'outlook.com', 'outlook.co.uk', 'outlook.de', 'outlook.fr', 'outlook.es',
      'outlook.it', 'outlook.jp', 'outlook.com.au', 'outlook.com.br', 'outlook.dk',
      'hotmail.com', 'hotmail.co.uk', 'hotmail.de', 'hotmail.fr', 'hotmail.es',
      'hotmail.it', 'hotmail.ca', 'live.com', 'live.co.uk', 'live.ca', 'live.com.au',
      'msn.com', 'passport.com',
    ]),
  },
  {
    id: 'tuta',
    name: 'Tuta Mail',
    domains: new Set(['tuta.com', 'tutanota.com', 'tuta.io', 'tutanota.de', 'keemail.me']),
  },
];

const DOMAIN_TO_PROVIDER = new Map();
for (const p of PROVIDERS) for (const d of p.domains) DOMAIN_TO_PROVIDER.set(d, p);

export const ALLOWED_PROVIDER_LABELS = PROVIDERS.map((p) => p.name);

// Anything that looks like a throwaway inbox. This is a starter set — the
// live list is fetched and cached at runtime (see blocklist()).
const BUNDLED_DISPOSABLE = new Set([
  '10minutemail.com', '10minutemail.net', '20minutemail.com', '33mail.com',
  'guerrillamail.com', 'guerrillamail.net', 'guerrillamail.org', 'guerrillamail.biz',
  'guerrillamail.de', 'guerrillamail.info', 'sharklasers.com', 'grr.la',
  'spam4.me', 'tempmail.com', 'tempmail.net', 'tempmail.org', 'tempmailo.com',
  'temp-mail.org', 'temp-mail.io', 'temp-mail.ru', 'tempr.email', 'tempmailaddress.com',
  'throwawaymail.com', 'trashmail.com', 'trashmail.de', 'trashmail.net',
  'mailinator.com', 'mailinator.net', 'mailinator.org', 'mailinator2.com',
  'yopmail.com', 'yopmail.fr', 'yopmail.net', 'cool.fr.nf', 'jetable.fr.nf',
  'nospam.ze.tc', 'nomail.xl.cx', 'mega.zik.dj', 'speed.1s.fr', 'courriel.fr.nf',
  'moncourrier.fr.nf', 'monemail.fr.nf', 'monmail.fr.nf',
  'getnada.com', 'nada.email', 'nada.ltd', 'dispostable.com', 'discard.email',
  'discardmail.com', 'discardmail.de', 'spamgourmet.com', 'spamgourmet.net',
  'maildrop.cc', 'mailnesia.com', 'mailcatch.com', 'mailnull.com', 'mailforspam.com',
  'mytemp.email', 'mohmal.com', 'mohmal.im', 'mohmal.in', 'mohmal.tech',
  'fakeinbox.com', 'fakemail.net', 'fakemailgenerator.com', 'emailondeck.com',
  'burnermail.io', 'mailsac.com', 'harakirimail.com', 'inboxbear.com',
  'mail-temp.com', 'tempinbox.com', 'tempinbox.co.uk', 'tempemail.net',
  'tempemail.co', 'email-temp.com', 'linshiyouxiang.net', 'mvrht.com',
  'mvrht.net', 'spamdecoy.net', 'spambog.com', 'spambog.de', 'spambog.ru',
  'wegwerfmail.de', 'wegwerfmail.net', 'wegwerfmail.org', 'einrot.com',
  'rotfl.com', 'sofort-mail.de', 'muell.email', 'muelleimer.com',
  'byom.de', 'sneakemail.com', 'throwam.com', 'tyldd.com', 'uggsrock.com',
  'mailmetrash.com', 'trbvm.com', 'binkmail.com', 'bobmail.info', 'chammy.info',
  'devnullmail.com', 'letthemeatspam.com', 'mailinater.com', 'mailme.ir',
  'mailme.lv', 'sendspamhere.com', 'spamavert.com', 'spamfree24.org',
  'spamherelots.com', 'spamhereplease.com', 'spamthisplease.com',
  'thisisnotmyrealemail.com', 'tradermail.info', 'veryrealemail.com',
  'zippymail.info', 'tempsky.com', 'temporaryemail.net', 'temporaryinbox.com',
  'throwawayemailaddress.com', 'trash-mail.com', 'trash-mail.de', 'trash2009.com',
  'trashdevil.com', 'trashemail.de', 'trashymail.com', 'kurzepost.de',
  'objectmail.com', 'proxymail.eu', 'rcpt.at', 'sofimail.com', 'thankyou2010.com',
  'mailtemp.info', 'clipmail.eu', 'filzmail.com', 'emailgo.de', 'emailias.com',
  'emailinfive.com', 'emailmiser.com', 'emailsensei.com', 'emailtemporanea.net',
  'emailtemporario.com.br', 'emailthe.net', 'emailtmp.com', 'emailwarden.com',
  'emailx.at.hm', 'emailxfer.com', 'emz.net', 'enterto.com', 'ephemail.net',
  'etranquil.com', 'etranquil.net', 'etranquil.org', 'explodemail.com',
  'fastacura.com', 'fastchevy.com', 'fastchrysler.com', 'fastkawasaki.com',
  'fastmazda.com', 'fastmitsubishi.com', 'fastnissan.com', 'fastsubaru.com',
  'fastsuzuki.com', 'fasttoyota.com', 'fastyamaha.com', 'fleckens.hu',
  'frapmail.com', 'friendlymail.co.uk', 'front14.org', 'fux0ringduh.com',
  'garliclife.com', 'get1mail.com', 'get2mail.fr', 'getairmail.com',
  'getonemail.com', 'getonemail.net', 'ghosttexter.de', 'girlsundertheinfluence.com',
  'gishpuppy.com', 'great-host.in', 'greensloth.com', 'gsrv.co.uk', 'haltospam.com',
  'hat-geld.de', 'hatespam.org', 'herp.in', 'hidemail.de', 'hidzz.com',
  'hmamail.com', 'hopemail.biz', 'ieh-mail.de', 'imails.info', 'inbax.tk',
  'inboxalias.com', 'inboxclean.com', 'inboxclean.org', 'incognitomail.com',
  'incognitomail.net', 'incognitomail.org', 'insorg-mail.info', 'ipoo.org',
  'irish2me.com', 'iwi.net', 'jetable.com', 'jetable.net', 'jetable.org',
  'jnxjn.com', 'jourrapide.com', 'jsrsolutions.com', 'kasmail.com', 'kaspop.com',
  'keepmymail.com', 'killmail.com', 'killmail.net', 'kingsq.com', 'klassmaster.com',
  'klzlk.com', 'koszmail.pl', 'kurzepost.de', 'lhsdv.com', 'lifebyfood.com',
  'link2mail.net', 'litedrop.com', 'lol.ovpn.to', 'lookugly.com', 'lopl.co.cc',
  'lortemail.dk', 'lr78.com', 'lroid.com', 'lukop.dk', 'm21.cc', 'mail2rss.org',
  'mail333.com', 'mail4trash.com', 'mailbidon.com', 'mailblocks.com',
  'mailcatch.com', 'maileater.com', 'mailexpire.com', 'mailfa.tk',
  'mailfreeonline.com', 'mailguard.me', 'mailimate.com', 'mailin8r.com',
  'mailincubator.com', 'mailismagic.com', 'mailmate.com', 'mailme24.com',
  'mailmoat.com', 'mailms.com', 'mailnator.com', 'mailorg.org', 'mailpick.biz',
  'mailrock.biz', 'mailscrap.com', 'mailshell.com', 'mailsiphon.com',
  'mailslapping.com', 'mailslite.com', 'mailtemp.info', 'mailtome.de',
  'mailtothis.com', 'mailtrash.net', 'mailtv.net', 'mailzilla.com',
  'mailzilla.org', 'mbx.cc', 'mega.zik.dj', 'meinspamschutz.de', 'meltmail.com',
  'messagebeamer.de', 'mierdamail.com', 'mintemail.com', 'moburl.com',
  'moncourrier.fr.nf', 'monemail.fr.nf', 'monmail.fr.nf', 'msa.minsmail.com',
  'mt2009.com', 'mx0.wwwnew.eu', 'mycleaninbox.net', 'mypartyclip.de',
  'myphantomemail.com', 'myspaceinc.com', 'myspaceinc.net', 'myspaceinc.org',
  'myspacepimpedup.com', 'myspamless.com', 'mytrashmail.com', 'neomailbox.com',
  'nepwk.com', 'nervmich.net', 'nervtmich.net', 'netmails.com', 'netmails.net',
  'netzidiot.de', 'neverbox.com', 'nice-4u.com', 'nobulk.com', 'noclickemail.com',
  'nogmailspam.info', 'nomail.xl.cx', 'nomail2me.com', 'nomorespamemails.com',
  'nonspam.eu', 'nonspammer.de', 'noref.in', 'nospam.ze.tc', 'nospam4.us',
  'nospamfor.us', 'nospammail.net', 'nospamthanks.info', 'notmailinator.com',
  'nowhere.org', 'nowmymail.com', 'nurfuerspam.de', 'nus.edu.sg', 'nwldx.com',
  'objectmail.com', 'obobbo.com', 'odnorazovoe.ru', 'oneoffemail.com',
  'onewaymail.com', 'onlatedotcom.info', 'online.ms', 'oopi.org', 'opayq.com',
  'ordinaryamerican.net', 'otherinbox.com', 'ourklips.com', 'outlawspam.com',
  'ovpn.to', 'owlpic.com', 'pancakemail.com', 'pjjkp.com', 'plexolan.de',
  'poczta.onet.pl', 'politikerclub.de', 'poofy.org', 'pookmail.com',
  'privacy.net', 'privatdemail.net', 'proxymail.eu', 'prtnx.com',
  'punkass.com', 'putthisinyourspamdatabase.com', 'pwrby.com', 'quickinbox.com',
  'rcpt.at', 'recode.me', 'recursor.net', 'regbypass.com', 'regbypass.comsafe-mail.net',
  'rejectmail.com', 'rklips.com', 'rmqkr.net', 'rppkn.com', 'rtrtr.com',
  's0ny.net', 'safe-mail.net', 'safersignup.de', 'safetymail.info',
  'safetypost.de', 'sandelf.de', 'saynotospams.com', 'selfdestructingmail.com',
  'sendspamhere.com', 'sharklasers.com', 'shiftmail.com', 'shitmail.me',
  'shortmail.net', 'sibmail.com', 'skeefmail.com', 'slaskpost.se',
  'slopsbox.com', 'smellfear.com', 'snakemail.com', 'sneakemail.com',
  'sofimail.com', 'sofort-mail.de', 'sogetthis.com', 'soodonims.com',
  'spam.la', 'spam.su', 'spam4.me', 'spamail.de', 'spamarrest.com',
  'spamavert.com', 'spambob.com', 'spambob.net', 'spambob.org', 'spambog.com',
  'spambog.de', 'spambog.ru', 'spambox.info', 'spambox.us', 'spamcannon.com',
  'spamcannon.net', 'spamcon.org', 'spamcorptastic.com', 'spamcowboy.com',
  'spamcowboy.net', 'spamcowboy.org', 'spamday.com', 'spamex.com',
  'spamfree.eu', 'spamfree24.com', 'spamfree24.de', 'spamfree24.eu',
  'spamfree24.info', 'spamfree24.net', 'spamfree24.org', 'spamgoes.in',
  'spamgourmet.com', 'spamgourmet.net', 'spamgourmet.org', 'spamherelots.com',
  'spamhereplease.com', 'spamhole.com', 'spamify.com', 'spaminator.de',
  'spamkill.info', 'spaml.com', 'spaml.de', 'spammotel.com', 'spamobox.com',
  'spamoff.de', 'spamslicer.com', 'spamspot.com', 'spamstack.net',
  'spamthis.co.uk', 'spamthisplease.com', 'spamtrail.com', 'spamtroll.net',
  'speed.1s.fr', 'spoofmail.de', 'stuffmail.de', 'super-auswahl.de',
  'supergreatmail.com', 'supermailer.jp', 'superrito.com', 'superstachel.de',
  'suremail.info', 'teewars.org', 'teleworm.com', 'teleworm.us',
  'tempail.com', 'tempalias.com', 'tempe-mail.com', 'tempemail.biz',
  'tempemail.com', 'tempemail.net', 'tempinbox.co.uk', 'tempinbox.com',
  'tempmail.eu', 'tempmail.it', 'tempmail2.com', 'tempmaildemo.com',
  'tempmailer.com', 'tempmailer.de', 'tempomail.fr', 'temporarily.de',
  'temporarioemail.com.br', 'temporaryemail.net', 'temporaryemail.us',
  'temporaryforwarding.com', 'temporaryinbox.com', 'temporarymailaddress.com',
  'tempsky.com', 'tempthe.net', 'tempymail.com', 'thanksnospam.info',
  'thankyou2010.com', 'thc.st', 'thelimestones.com', 'thisisnotmyrealemail.com',
  'thismail.net', 'throwawayemailaddress.com', 'tilien.com', 'tittbit.in',
  'tizi.com', 'tmailinator.com', 'toiea.com', 'toomail.biz', 'topranklist.de',
  'tradermail.info', 'trash-amil.com', 'trash-mail.at', 'trash-mail.com',
  'trash-mail.de', 'trash2009.com', 'trash2010.com', 'trash2011.com',
  'trashdevil.com', 'trashdevil.de', 'trashemail.de', 'trashmail.at',
  'trashmail.com', 'trashmail.de', 'trashmail.me', 'trashmail.net',
  'trashmail.org', 'trashmail.ws', 'trashmailer.com', 'trashymail.com',
  'trashymail.net', 'trbvm.com', 'trialmail.de', 'trickmail.net',
  'trillianpro.com', 'tryalert.com', 'turual.com', 'twinmail.de',
  'tyldd.com', 'uggsrock.com', 'umail.net', 'upliftnow.com', 'uplipht.com',
  'uroid.com', 'us.af', 'venompen.com', 'veryrealemail.com', 'viditag.com',
  'viewcastmedia.com', 'viewcastmedia.net', 'viewcastmedia.org',
  'vomoto.com', 'vubby.com', 'wasteland.rfc822.org', 'webemail.me',
  'webm4il.info', 'wegwerfadresse.de', 'wegwerfemail.com', 'wegwerfemail.de',
  'wegwerfmail.de', 'wegwerfmail.info', 'wegwerfmail.net', 'wegwerfmail.org',
  'wh4f.org', 'whyspam.me', 'willhackforfood.biz', 'willselfdestruct.com',
  'winemaven.info', 'wronghead.com', 'wuzup.net', 'wuzupmail.net',
  'www.e4ward.com', 'www.gishpuppy.com', 'www.mailinator.com',
  'wwwnew.eu', 'xagloo.com', 'xemaps.com', 'xents.com', 'xmaily.com',
  'xoxy.net', 'yep.it', 'yogamaven.com', 'yopmail.com', 'yopmail.fr',
  'yopmail.net', 'ypmail.webarnak.fr.eu.org', 'yuurok.com', 'z1p.biz',
  'za.com', 'zehnminuten.de', 'zehnminutenmail.de', 'zippymail.info',
  'zoaxe.com', 'zoemail.org', 'zomg.info',
]);

// The list above is a snapshot. This is the maintained one, refreshed daily
// and cached in D1 so a Worker invocation is not paying for it every time.
const REMOTE_LIST =
  'https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf';
const LIST_CACHE_KEY = 'emailpolicy:disposable';
const LIST_TTL = 24 * 3600;
const LIST_MAX = 12000;

export async function disposableSet(env) {
  const cached = await readCache(env, LIST_CACHE_KEY).catch(() => null);
  if (cached && cached.expiresAt > now() && Array.isArray(cached.value?.d)) {
    return new Set(cached.value.d);
  }

  // Never let a slow list fetch hold up a signup: the bundled set answers
  // immediately, the refresh lands for the next request. If the runtime kills
  // this promise when the response closes, the next signup simply retries.
  const refresh = async () => {
    try {
      const res = await fetch(REMOTE_LIST, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return;
      const text = await res.text();
      const domains = text
        .split('\n')
        .map((l) => l.trim().toLowerCase())
        .filter((l) => l && !l.startsWith('#') && l.includes('.'))
        .slice(0, LIST_MAX);
      if (domains.length < 1000) return;
      await writeCache(env, LIST_CACHE_KEY, { d: domains }, now() + LIST_TTL);
    } catch {
      // Offline, blocked, or the upstream changed shape. The bundled list
      // plus the provider allowlist still hold the line.
    }
  };

  refresh().catch(() => {});

  return BUNDLED_DISPOSABLE;
}

const MAX_EMAIL = 254;
// Deliberately strict on the shape, loose on the content: the domain check
// below is what actually decides, and rejecting valid-but-unusual local parts
// is how real people get locked out.
const SHAPE = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

export function providerFor(domain) {
  const d = String(domain || '').toLowerCase();
  return DOMAIN_TO_PROVIDER.get(d) || null;
}

// Returns { ok, email, emailNorm, provider } or { ok:false, code, error }.
// `code` lets the caller pick an HTTP status without parsing prose.
export async function checkEmail(env, raw) {
  const email = String(raw || '').trim().toLowerCase();

  if (!email) {
    return { ok: false, code: 'empty', error: 'Enter your email address.' };
  }
  if (email.length > MAX_EMAIL) {
    return { ok: false, code: 'long', error: 'That email address is too long.' };
  }
  if (!SHAPE.test(email)) {
    return { ok: false, code: 'shape', error: 'That does not look like an email address.' };
  }

  const domain = email.slice(email.lastIndexOf('@') + 1);

  const provider = providerFor(domain);
  if (!provider) {
    return {
      ok: false,
      code: 'provider',
      error: `Use a ${ALLOWED_PROVIDER_LABELS.join(', ')} address. Other providers are not supported yet.`,
    };
  }

  const blocked = await disposableSet(env);
  if (blocked.has(domain)) {
    return {
      ok: false,
      code: 'disposable',
      error: 'That address belongs to a temporary mail service. Use your real inbox.',
    };
  }

  return { ok: true, email, emailNorm: canonicalEmail(email), provider: provider.id };
}

export const __testing = { GMAIL_DOMAINS, PROVIDERS, BUNDLED_DISPOSABLE };
