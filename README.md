# Esmeringhoy

A monochrome web music player with accounts, built to run entirely on
**Cloudflare Pages + D1**. The core and the mechanics are ported from the
Belatstrap player (`bouth/src/core/music_core.h`); the shell is a website.

```
npm start      →  http://127.0.0.1:8788   (wrangler pages dev, local D1)
npm run deploy →  publishes to Cloudflare Pages
```

No runtime dependencies. `wrangler` is fetched by `npx` on first use.

---

> **Local mail sending and proxies.** If your shell exports `HTTP_PROXY` /
> `HTTPS_PROXY`, `wrangler pages dev` routes Worker subrequests through them.
> A proxy that refuses `api.brevo.com` makes sending fail with
> `internal error; reference = …`, which reads like the mail provider's fault
> and is not. `NO_PROXY` is not enough — Miniflare ignores it. Unset them:
>
> ```bash
> unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy
> npx wrangler pages dev public --port 8788
> ```
>
> Production has no such proxy, so this only affects local development.

## Deploying

**1. Create the database** (skip if you already have it)

```bash
npx wrangler d1 create esmeringhoy
```

Put the `database_id` it prints into `wrangler.toml`. It is already there.

**2. Deploy**

```bash
npx wrangler login          # once, opens a browser
npm run deploy
```

Or connect the repo in the dashboard: Pages → Create → connect Git → build
command empty, output directory `public`. Pages picks up `functions/` on its own.

**3. Nothing else.** The Function creates its tables on the first request.

**4. Bump the asset version.** `public/app.html` links `styles.css` and
`app.js` with `?v=`, and the public pages do the same for `site.css` and
`site.js`. Change that string whenever either file changes. A page
that is already open never re-fetches its own assets, so a deploy can be live
for hours while the tab in front of you still runs the old bundle — every
server-driven thing updates (status, queue, track) and nothing visual does,
which reads as "my change didn't work". `checkBuild()` in `app.js` covers the
other half: an open tab polls `/api/health` and reloads itself when the deployed
commit moves, but only while the tab is hidden, so it never cuts a song.

There is **no API token anywhere**. D1 is bound to the Function as `env.DB`, so
there is no credential in the code, the config, or the browser. The only secret
this app could leak is a user's password, and it never stores one in a readable
form.

---

## Accounts

| Concern | How it is handled |
|---|---|
| Password storage | PBKDF2-SHA256, 16-byte salt per user, iteration count stored in the hash |
| Work factor | 50,000 by default — see **The 10 ms budget** below |
| Session | 32 random bytes, `HttpOnly` `SameSite=Lax` cookie, stored **only as a SHA-256 hash** |
| Revocation | opaque token row, deleted on logout; no JWT, so "log out" means something |
| User enumeration | wrong password and unknown user return the same 401 and do the same work |
| Brute force | 12 failed attempts per IP per 10 min, counted in D1 (isolates are not shared) |
| CSRF | `SameSite=Lax` plus an `Origin` check on every POST |
| Email verification | pending accounts cannot sign in or use OTP until the link is opened |
| Bot protection | Cloudflare Turnstile, verified server-side; off when no secret is set |

The desktop app cannot render the widget itself: its webview origin is
`tauri.localhost`, which no site key can list. `public/captcha.html` (served at
`/captcha`) hosts it for the app instead — it reads the site key from
`/auth/config` and hands the token back to the app in a URL fragment. That page
has to stay deployed with the API, and `esmeringhoy.pages.dev` has to be on the
site key's domain list.

Each account gets its own playlists, selected artists, taste profile and lyric
settings — **shared by every device you sign in on**. What is playing, the
queue, the history, the volume and the current view are **per device**: two
logins are two players. The chart, home feed and lyric cache are shared.

### Registration, activation and password reset

Signing up no longer signs you in. `POST /auth/register` creates the row with
`status = 'pending'`, mails a single-use link, and returns **without** a session
cookie. Until that link is opened the account cannot sign in and cannot use
OTP — `POST /auth/login` answers `403` with `code: 'pending'` once the password
is verified, so the owner knows why.

| | |
|---|---|
| Activation token | 32 random bytes, base64url, stored **only as SHA-256** |
| Lifetime | 24 hours, single use |
| Resend | 5 per address/hour, 10 per IP/hour |
| Reset token | same shape, 1 hour |
| Reset side effect | password replaced **and every session for that user deleted** |

`POST /auth/forgot` always answers 200 with the same sentence, whether or not
the address exists. `POST /auth/reset` is the only place a new password is
accepted; the token is claimed with a conditional `UPDATE … RETURNING`, so two
clicks on the same link cannot both succeed.

Accepted mailboxes are an **allowlist**, not a blocklist: Gmail, Proton,
Outlook, Tuta. Anything else is refused with a message naming the four. On top
of that a disposable-domain list (bundled, refreshed daily from
`disposable-email-domains`) is checked as defence in depth — the allowlist is
what actually holds, because throwaway domains change faster than any list.

Gmail normalisation applies to Gmail only: lowercased, dots removed from the
local part, `googlemail.com` folded to `gmail.com`. So `john.smith@`,
`j.ohnsmith@` and `johnsmith@` are one account. Proton, Outlook and Tuta treat
dots as significant and are left alone. The canonical form lives in
`users.email_norm`, which carries a unique index.

### Signing in with an email code

The **Email code** tab — or **Use a one-time code instead** under the password
field — sends a 6-digit code instead of asking for a password. OTP signs in to
an existing **active** account; it never creates one, which would be a way
around activation. Asking for a code for an unknown address answers the same as
for a known one and sends nothing.

**An account only matches on an email it already has.** Password accounts start
with none, so sign in with a code would not find them. Attach one first: the
user menu → **Account** → enter the address. `/api/account/email` is the
endpoint.

| | |
|---|---|
| Code | 6 digits, hashed at rest with the address as salt |
| Lifetime | 10 minutes, single use |
| Guesses | 5 per code, then it is burned |
| Rate limit | 10 codes per address per hour, 15 per IP per hour |
| Enumeration | `start` answers the same whether or not the account exists |

Sending goes through **Resend or Brevo** (`functions/_lib/mail.js`). Whichever
key is present wins; Resend is checked first. The key is a Worker secret,
server-side only:

```bash
# local
echo 'RESEND_API_KEY=re_...' > .dev.vars     # gitignored, see .dev.vars.example

# production
npx wrangler pages secret put RESEND_API_KEY
```

### You do not need to buy a domain

Both providers have a free route:

| | Cost | Needs a domain? | Free tier |
|---|---|---|---|
| **Resend** | free | yes — but a **free subdomain** counts | 100/day |
| **Brevo** | free | **no**, just a verified sender address | 300/day |

**Resend + free subdomain.** Resend verifies a domain by DNS records. Any
subdomain you can edit DNS for will do — `freedns.afraid.org` hands out
`yourname.mooo.com` with full A/MX/TXT control, free and without a card. Add that
in Resend → Domains, create the records it lists, then set
`MAIL_FROM="Esmeringhoy <login@yourname.mooo.com>"`. DuckDNS is *not* enough: it
holds a single TXT record and Resend needs several.

**Brevo, no DNS at all.** Add your own Gmail under Senders & IP → Senders,
confirm the email, and you can send to any recipient from that address. Set
`BREVO_API_KEY` and `MAIL_FROM="Esmeringhoy <you@gmail.com>"`. This is the
shortest path if DNS is not your idea of fun.

Until either is done, Resend answers **403** for every recipient except the
address on the Resend account itself, and the API says so in as many words.

In production the same two values are Worker secrets:

```bash
npx wrangler pages secret put MAIL_FROM     # "Esmeringhoy <login@…>"
npx wrangler pages secret put BREVO_API_KEY # only if using Brevo
```

The email itself is plain HTML with inline styles — dark, monospaced code, no
images, so it renders in a text-only client too.

### The 10 ms budget

Workers Free allows **10 ms of CPU per request, hard**. Password hashing is the
only CPU-heavy thing here, so it sets the work factor. Measured on this machine:

| Iterations | CPU | Fits |
|---|---|---|
| 50,000 | 7.3 ms | Workers Free |
| 210,000 | 28 ms | Paid |
| 600,000 (OWASP) | 81 ms | Paid |

So the default is 50,000, and `AUTH_ITERATIONS` raises it. Because the count is
stored inside each hash, raising it does **not** invalidate existing passwords —
the next successful login rehashes to the new setting. Move to Workers Paid
($5/mo) and set it to 600000.

---

## Architecture

Cloudflare Pages serves static files and runs `functions/` on the Workers
runtime. It cannot run a Node server: no long-lived process, no `http.createServer`,
no memory between requests. So the backend was ported rather than wrapped.

| Belatstrap | Esmeringhoy |
|---|---|
| `music_core.h` controller | `functions/_lib/player.js` |
| MFPlay | `<audio>` in the browser |
| WebView JS bridge (`OnMessage`) | `POST /api/cmd` |
| `PushState()` snapshot | `GET /api/state`, polled every 1.5 s |
| loopback audio proxy | `GET /api/stream/:id` |
| state.json | one `player_state` row per account |

**The browser never decides what plays next.** It reports that a track ended and
renders whatever comes back.

**Every request rebuilds the player from its document.** That is the central
consequence of having no memory: `serialize()` must round-trip *everything* the
UI shows — queue, mix, results, view, playlist mode — or it vanishes on the next
poll. Work that outlives the response (radio, mix building, lyrics, catalogue
warming) goes to `ctx.waitUntil()` and saves when it settles.

**Two documents, not one.** They used to be a single blob per account, so every
device read and wrote the same row: starting a track on a phone also started it
on the desktop, and a tab switch on one moved the other. `player_state` now
holds only the account's library — playlists, taste, artists, searches, lyric
settings — and `device_state` holds one row per login with playback and
navigation. `loadDoc()` merges the two on the way in, `splitDoc()` splits them
on the way out, and the library row is written only when its contents actually
changed, so two devices playing at once cannot overwrite each other's playlists.
A device *is* a login: the session's token hash, or `key-<id>` for the developer
API. Rows written before the split are migrated on first read — the first device
to arrive keeps the playback that was already there, then the row is rewritten
without it.

**Polling, not SSE.** A streaming response would hold an invocation open per
client. A 1.5 s poll costs two indexed reads and ~12 ms, and stops when the tab
is hidden.

**The catalogue is not polled.** The artist list is ~40 KB; sending it every
1.5 s would be absurd. It is fetched once from `/api/catalog` and kept by the
client. Only the list the current view renders is included in a poll, which
keeps a Home poll near 4 KB instead of 34 KB.

**Switching views does not get undone by a late poll.** The server owns the
view, so a tab click is a round trip. What made it read as a dead button was a
poll that had started earlier landing afterwards and dragging the UI back to the
view you just left. Every snapshot carries a revision and the client ignores
anything older than what it already has, so a poll in flight when you click
cannot undo the click.

**The catalogue is per country, not global.** It used to be one row for the
whole site, warmed by whoever happened to arrive first, and the region was
resolved by asking an external IP service *from inside the Worker* — which
answers where the Worker egresses from, not where the visitor is. A visitor on
a Singapore VPN got the Philippines, because that is where the cache was
warmed. `request.cf.country` is the visitor's country, free and already
resolved at the edge; the catalogue is cached under that code (`catalog:v3:SG`)
and the market is passed to YouTube Music explicitly.

The catalogue row is also memoised per isolate for 15 seconds. It changes about
once a week, but it was being read and parsed on every command — including a tab
switch, which needs none of it.

**The audio is proxied, not handed over.** The resolved googlevideo URL is signed
for the Worker's egress IP (`ip=` in the query string), so the browser could not
use it and should not see it. The Function relays byte ranges.

---

## URLs

One document, but every view has its own address, so a link can be shared and
the back button works.

| Path | Shows |
|---|---|
| `/login`, `/register`, `/code` | the sign-in screen, on that tab |
| `/home` | the feed |
| `/mix` | artist mix |
| `/playlists` | playlists |
| `/queue` | the queue |
| `/lyrics` | lyrics for the current track |
| `/now` | now playing |
| `/search?q=` | search results |
| `/artist/<id>` | an artist's profile — top songs and releases |

`public/_redirects` rewrites each of those to `app.html` with a 200, so the
address bar keeps the path. The target is `/app`, not `/app.html`: Pages
308-redirects any `.html` request to the pretty URL, which would throw the path
away before the app saw it. They are listed one by one rather than as
`/*  /app  200`: a catch-all would sit in front of `/api/*` if the Function ever
failed to match, and every auth call would come back as HTML. Adding a view
means adding a line there. `/`, `/download` and `/terms` are real files and
need no rule.

The player still owns the view — a click changes both the URL and the server
state, and a command that moves the view (skipping the artist gate, starting a
playlist) rewrites the URL from the snapshot. On a cold load it is the other
way round: the path wins, and `/queue` sets the view before the first poll
lands. Signing in from `/login` replaces the history entry with the view, so
back does not return to the form.

---

## Mechanics ported

| Mechanic | Behaviour |
|---|---|
| **Stream resolution** | VISIONOS client (101) + harvested `visitorData` — the only client returning unenciphered URLs |
| **Radio** | `/next` with `playlistId=RDAMVM<id>`, ~50 tracks, no local scoring |
| **Mix builder** | one search per artist, `clamp(60/n, 3, 20)` each, round-robin interleaved, republished per artist |
| **Same-song dedupe** | `artist + title-without-(qualifiers) + 5s duration bucket` |
| **Next cascade** | playlist mode → queue → repeat-all refill → radio autoplay. Never silence. |
| **Two shuffles** | queue: random index, erase. Playlist: Fisher-Yates pass excluding current |
| **Repeat** | off / all / one; repeat-one keeps playlist mode |
| **Taste profile** | +0.05 for ≥70% played, −0.10 under 25%, ±1 clamp, per account |
| **Lyrics chain** | 6 providers asked **in parallel** and read in preference order, first **synced** wins, plain as fallback, ±5 s duration match, LRC coverage check, 4 s per request, 24 h miss TTL, per-track offset and skip list |
| **Region** | `request.cf.country` — the visitor's country, resolved by Cloudflare at the edge. One catalogue per country, cached separately. |
| **Artist discovery** | 40 from `FEmusic_charts` + 50 global from kworb + iTunes artwork per tile |
| **Artist profile** | search runs the song filter *and* the artist filter at once, so a name resolves to a profile; one browse gives the header, the "Top songs" shelf, the video carousel and the album/single carousels. **Follow** on the profile adds the artist to the mix list and rebuilds it, so their tracks start appearing in *Your mix* |

---

## The gate

A drag-the-piece challenge before the site. Shown on a **new public IP** always,
and on about one visit in five after that — one decision per address per day, so
it does not flip between page loads.

- **The artwork is generated per challenge** from a random seed: the light pools,
  the notch position and the piece all differ every time, so there is nothing to
  memorise or replay.
- **Bound to the IP** Cloudflare reports (`cf-connecting-ip`). A pass solved on
  one address does not transfer to another.
- **Single use, 180 s expiry.** A wrong answer burns the challenge and issues a
  fresh image rather than allowing a retry loop.
- **Behaviour is checked, not just position.** Fewer than 6 pointer moves or
  under 250 ms is rejected — a script that posts a coordinate fails.
- Solving sets an `esm_hp` cookie for 24 h, bound to the same IP.

It is also keyboard-operable: the piece is a `role="slider"`, arrow keys move it,
Enter submits. Drag-only would fail WCAG 2.5.7.

**What it is and is not.** This is a UX gate, not a security boundary. The site
is still served to anyone who skips the page and calls the API directly. Making
it a real boundary means also requiring the pass on `/api/auth/register` — one
line — but then any script that registers has to solve a challenge, including
your own tests. That trade-off was left to you rather than assumed. The control
that actually limits *who* can use this is `REGISTRATION`, below.

---

## Who can play, and what "hiding it" can mean

There is no hidden endpoint to find. The browser has to fetch the audio, so
every request the player makes is visible in devtools — an endpoint cannot be
hidden from anyone who can open one. What *can* be done is making the credential
worthless to anybody else, and that is what changed.

**A stream request must now name a track in your own player.**
`GET /api/stream/:id` used to serve any id a signed-in caller named. An account
was the only thing between a stranger and any track on the service, and the id
was the only thing they had to know — so the endpoint was, in effect, an open
relay with a sign-up form in front of it. It now checks the id against that
account's own document — playing, queued, just played, in the mix, or in the
results being browsed — and answers `403` otherwise. A copied URL is useless to
another account, and there is no id to walk.

**The developer API gets 4 GB of audio per day. The website does not.**
Requests were the wrong unit: a single response can carry a whole track, so
"300 requests" was really "up to 300 tracks", and a script could take 740 before
anything noticed. Bytes are what a download actually costs. 4 GB is ~44 hours of
playback at Opus's ~207 kbps — more than a day can hold — so no listener can
reach it by listening; a script pulling faster than real time spends it in about
half an hour and then waits. A 4000-request cap sits behind it as a flood
backstop.

This is applied **by credential, not by URL**: any request carrying an `esm_` key
is budgeted, whichever endpoint it uses. Only the website's own cookie session is
exempt, which is what "the site is uncapped" actually means. Tying it to the
credential rather than the path is what stops a key from dodging the budget by
calling `/api/stream` instead of `/api/v1/stream`.

### Three credentials, three doors

| Credential | What it opens |
|---|---|
| session **cookie** | the website |
| **`esm_` key** | the API — every endpoint the site uses, budgeted |
| session **token** in `Authorization` | key management only: `/api/keys*` |

That third row is a rule worth knowing, because it used to be wider. A session
token exists so the portal — another origin, no cookie — can manage keys. It
used to authenticate *every* route, which meant anyone could log in with a
password, take the token out of the response body, and drive `/api/cmd` and
`/api/stream` from their own server **with no key at all**. That was the bypass:
the key was never the gate, the account was. It is now refused outside
`/api/keys*`, so a program that wants to play has to hold a key.

A key is still issued by an account, though, so an account is still what someone
actually needs. That is `REGISTRATION`, above, and nothing else.

**Registration is the real gate, and it is configurable.** `REGISTRATION` in
`wrangler.toml`:

| Value | Effect |
|---|---|
| `open` | anyone can register — the default, and what this shipped with |
| `invite` | needs `REGISTRATION_INVITE`, entered on the sign-up form |
| `closed` | no new accounts at all; existing ones keep working |

Existing accounts are never affected in any mode, including signing in with an
emailed code — refusing that would lock people out of their own music.

What none of this changes: somebody with an account can still ask the player to
play a track and then stream it, because that *is* the product. If the service
must not be usable by the public, close registration. Everything else limits
how much one account can take, not who may have one.

---

## Deliberate differences from the C++ player

1. **A play is never dropped** — the C++ version shares a busy flag between
   "play" and "build mix", so clicking a track mid-build does nothing.
2. **The artist gate is dismissible** — locking a visitor out of search is hostile.
3. **The snapshot is scoped** — only the visible view's list is sent.

Everything else follows `MusicPlayNext`, `MusicPlaylistPeekNext` and
`MusicStartRadioAsync` line for line: playlist mode first, then the queue, then
repeat-all, then radio seeded from the track that ended. A radio fill is
additive — it lands behind whatever you queued, and replaces only the previous
fill, so the queue view's "radio continues after these" is true and Next walks
the list you built. The last playlist entry seeds radio so the fall-through
lands on music.

---

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/auth/register` | — | `{username, password}` → user + state |
| `POST` | `/api/auth/login` | — | `{username, password}` → user + state |
| `POST` | `/api/auth/email/start` | — | `{email}` → sends a 6-digit code |
| `POST` | `/api/auth/email/verify` | — | `{email, code}` → user + state, creates on first use |
| `POST` | `/api/account/email` | ✓ | `{email}` → attaches an address to the signed-in account |
| `POST` | `/api/profile` | ✓ | `{displayName}` → the account with its new name (empty clears it) |
| `POST` | `/api/profile/avatar` | ✓ | `{image}` data URL (JPEG/PNG/WebP, ≤ 200 KB) → the account with its new picture |
| `DELETE` | `/api/profile/avatar` | ✓ | removes the picture |
| `GET` | `/api/avatar/:username` | — | the profile picture; `?v=<upload time>` is cached hard |
| `POST` | `/api/auth/logout` | ✓ | revokes this session only |
| `GET` | `/api/auth/me` | ✓ | current user, or 401 |
| `GET` | `/api/state` | ✓ | polled snapshot |
| `GET` | `/api/catalog` | ✓ | artists, home feed, region (fetched once) |
| `POST` | `/api/cmd` | ✓ | `{cmd, ...}` |
| `GET` | `/api/stream/:videoId` | ✓ | ranged audio relay, only for tracks in your own player |
| `GET` | `/api/video/:videoId` | ✓ | ranged video relay for the same track |
| `GET` | `/api/videofind?title=&artist=` | ✓ | the music video for a song, not its art track |
| `GET` | `/api/songfind?title=&artist=` | ✓ | the song behind a music video |
| `POST` | `/api/import/match` | ✓ | `{rows:[{t,a,d}]}` → matched tracks, ten rows a call |
| `GET` | `/api/playlist/:id` | ✓ | playlist with tracks |
| `GET` | `/api/artist/:id` | ✓ | artist profile: top songs and releases |
| `GET` | `/api/album/:id` | ✓ | an album's tracks |
| `GET` | `/api/thumb?name=` | ✓ | 302 to artist artwork |
| `GET` | `/api/android-info` | — | newest Android APK release (version, size, URL) |
| `GET` | `/api/health` | — | liveness |
| `GET` | `/api/gate` | — | whether this IP must solve the challenge |
| `GET` | `/api/captcha` | — | a fresh challenge (art + piece) |
| `POST` | `/api/captcha/verify` | — | `{id, x, moves, ms}` → pass cookie |

Commands: `back`, `search`, `play`, `playList`, `next`, `prev`, `ended`, `togglePlay`,
`transport`, `volume`, `shuffle`, `repeat`, `queueAppend`, `queueNext`,
`queuePlayAt`, `queueRemove`, `queueMove`, `queueClear`, `playlistCreate`,
`playlistDelete`, `playlistRename`, `playlistAdd`, `playlistRemove`,
`playlistMove`, `playlistPlay`, `playlistImport`, `toggleArtist`, `followArtist`,
`clearArtists`, `buildMix`,
`changeArtists`, `skipGate`, `clearHistory`, `clearSearches`, `lyricsOffset`,
`lyricsCycle`, `setLyricSources`, `setView`.

`lyricsCycle` takes `{ from }` — the source currently on screen. It is added to
that track's `skipSources`, the chain re-runs without it, and the cached answer
for that skip set is dropped first so the button always does something. Skipping
the last remaining source starts the chain over.

---

## Developer API

Other apps can play tracks through this server. Most of what the site can do is
reachable with an **API key**: `Authorization: Bearer esm_…`. A key belongs to
the account that made it, so its plays land on that account: playlists, taste
and artist picks are the same ones the website uses, and anything the key adds
shows up there.

What a key does *not* share is a player. Each key is its own device
(`key-<id>`), with its own queue, history and current track — so a script
playing a track cannot start audio in your browser or move its view, and
`/api/v1/state` reports what that key is doing rather than what your browser is
doing.

Keys are 43 random characters, stored **only as a SHA-256 hash** (the same
pattern as sessions), shown once at creation, capped at 10 active per account,
and limited to **60 requests per minute**. Login with `{ "token": true }`
returns the session token in the body instead of only a cookie — that is how
the portal, which lives on another origin, authenticates.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/v1/search?q=` | key | song search |
| `POST` | `/api/v1/play` | key | `{track}` / `{videoId}` / `{q}` → starts it |
| `GET` | `/api/v1/state` | key | this key's player snapshot |
| `POST` | `/api/v1/stream-url/:id` | key | 5-minute signed URLs — `url` for audio, `videoUrl` for the picture |
| `GET` | `/api/v1/stream/:id?st=` | signed URL | ranged relay (206); add `&v=1` for video, `&q=low` for 360p |
| `POST` | `/api/keys` | session | `{name}` → the key, once |
| `GET` | `/api/keys` | session | list (prefix only) |
| `DELETE` | `/api/keys/:id` | session | revoke |

**Signed stream URLs exist because `<audio src>` cannot carry a header.**
Exchange the key for `/api/v1/stream/<id>?st=…` (valid 5 minutes, bound to that
one video) and hand that to a browser. Plain `Range` requests work for
server-side clients.

**The picture comes with it.** `stream-url` also returns `videoUrl` — the same
token with `&v=1`, relaying the video (1080p; add `&q=low` for 360p). It is
budgeted like the audio: a byte of picture costs what a byte of sound costs, so
asking for the video cannot be used to slip past the 4 GB day. Drive it the way
the site does — muted `<video>` following an `<audio>` element that owns the
clock.

**Not on `/api/v1`:** artist profiles (`/api/artist/:id`) and the two lookups
that find a music video for a song (`/api/videofind`, `/api/songfind`). A key
can reach them on those paths — the session gate accepts keys — but they sit
outside `/api/v1`, so the 60-per-minute key limit does not apply to them. Treat
them as internal until they are promoted.

The exchange only succeeds for a track the account has actually played or
queued — call `/api/v1/play` first, which the quick start already does. Without
that check a key was a way to mint an audio URL for any video on YouTube, which
made the API a relay in the same sense the site's stream endpoint used to be.

A key also opens the full command surface — `POST /api/cmd` with the same
header does everything the website can.

```bash
BASE=https://your-site.pages.dev
KEY=esm_…   # from the portal

# find, play, listen
curl "$BASE/api/v1/search?q=get+lucky" -H "Authorization: Bearer $KEY"
curl -X POST "$BASE/api/v1/play" -H "Authorization: Bearer $KEY" \
     -H 'content-type: application/json' -d '{"q":"get lucky"}'
curl -X POST "$BASE/api/v1/stream-url/VIDEO_ID" -H "Authorization: Bearer $KEY"
curl "$BASE/api/v1/stream/VIDEO_ID?st=…" -H 'Range: bytes=0-65535' -o chunk.webm
```

**CORS.** `/api/v1/*`, `/api/keys*`, `/api/auth/*` and `/api/gate` answer
cross-origin with `Access-Control-Allow-Origin: *` (no credentials, so a cookie
session is never usable from another origin). Cross-origin POSTs are still
refused unless they carry a bearer token or are the login/register/code
endpoints themselves — the site's own `Origin` check is untouched.

### The portal

`portal/` is a second, static site in the same repo — no build, no
dependencies. Three pages, one job each:

- **`/login` — sign in.** Password or email code. With a session in hand it
  replaces the URL with `/keys`; the player's **API** menu entry lands on
  `/docs`, one click from here.
- **`/keys` — your keys.** Generate (shown once, with a copy button), revoke
  them. Nothing else on the page. Without a session it replaces the URL with
  `/login`.
- **`/docs` — the API.** The three-call quick start, the endpoint reference,
  the rules (signed URLs, rate limit, CORS), and a live playground that
  searches, plays and streams with a pasted key — or the one you just
  generated, carried over in the same tab.

  The quick start is written six times — **curl, JavaScript, TypeScript,
  Python, Go, C#** — and one choice at the top of the card drives all three
  steps. Every variant is in the HTML and toggled by CSS, so the page still
  shows real code with the script blocked, and switching costs no fetch. The
  choice is remembered per browser (`esmDocsLang`), and applied from a tiny
  `<head>` script before first paint so a returning visitor never sees the curl
  block flash first. Each step has a Copy button that copies whichever variant
  is on screen. Step 3 is idiomatic per runtime: `<audio>` for JavaScript and
  TypeScript, a plain `Range` request for Python, Go and C# — the two ways a
  signed URL is actually consumed.

`portal/_redirects` maps `/login` and `/keys` to the root document with a 200 —
same rule as the player, including the `to = /` part, because Pages
308-redirects `/index.html` to `/`. `/docs` needs no rule: Pages serves
`docs.html` at `/docs` on its own. Which card is on screen is decided from the
session, not from the path, so a stale bookmark still lands somewhere sensible.

**Push to deploy.** Both Pages projects are connected to the `Esmeringhoy`
GitHub repo — a push to `main` rebuilds both sites automatically:

| Site | Builds | URL |
|---|---|---|
| player + API | `public/` + `functions/` via `wrangler.toml` (D1 bound) | `esmeringhoy.pages.dev` |
| key portal + `/docs` | `portal/` only (root dir `portal`) | `esmeringhoy-portal.pages.dev` |

The portal project's build command runs `scripts/gen-portal-config.mjs`, which
writes `portal/config.js` (gitignored) with `window.ESM_API_BASE` pointing at
the player — that is how a deployed portal knows where the API lives without
any visitor configuration. Override the baked URL with `ESM_API_BASE=…` if the
player moves. `npm run deploy` / `npm run deploy:portal` still work as manual
direct-upload fallbacks.

```bash
npm run portal         # local: http://127.0.0.1:8789 (talks to :8788)
```

The API base it talks to is the field in its top bar (persisted per browser;
`?api=https://…` presets it). Point it at wherever the main app runs.

---

## Files

```
functions/
  api/[[path]].js   the whole API: routing, auth handlers, state
  _lib/db.js        D1 access + schema migrations
  _lib/auth.js      PBKDF2, sessions, cookies, rate limit, origin check
  _lib/player.js    one player per account — queue, cascade, taste, mix
  _lib/catalog.js   shared chart / region / trending, D1-cached
  _lib/innertube.js YouTube Music client (WEB_REMIX 67, VISIONOS 101)
  _lib/stream.js    ranged audio proxy + URL cache
  _lib/lyrics.js    6-provider chain, per-account order, D1-cached
  _lib/captcha.js   gate challenge: seeded artwork, notch, verification
  _lib/otp.js       6-digit email codes: hashing, expiry, rate limits
  _lib/mail.js      Resend or Brevo, chosen by which key is present
  _lib/core.js      pure algorithms (sameSong, interleave, LRC/TTML)
  _lib/keys.js      developer API: API keys, bearer auth, signed stream URLs
  _lib/limits.js    fixed-window counters: key rate limit, stream quota, captcha
  _lib/access.js    pure rules: who may stream a track, who may register
public/
  index.html        the landing page: nav, hero, features, showcase
  download.html     /download — the Windows installer and build details
  terms.html        /terms — the terms of service
  terms-android.html /terms-android — the terms specific to the Android app
  app.html          the player: shell, SVG sprite, gate, auth screen, modals
  css/styles.css    the player's styles
  css/site.css      the public pages' styles
  css/legal.css     the terms page
  js/site.js        nav, reveal-on-scroll, download metadata
  js/android3d.js   the homepage's 3D phone, showing the real app screen
  js/app.js         DOM, <audio>, command channel, polling, auth flow
  js/playback.js    pure rules: replay after a track ends, resume points
  js/spotify.js     pure: reads an Exportify CSV/JSON into rows
portal/             the developer portal — its own static site
  index.html        sign in, generate/revoke keys
  docs.html         /docs — six-language quick start, reference, playground
  css/portal.css
  js/shared.js      API base, fetch helper, toast — shared by both pages
  js/portal.js      keys page
  js/docs.js        docs + playground
scripts/
  init-cloud-d1.mjs applies schema.sql to the real D1 over REST
wrangler.toml       D1 binding + AUTH_ITERATIONS
schema.sql          the DDL — the single source of truth
.dev.vars.example   where the mail secrets go, and why
test-auth.mjs       29 assertions: rules, sessions, isolation
test-otp.mjs        13 assertions: email codes, expiry, attempt cap
test-captcha.mjs    14 assertions: gate challenge, tolerance, single use
test-e2e.mjs        48 assertions: the mechanics
test-api.mjs        keys, bearer auth, /api/v1, CORS, signed stream URLs
test-rules.mjs      46 assertions: counters, budget, stream rights, registration
test-devices.mjs    25 assertions: the library/session split and its migration
test-playback.mjs   37 assertions: replay after a track ends, the queue, resume points
test-region.mjs     18 assertions: the visitor's country, one catalogue each
test-lyrics.mjs     27 assertions: the source cycle, its cache key, chain timing
test-import.mjs     36 assertions: Exportify CSV, quoting, durations, the import command
test-video.mjs      26 assertions: view counts, and which upload is "the video"
test-follow.mjs     18 assertions: following an artist, the mix list, its ceiling
test-access.mjs     stream rights per account, and the registration modes
```

---

## Mobile

The web player does not play full tracks on a phone. Tapping play there opens a
sheet pointing at the Android app; browsing, search, playlists and the queue
keep working. `IS_MOBILE` is user-agent based on purpose — a narrow desktop
window must keep playing, so a width test would be wrong.

The refusal is client-side: `send()` drops the playback commands before they
reach the server, and `syncAudio()` never starts audio on a phone as a second
line of defence. The portal's `/docs` playground is gated the same way — it has
its own `<audio>` element, so without that it was a way to listen on a phone.

Detection is the user agent, plus a touch check for iPadOS (which claims to be a
Mac) and for Android's "Request desktop site", which rewrites the UA to a Linux
one. The touch clause is bounded to a phone-sized screen so a touchscreen laptop
still plays.

**This is a product decision, not a security boundary.** The stream endpoint
does not ask what kind of device is calling, so anyone holding a signed URL can
still play it in a mobile browser tab — and that is not fixable from the client.
Enforcing it server-side would mean refusing mobile user agents in the stream
handler, which would also lock out the APK unless it identified itself with a
header. Not done, deliberately.

`ANDROID_APP_URL` in `public/js/app.js` points at the APK on GitHub Releases
(the app repository, `yekigarcia79-arch/Esmeringhoy-Mobile`). The sheet
refreshes the link from `/api/android-info` when it opens, so a new release
lights up without a code change; the constant is the fallback when that
request fails. The homepage's Android section uses the same endpoint for its
version and size, and its "Download for Android" button is a direct link to
the release asset.

## Video

The player bar carries a **Video** toggle under the track title. Turning it on
swaps the artwork for the video and takes you to the Now view; clicking the
frame goes full screen.

**A song's own id is usually not a video.** Most YouTube Music "songs" are art
tracks — the album cover encoded as a still — so playing the song id gives you
a photograph in a video frame. Pressing Video therefore asks
`/api/videofind?title=&artist=&id=&dur=` for the actual music video. Playback
then switches to that id, so picture and sound share one timeline. Tracks opened
from an artist's video shelf already are videos and skip the lookup.

The lookup runs three queries — the full credit, then the primary artist alone,
then "title official video" — because an `&` in the credit ("Kendrick Lamar &
SZA") pushes the official upload off the first page entirely. Every variant is
asked and the whole pool is scored once; scoring query by query let a later,
worse result win. The song's own id is excluded from the candidates, so the art
track can never be the answer.

Ranking, in order:

1. names both the song **and** the artist (lyric re-uploads by third-party
   channels fail this and are dropped);
2. a clean title — not a lyric video, a cover, a remix, a sped-up edit or an
   "(Audio)" upload;
3. the artist's own channel, exactly;
4. **audience** — an upload with three times the views of the alternative is the
   one people mean, even when it is not the longer one;
5. longer than the song, which is what separates a video from the song's own
   upload when the two are otherwise identical;
6. then plain popularity, then length.

The duration tie-break is why `luther` returns its 5:12 video rather than the
2:58 audio upload (184M views against 69M — a 2.7× gap, below the threshold),
while `Die With A Smile` returns the official video (1.9B views, same length as
the song) rather than a 98M-view upload that happens to run 30 seconds longer.
`test-video.mjs` pins that order without touching the network.

**Audio puts the song back.** Switching to a video replaces the track, so
turning Video off would otherwise leave the video's mix playing with only the
picture hidden. The pair is remembered in the tab (`esmVideoPair`), so Audio
switches playback back to the song it came from — and a reload mid-video still
knows what to return to. A video opened straight from an artist's shelf has no
pair recorded, so `/api/songfind` looks the song up by title and artist, the
mirror image of the video lookup and with the tie-break pointing at the shorter
upload. If nothing matches, the video's own audio keeps playing and the UI says
so.

No YouTube client returns a muxed stream any more — audio and video are
separate adaptive formats, and every other client is unplayable for this
catalogue — so the `<video>` is **muted and slaved to the audio element**, which
stays both the clock and the sound. It is nudged back into line when it drifts
past 0.45 s rather than being seeked every frame.

**Seeking works from either side.** The native full-screen bar seeks the video,
so that seek is pushed onto the audio clock (`seeked`), and the drift correction
stands down while `seeking` is true — otherwise the picture snaps back to the
audio's position mid-drag, which reads as "the indicator moves but nothing
happens". Play and pause in full screen are mirrored the same way.

**The player bar shows it too.** While video mode is on, the 52 px thumbnail
becomes a live preview and the button itself goes 16:9 — a wide rectangle rather
than a square with a letterboxed sliver inside it. Clicking it opens the Now
view, where clicking the frame goes full screen. It is a **second, 360p stream**
(`/api/video/:id?q=low`), because pulling 1080p twice for a thumbnail would
double the bytes for no visible gain.

`/api/video/:id` reuses the same player response as the audio (one call answers
both) and picks **1080p** — `137` (H.264), then `248`/`399`, before dropping to
720p. Resolution first, codec second; the earlier order put 480p and 360p ahead
of 1080p, so any video without a 720p stream came out at 360p. It applies the
same rights check as the audio: if the track is not in this device's player,
there is no picture either. The mobile gate hides the button and shows the app
sheet instead.

**Lyrics are off in video mode.** Watching is watching: the Now view's lyric
teaser, the Lyrics view and the synced highlight all stand down, and the Lyrics
tab says so rather than showing an empty page. Switching back to Audio restores
them.

## Playlist loader

A playlist that lives on Spotify can be brought over in one step, without an
account link or an OAuth dance. [Exportify](https://exportify.net)
(`pavelkomarov/exportify`, GPL-3.0) exports any playlist to CSV from the browser
— its file is the input. No code is taken from that project; only the shape of
its export is read.

The Playlists tab has a drop zone. A file is parsed **in the browser**
(`public/js/spotify.js`, pure, no DOM) and only the rows go to the server, ten at
a time:

```
POST /api/import/match   { rows: [{ t, a, d }] }  ->  { tracks, misses }
```

Each row is a title, an artist and a length. The server searches YouTube Music
for it, scores the candidates, and returns a track the player can actually
stream. Ten rows per request keeps every invocation short — one call for a
300-track file would outlive the request — and lets the page show real progress.
Matched rows become a playlist through `playlistImport`; rows that could not be
matched are counted and reported, never silently dropped.

Columns are found by header name, not position, because Exportify's column set
has changed over the years: `Track Name`, `Artist Name(s)`, `Album Name` and
`Duration (ms)` are all that is read, from either the current or the older
header. Quoted fields, embedded commas, quotes and newlines, CRLF and a
byte-order mark are handled. `Duration` is accepted as milliseconds, seconds or
`m:ss`. A JSON export and a plain `Artist - Title` list also work.

The duration is not decoration: it is the tie-break that picks the album version
over a live take, a remix or a lyric upload when several results match the name.
A 5-row file matches in about half a second; the ceiling is 500 rows per file
and 400 lookup batches per ten minutes.

## Design

Strictly monochrome chassis. Every surface, border and glyph is black, white or
a neutral between them. Type is three roles: **Archivo Black** for display,
**Inter** for UI, **JetBrains Mono** for every number.

**The mark is a halftone portrait**, cropped to the head so it still reads at
26 px, and round — a square crop of a face looks like a badge. The same file
sits in the player's topbar, on the sign-in screen at 132 px, and in the
portal's header. `img/mark.jpg` (256 px) is the header size, `img/icon.png`
(64 px) the favicon, `img/logo.jpg` (640 px) the sign-in portrait; the 1080 px
original is not shipped, because 264 KB behind a 30 px logo is not a trade
worth making.

**Colour enters in exactly one place: the album art.** Not just as a thumbnail —
the current cover is also laid behind the whole page, blurred to 96px and held at
low opacity, so the room takes on the artwork's colour. That is the one thing
Spotify does that is worth copying, and it keeps the rule intact: the palette is
still the artwork's, never the app's. Two layers cross-fade on a track change.

**Thumbnails are requested at the size they are drawn.** YouTube hands out
`=w120-h120` by default, which is a three-fold upscale behind the Now view's
280 px cover — the blur that made the art look cheap. The same asset is served
at any size, so `art()` rewrites the query to match the slot: 120 in rows, 320
on cards, 640 behind the big cover and the blurred backdrop.

On top of that:

- **Glass** — the fixed chrome (topbar, player, menus, modals, gate footer) is
  translucent with `backdrop-filter`, so the bloom and the scrolling content
  pass underneath instead of being covered. The radius is a budget, not a taste
  choice: `backdrop-filter` is re-sampled on every frame the content behind a
  fixed bar moves, so `--blur` is the number that decides whether scrolling is
  smooth. 12px reads the same as 22px over a near-black wash and costs half as
  much; the ambient layer behind it is 56px for the same reason.
- **Motion** — sections rise in, cards and rows stagger, cards lift on hover, the
  play button carries a slow halo only while sound is actually coming out, and
  the playing row shows a three-bar equaliser. These run again on every view
  render, so they are kept short (~260 ms, stagger capped at 6–10 steps): a long
  entrance animation is a delay the user reads as the click not working. The halo
  is a scaled, faded ring rather than an animated `box-shadow`, because a
  box-shadow keyframe repaints on every frame for as long as music plays — it was
  the only animation on the page that never stopped.
- **Texture** — a 3% noise layer, because flat black bands on an OLED panel.
- **Accessibility** — `prefers-reduced-motion` removes every decorative
  animation and hover transform; `:focus-visible` gets a real ring; text
  contrast is unchanged because the ink tokens did not move.

Structure still comes from hairlines and spacing rather than boxes and drop
shadows — shadows are invisible on black, so depth here is blur and translucency
instead of elevation.

---

## Tests

```bash
npm start          # in one terminal
npm test           # in another
```

`test-auth.mjs` — anonymous access closed, registration rules, case-insensitive
uniqueness, identical failure messages, per-account isolation (a second account
gets 404 on the first's playlist and their own volume), logout revoking only its
own session, cross-origin refusal.

> Running the suites several times in a row from one address trips the auth
> limiter and the next run gets 429s — the limiter working as designed, not a
> regression. Clear it between long sessions:
>
> ```bash
> npx wrangler d1 execute esmeringhoy --local --command "DELETE FROM auth_attempts"
> ```

`test-e2e.mjs` — mix interleaving and dedupe, radio fill, ranged streaming, queue
edits, the next cascade, repeat-one, playlists, playlist mode surviving across
requests, persistence.

`test-rules.mjs` — one of two suites that need no server. It stubs D1 with a Map
and pins `Date.now`, so it can walk a window forward in milliseconds. It covers
the counters (including the case that matters: a counter that is still being
hit must still reach the end of its window), the 4 GB audio budget — a heavy day
is 9.4% of it, a script is stopped at 741 tracks — and both access rules: a
stream request naming a search result rather than a track you have, and every
registration mode including an unset invite code.

`test-devices.mjs` — serverless, with a two-table fake D1. It checks that
`splitDoc()` puts playlists, taste and artists in the library and playback,
view and volume in the session; that two devices on one account see each
other's *playlists* but not each other's *current track*; and that a row
written before the split is migrated once — the first device keeps the playback
that was already there and the row is rewritten without it, so the next device
starts clean.

`test-playback.mjs` — pure functions, no DOM. It pins the rule that a finished
track is rewound only when the server started it again (repeat-one), never by a
poll — that was restarting the song whenever you came back to a backgrounded
tab — and the rule for where a reloaded tab resumes.

The signal is the play sequence, not the revision. `rev` moves for every
command, including a view change or a volume nudge; `playSeq` moves only when
`play()` runs. Gating the rewind on `rev` meant that a track sitting in its last
quarter-second was sent back to zero by whatever snapshot landed there, so it
never reached `ended` and never advanced — it played again instead of moving on.
`[1b]` in the suite exists to keep that from coming back.

`test-region.mjs` — serverless. Stubs `fetch` and the cache table, then warms
two countries and checks they never see each other's catalogue. It also reads
the outgoing YouTube requests and asserts the market (`gl`) in the body matches
the visitor, which is the part that was silently wrong before.

`test-lyrics.mjs` — also serverless. Pins `Date.now` and stubs the cache table.
It covers the source cycle (a click skips the source on screen, skips
accumulate, an unknown id is ignored, skipping the last one starts over, a new
track starts clean) and the thing that would quietly break it: the skip set is
part of the lyrics cache key, so a skipped source cannot be served from the
entry cached before it was skipped — while an un-skipped read still hits the old
key, so existing cached lyrics survive the change. It also stubs `fetch` to
time the chain: six dead providers that each take 800 ms must finish in under
2.5 s, and a fast provider must not jump the queue ahead of a preferred one.

`test-access.mjs` — anonymous streaming is refused; an empty player grants
nothing; a search result is *not* streamable until it is played; the current
track and the queue are; another account cannot stream the first one's track.
It reads `EXPECT_REGISTRATION` (`open`, `invite`, `closed`) so the same suite
can be pointed at a locked-down deployment:

```bash
EXPECT_REGISTRATION=closed node test-access.mjs
EXPECT_REGISTRATION=invite INVITE_CODE=… node test-access.mjs
```

---

## Limits worth knowing

- **Workers Free**: 10 ms CPU, 50 subrequests, 100k D1 rows written/day. A poll
  is two row reads; a command writes the device row, and the library row only
  when playlists, taste or artists actually changed. Comfortable for personal
  use.
- Lyrics, catalogue and artwork are cached in the `cache` table, not the Cache
  API — the Cache API is per-colo and is not shared between requests.
- **Playback position lives in the tab**, in `sessionStorage`, not on the
  server. A reloaded or discarded tab resumes where it was instead of starting
  the song over, and a finished track is never rewound by a poll — only when
  the server asks for it again, which is repeat-one.
- **A cold lyric is six requests at once**, 4 s each, and the chain gives up at
  15 s and caches the miss. Run one provider after another and the worst case
  is 104 s — longer than the invocation, so nothing is ever cached and the next
  poll starts the whole thing over. That was the "lyrics take forever" bug.
- `FEmusic_charts` currently returns artists only, so the home feed comes from
  `FEmusic_home`; those rows carry a play count where a duration would be, so
  durations appear once a track has been played.
- VISIONOS does not return `loudnessDb`, so normalisation is a no-op in practice.
  The formula and plumbing are in place.
- Two commands from the *same* device can overwrite each other
  (read-modify-write, last one wins). Two devices no longer can — they have
  separate rows — but a single client firing two commands at once still races.
  Optimistic locking would fix that; nothing here needs it yet.
- Serving other people's YouTube streams publicly is your call. The proxy is
  per-request and unauthenticated upstream; nothing is cached or redistributed.
