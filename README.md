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

Each account gets its own queue, history, playlists, selected artists, taste
profile and lyric offsets. The chart, home feed and lyric cache are shared.

### Signing in with an email code

The **Email code** tab sends a 6-digit code instead of asking for a password.
The first code for an address creates the account; after that it is a login, so
one address never ends up with two accounts. The username is derived from the
local part (`ada@example.com` → `ada`, or `ada2` if taken).

**An account only matches on an email it already has.** Password accounts start
with none, so sign in with a code would create a *second* account rather than
finding the first. Attach one first: the user menu → **Account** → enter the
address. `/api/account/email` is the endpoint. Do that before expecting a code to
reach an existing account.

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

### Signing in with Spotify

The third tab-free option on the sign-in screen. It authenticates a **Spotify
identity**, then issues this app's own session — the same cookie a password login
gets, with the same 30-day expiry and the same logout. Nothing about the player
changes once you are in.

| | |
|---|---|
| Flow | Authorization Code **with PKCE** (S256) |
| CSRF | random `state`, stored server-side **and** in an HttpOnly cookie scoped to the callback path |
| Lifetime | the challenge and verifier expire after 10 minutes and are single-use |
| Scopes | `user-read-private user-read-email playlist-read-private playlist-read-collaborative user-library-read` — identity, and read-only access to your library |
| Tokens | the access token is kept with its expiry, and a refresh token is stored encrypted so the library can be read later. Both live in `spotify_accounts`, never in a cookie |
| Secret | **optional.** PKCE alone is enough. If `SPOTIFY_CLIENT_SECRET` is set it is sent too, and the exchange retries without it when Spotify rejects that |

**What it does not do.** It does not grant Spotify Premium, does not write
anything to your library, and does not control playback on Spotify. The scopes are
read-only.

**Account linking.** The callback looks up `spotify_id` first. Failing that, if
Spotify returns a verified address that already belongs to a local account with no
Spotify link yet, the two are joined — the same trust the email-code flow places in
control of an address. Otherwise a new account is created with a username derived
from the Spotify display name, and the `REGISTRATION` rules still apply.

An account that was created before the library scopes existed has a `spotify_id`
but no stored token. The Playlists view notices and offers **Reconnect Spotify**,
which links the same Spotify account to the same local account instead of making a
second one.

#### Your playlists, on this site

The Playlists view grows a **From Spotify** section: your playlists and **Liked
Songs**, each opening to a track list that plays like any other. Nothing is copied
into the local playlists — they stay separate so Disconnect removes exactly what it
added.

The tracks are Spotify tracks and this player streams YouTube, so every track is
**matched** once: search `title + first artist`, then score the candidates on title,
artist and duration. A candidate whose title says *Live*, *Cover*, *Karaoke*,
*Instrumental*, *sped up*, *nightcore* or *remix* when the Spotify title does not is
penalised below the threshold rather than guessed at, and a track with no acceptable
match is marked and skipped. The match is cached in `sp_tracks` by Spotify track id,
so it is resolved once for **every** user who has that track.

Matching runs while you browse, not during the import: opening a playlist resolves it
eight tracks at a time and the rows fill in as they land, so a long playlist is
playable from the top immediately.

Import is driven by the browser in small steps — one playlist's tracks per request,
one batch of matches per request — because a Worker cannot hold a job. **Refresh**
resumes where it stopped, and a playlist whose `snapshot_id` changed on Spotify has
its stored track list dropped and re-read while the matches themselves are kept.

The refresh token is the one third-party secret this app holds on someone's behalf,
so it is encrypted at rest (AES-GCM, `SPOTIFY_TOKEN_KEY`) and never leaves the
server. Without that key it is stored as plain text, which works but is worth
knowing. Changing the key later invalidates every stored token; the view reports
"reconnect" instead of failing silently.

#### What you have to configure

1. **Create an app** at [developer.spotify.com/dashboard](https://developer.spotify.com/dashboard)
   → *Create app*. Any name and description; the website URL does not matter.
2. **Add the redirect URI** under *Redirect URIs*. It must match **exactly**,
   including the trailing path and no trailing slash:
   
   ```
   https://esmeringhoy.pages.dev/api/auth/spotify/callback
   http://127.0.0.1:8788/api/auth/spotify/callback      # for local dev
   ```
   
   Spotify refuses anything not on this list, and does not allow wildcards.
3. **Copy the Client ID** into `wrangler.toml` (it is public, it appears in the
   authorize URL):
   
   ```toml
   SPOTIFY_CLIENT_ID = "…"
   ```
4. **The Client Secret is optional** — PKCE stands on its own, so the Client ID is
   the only credential required. If you set one anyway it is a Worker secret and
   never goes in the repo:
   
   ```bash
   npx wrangler pages secret put SPOTIFY_CLIENT_SECRET
   ```
5. Redeploy. The button appears only when `SPOTIFY_CLIENT_ID` is set — `/api/gate`
   reports whether it is configured, and the sign-in screen hides the button and its
   "or" divider when it is not.

#### The five-account ceiling

A new Spotify app starts in **Development Mode**, and Spotify limits that hard:

| | |
|---|---|
| Authenticated users | **5**, including the app owner |
| Each one | must be added under **Settings → Users Management → Add new user** |
| App owner | needs a Spotify **Premium** account for the app to function |
| Anyone not on the list | signs in fine, then every Web API call returns **403** |

That last row is the confusing one, and it is what the app reports as "not on
the app's allowlist": Spotify hands out a token to an account it has not
approved, and only refuses at `/v1/me`. Nothing about the flow is wrong — the
account is simply not permitted.

**Lifting the limit is not available to individuals.** Since 15 May 2025 Spotify
only accepts Extended Quota applications from **organisations**, and the
requirements include a registered business, a launched service, **250,000 monthly
active users**, presence in key markets, and a review of up to six weeks.

So for a personal project this feature is **five Spotify accounts, permanently**.
Esmeringhoy's own accounts have no such limit — that is the login that scales.

For local development, `.dev.vars` (gitignored) takes the same names plus
`SPOTIFY_TOKEN_KEY`; see
`.dev.vars.example`. `SPOTIFY_REDIRECT_URI` is optional — without it the callback URL
is derived from the request origin, which is correct for both `127.0.0.1:8788` and
`esmeringhoy.pages.dev`.

**Check it landed** at `/api/health`: it reports `"spotify": true` once the Client
ID reached the Worker. **If Spotify shows its own page saying INVALID_CLIENT or
"Invalid redirect URI"**, the dashboard list does not hold that exact callback
address — Spotify stops the request before it ever comes back here.

**If the button does not appear**, `SPOTIFY_CLIENT_ID` is empty in the deployed
environment. **If Spotify says "redirect_uri: not registered"**, the URI in the
dashboard differs from the one being sent — compare them character by character.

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

**Polling, not SSE.** A streaming response would hold an invocation open per
client. A 1.5 s poll costs two indexed reads and ~12 ms, and stops when the tab
is hidden.

**The catalogue is not polled.** The artist list is ~40 KB; sending it every
1.5 s would be absurd. It is fetched once from `/api/catalog` and kept by the
client. Only the list the current view renders is included in a poll, which
keeps a Home poll near 4 KB instead of 34 KB.

**Switching views does not wait for the server.** The server owns the view, so
a tab click used to do nothing visible until the round trip came back — and a
poll that had started earlier could land afterwards and drag the UI back to the
view you just left, which read as a dead button. Now the client draws the switch
immediately: home, playlists, lyrics and now are already complete in the
snapshot, and queue/search/mix keep their last list in `viewCache` so a revisit
paints at once and reconciles when the answer arrives. While a switch is in
flight, snapshots carrying the old view are ignored.

The catalogue row is also memoised per isolate for 15 seconds. It changes about
once a week, but it was being read and parsed on every command — including a tab
switch, which needs none of it.

**The audio is proxied, not handed over.** The resolved googlevideo URL is signed
for the Worker's egress IP (`ip=` in the query string), so the browser could not
use it and should not see it. The Function relays byte ranges.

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
| **Lyrics chain** | 6 providers, first **synced** wins, plain as fallback, ±5 s duration match, LRC coverage check, 24 h miss TTL, per-track offset |
| **Region** | Cloudflare trace → country.is → ipwho.is → ip-api → locale, 24 h cache. Label only. |
| **Artist discovery** | 40 from `FEmusic_charts` + 50 global from kworb + iTunes artwork per tile |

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
repeat-all, then radio seeded from the track that ended. Radio replaces the
queue unless autoplay was armed and you queued something while it fetched, and
the last playlist entry seeds radio so the fall-through lands on music.

---

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `POST` | `/api/auth/register` | — | `{username, password}` → user + state |
| `POST` | `/api/auth/login` | — | `{username, password}` → user + state |
| `POST` | `/api/auth/email/start` | — | `{email}` → sends a 6-digit code |
| `POST` | `/api/auth/email/verify` | — | `{email, code}` → user + state, creates on first use |
| `POST` | `/api/account/email` | ✓ | `{email}` → attaches an address to the signed-in account |
| `POST` | `/api/auth/logout` | ✓ | revokes this session only |
| `GET` | `/api/auth/me` | ✓ | current user, or 401 |
| `GET` | `/api/auth/spotify/start` | — | 302 to Spotify (PKCE challenge + state) |
| `GET` | `/api/auth/spotify/callback` | — | exchanges the code, stores the tokens, issues a session, 302 home |
| `GET` | `/api/auth/spotify/start?link=1` | ✓ | the same flow, attached to the signed-in account |
| `GET` | `/api/spotify/library` | ✓ | linked?, and the imported playlists |
| `POST` | `/api/spotify/sync` | ✓ | `{}` reads the playlist list, `{id, offset}` reads one playlist's tracks |
| `GET` | `/api/spotify/playlist/:id` | ✓ | one playlist with `?offset=&limit=` |
| `POST` | `/api/spotify/resolve` | ✓ | `{id, limit}` matches the next few tracks to YouTube |
| `POST` | `/api/spotify/unlink` | ✓ | forgets the tokens and the imported playlists |
| `GET` | `/api/state` | ✓ | polled snapshot |
| `GET` | `/api/catalog` | ✓ | artists, home feed, region (fetched once) |
| `POST` | `/api/cmd` | ✓ | `{cmd, ...}` |
| `GET` | `/api/stream/:videoId` | ✓ | ranged audio relay, only for tracks in your own player |
| `GET` | `/api/playlist/:id` | ✓ | playlist with tracks |
| `GET` | `/api/thumb?name=` | ✓ | 302 to artist artwork |
| `GET` | `/api/health` | — | liveness |
| `GET` | `/api/gate` | — | whether this IP must solve the challenge |
| `GET` | `/api/captcha` | — | a fresh challenge (art + piece) |
| `POST` | `/api/captcha/verify` | — | `{id, x, moves, ms}` → pass cookie |

Commands: `search`, `play`, `next`, `prev`, `ended`, `togglePlay`, `transport`,
`volume`, `shuffle`, `repeat`, `queueAppend`, `queueNext`, `queuePlayAt`,
`queueRemove`, `queueMove`, `queueClear`, `queueBulk`, `playlistCreate`, `playlistDelete`,
`playlistRename`, `playlistAdd`, `playlistRemove`, `playlistMove`, `playlistPlay`,
`toggleArtist`, `clearArtists`, `buildMix`, `changeArtists`, `skipGate`,
`lyricsOffset`, `setView`.

---

## Developer API

Other apps can play tracks through this server. Everything the site can do is
reachable with an **API key**: `Authorization: Bearer esm_…`. A key belongs to
the account that made it, so its plays land on that account — queue, history,
taste, exactly as if the website had done it.

Keys are 43 random characters, stored **only as a SHA-256 hash** (the same
pattern as sessions), shown once at creation, capped at 10 active per account,
and limited to **60 requests per minute**. Login with `{ "token": true }`
returns the session token in the body instead of only a cookie — that is how
the portal, which lives on another origin, authenticates.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| `GET` | `/api/v1/search?q=` | key | song search |
| `POST` | `/api/v1/play` | key | `{track}` / `{videoId}` / `{q}` → starts it |
| `GET` | `/api/v1/state` | key | player snapshot |
| `POST` | `/api/v1/stream-url/:id` | key | 5-minute signed stream URL, for a track in your player |
| `GET` | `/api/v1/stream/:id?st=` | signed URL | ranged audio relay (206) |
| `POST` | `/api/keys` | session | `{name}` → the key, once |
| `GET` | `/api/keys` | session | list (prefix only) |
| `DELETE` | `/api/keys/:id` | session | revoke |

**Signed stream URLs exist because `<audio src>` cannot carry a header.**
Exchange the key for `/api/v1/stream/<id>?st=…` (valid 5 minutes, bound to that
one video) and hand that to a browser. Plain `Range` requests work for
server-side clients.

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
dependencies. Two pages, one job each:

- **`/` — keys.** Sign in (password or email code), generate keys (shown once,
  with a copy button), revoke them. Nothing else on the page.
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
  _lib/spotify.js   OAuth: PKCE, state cookie, token exchange, profile, token vault
  _lib/spotifylibrary.js  playlists → YouTube matches, stored in D1
  _lib/mail.js      Resend or Brevo, chosen by which key is present
  _lib/core.js      pure algorithms (sameSong, interleave, LRC/TTML)
  _lib/keys.js      developer API: API keys, bearer auth, signed stream URLs
  _lib/limits.js    fixed-window counters: key rate limit, stream quota, captcha
  _lib/access.js    pure rules: who may stream a track, who may register
public/
  index.html        shell, SVG sprite, gate, auth screen, modals
  css/styles.css
  js/app.js         DOM, <audio>, command channel, polling, auth flow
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
test-access.mjs     stream rights per account, and the registration modes
```

---

## Design

Strictly monochrome chassis. Every surface, border and glyph is black, white or
a neutral between them. Type is three roles: **Archivo Black** for display,
**Inter** for UI, **JetBrains Mono** for every number.

**Colour enters in exactly one place: the album art.** Not just as a thumbnail —
the current cover is also laid behind the whole page, blurred to 96px and held at
low opacity, so the room takes on the artwork's colour. That is the one thing
Spotify does that is worth copying, and it keeps the rule intact: the palette is
still the artwork's, never the app's. Two layers cross-fade on a track change.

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

`test-rules.mjs` — the only suite that needs no server. It stubs D1 with a Map
and pins `Date.now`, so it can walk a window forward in milliseconds. It covers
the counters (including the case that matters: a counter that is still being
hit must still reach the end of its window), the 4 GB audio budget — a heavy day
is 9.4% of it, a script is stopped at 741 tracks — and both access rules: a
stream request naming a search result rather than a track you have, and every
registration mode including an unset invite code.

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

- **Workers Free**: 10 ms CPU, 50 subrequests, 100k D1 rows written/day. A
  command is one row write; a poll is two row reads. Comfortable for personal use.
- Lyrics, catalogue and artwork are cached in the `cache` table, not the Cache
  API — the Cache API is per-colo and is not shared between requests.
- `FEmusic_charts` currently returns artists only, so the home feed comes from
  `FEmusic_home`; those rows carry a play count where a duration would be, so
  durations appear once a track has been played.
- VISIONOS does not return `loudnessDb`, so normalisation is a no-op in practice.
  The formula and plumbing are in place.
- Two concurrent commands can overwrite each other (read-modify-write, last one
  wins). Fine for one listener; would need optimistic locking for more.
- Serving other people's YouTube streams publicly is your call. The proxy is
  per-request and unauthenticated upstream; nothing is cached or redistributed.
