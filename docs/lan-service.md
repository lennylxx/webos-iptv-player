# LAN Setup Service

A bundled webOS JS service that lets a phone or computer on the same LAN
configure Playlist URLs, Xtream accounts, and ordered EPG sources, or upload an
`.m3u` playlist to the TV. Each manual EPG source can apply globally or to
selected playlists. The TV-side app consumes these changes through Luna.

The service targets webOS TV 4.x's Node.js 0.12.2 runtime. TypeScript emits
ES5/CommonJS, and `scripts/service-compat-gate.mjs` scans the final JavaScript
for newer syntax and APIs. `bundled-service/src/compat.ts` prefers native APIs
on newer TVs and supplies focused fallbacks for Node 0.12.

## Architecture

```
┌──────────────────┐  Luna  ┌─────────────────────────────┐  HTTP  ┌──────────────────┐
│ App (browser)    │◀──────▶│  Bundled service            │◀──────▶│  Phone / laptop  │
│  src/app.ts      │        │  com.lennylxx.iptv.service  │  LAN   │  phone page      │
│  LAN clients     │        │  lan/ + setup/ + upload/    │        │  (/)             │
└──────────────────┘        └─────────────────────────────┘        └──────────────────┘
            ▲                             │
            └─────── serviceEvents ───────┘    push notification on every change
```

- **Luna bus** — in-process IPC between the app and the service.
- **HTTP** — `0.0.0.0:<port>` for phones, `127.0.0.1:<same>` for the app's reconcile fetches. The port is the first free one of 16888, 13579, and 19999, else an ephemeral one (see [Setup authorization](#setup-authorization)).
- **Loopback proxy** — a separate `127.0.0.1:<ephemeral>` server for
  Local proxy header playback; see [Loopback proxy](#loopback-proxy).

## APIs

The service exposes the Luna methods and HTTP routes below.

Luna (called by the app's LAN/reminder/manifest clients and by Activity Manager):

| Method | Subscribe? | Purpose |
|---|---|---|
| `start` | no | Bind the HTTP server; returns the bound port. Idempotent. |
| `stop` | no | Close the HTTP server and release the keepAlive activity. |
| `heartbeat` | no | Liveness probe; returns `{running, port}`. |
| `serviceEvents` | **yes** | Push channel for `uploads-changed`, `setup-changed`, and `companion-request` events. |
| `getDevMode` | no | Report whether Developer Mode is available for interactive reminder alerts. |
| `fireReminderAlert` | no | Raise the Developer Mode reminder alert requested by Activity Manager. |
| `fetchManifest` | no | GET a stream's master playlist or MPD with the channel's HTTP headers; app-only. |
| `openProxy` | no | Open a loopback proxy session that sends a stream's HTTP headers; app-only. |
| `touchProxy` | no | Keep a loopback proxy session alive and report its last upstream status; app-only. |
| `closeProxy` | no | End a loopback proxy session; app-only. |
| `setAspectRatio` | no | Set the TV's picture aspect ratio for the app (settingsservice `arcPerApp`, or videooutput where that is refused); app-only. |

HTTP (called by phones, and by the app for reconcile):

| Route | Method | Purpose |
|---|---|---|
| `/info` | GET | Loopback-only metadata, including setup URLs and the pairing code. |
| `/` | GET | Public phone page (Remote, Search, and Setup tabs); asks for the TV pairing code. |
| `/?token=…` | GET | QR entry that opens the same page already authorized. |
| `/pair` | POST | Rate-limited exchange of the four-digit code for the setup token. |
| `/pair/reset` | POST | Loopback-only: replace the setup token and pairing code, so every phone pairs again. |
| `/setup-state` | PUT | Loopback-only sanitized source state, including enabled flags, published by the TV. |
| `/setup-state?token=…` | GET | Sanitized source, online-subtitle, and AI state for the phone page's Setup tab. |
| `/setup-actions?token=…` | POST | Validate and queue a source, online-subtitle, or AI change. |
| `/setup-actions` | GET | Loopback-only list consumed by the TV app. |
| `/setup-actions/:id` | DELETE | Loopback-only acknowledgement from the TV app. |
| `/setup-actions/:id?token=…` | GET | Phone-facing application status. |
| `/uploads[?token=…]` | GET | List all stored uploads with serve-back URLs; loopback callers need no token. |
| `/uploads?name=foo.m3u&token=…` | POST | Save a playlist; fires `serviceEvents`. |
| `/uploads/:id[.m3u][?token=…]` | GET | Serve a stored playlist; loopback callers need no token. |
| `/uploads/:id?token=…` | DELETE | Remove an upload; loopback callers do not need the token. |
| `/companion/command?token=…` | POST | A phone remote command; held until the TV app replies (see [Phone remote](#phone-remote)). |
| `/companion/state?token=…[&since=N]` | GET | The TV's remote state; with `since`, held until it changes. |
| `/companion/state` | PUT | Loopback-only remote state published by the TV app. |
| `/companion/requests` | GET | Loopback-only queued phone commands, handed to the TV app once. |
| `/companion/requests/:id` | GET | Loopback-only check that a phone still waits on a command, so the app drops one it gave up on. |
| `/companion/requests/:id` | POST | Loopback-only reply that answers the waiting phone. |

## Manifest fetch

`fetchManifest` reads a header channel's master playlist or MPD with the
channel's HTTP headers for the app's Media service path, which calls it
once per load (`src/services/manifest-service.ts`, `bundled-service/src/fetch/`);
when and how long the app waits is in
[HTTP header playback](http-header-playback.md#manifests-the-page-cannot-read).
The app sends the URL percent-encoded (`new URL(url).href`), because
Node.js 0.12's `url.parse` passes a non-ASCII path through as raw bytes.

Request:

```json
{"url": "http://host/a.m3u8", "headers": {"Referer": "http://host/", "User-Agent": "Agent 1"}, "maxBytes": 262144, "timeoutMs": 5000}
```

- **Caller:** only the app is answered, identified by the LS2 application
  id, then the sender service name, then webos-service's `message.sender`;
  a lookup that throws counts as empty.
  An application id or `message.sender` must be `com.lennylxx.iptv`,
  alone or with WAM's `" <pid>"` suffix; only a sender service name may
  also be `com.lennylxx.iptv-<digits>`, since another app's id can end
  in `-<digits>`. Any other caller gets `denied` without a request being
  made, and the service logs the denial with the caller's id, every digit
  replaced by `N`, and which lookup supplied it.
- **URL:** `http:` and `https:` only.
- **Headers:** the same set the app passes to `com.webos.media/load`: every
  header the playlist parser kept, minus hop-by-hop, framing, and routing
  headers (`Host`, `Connection`, `Content-Length`, `Transfer-Encoding`,
  `Proxy-*`, and the like) and `Accept-Encoding`. Names must be RFC 7230
  tokens and values free of CR, LF, and NUL; at most 32 headers. Cookie and
  Authorization never go over https, as on the Luna path, and never follow
  a redirect to another origin.
- **User-Agent:** Node.js sends none of its own, and many origins refuse a
  request without one, so the app adds the TV's `navigator.userAgent`
  when the channel declares no User-Agent (matched case-insensitively).
- **URL credentials:** a `user:password@` in the URL is sent as Basic
  auth under the Cookie rule: over http only, on the first request and
  same-origin redirects. An Authorization header the channel declares
  takes precedence. The `url` in the answer never carries them.
- **Redirects:** 301, 302, 303, 307, and 308, at most 5, http and https
  only.
- **Limits:** `timeoutMs` (default 5000, at most 10000) covers the whole
  redirect chain; `maxBytes` (at most 1 MiB) caps the decoded body.
- **Encoding:** gzip and deflate bodies are decoded; a leading UTF-8 BOM
  is dropped.

Success returns `{returnValue: true, status, url, text}`, where `url` is the
final URL after redirects; the app resolves relative URIs against it.
Failure returns `{returnValue: false, errorCode, errorText}`, plus `status`
when a response arrived. `errorCode` is one of `bad_url`, `denied`,
`timeout`, `too_large`, `too_many_redirects`, `network`, `decode`, or
`http_NNN`. The service logs only the outcome and the status or error code,
never the URL, headers, or body.

## Loopback proxy

The proxy plays a header channel in Local proxy mode by sending its
headers on every manifest and segment the page's own players request
(`bundled-service/src/proxy/`, `src/services/proxy-service.ts`). When the
app uses it, how sessions are kept and reopened, and its security model
are in [HTTP header playback](http-header-playback.md#local-proxy); this
section is the service contract.

Request (`openProxy`):

```json
{"url": "http://host/a.m3u8", "headers": {"Referer": "http://host/", "User-Agent": "Agent 1"}}
```

Success returns `{returnValue: true, url, token}`; failure returns
`{returnValue: false, errorCode, errorText}` with `errorCode` `bad_url`,
`denied`, `blocked` (a loopback upstream), or `unavailable` (the server
could not bind). `touchProxy {token}` marks the session used and returns
`{returnValue: true, alive, lastStatus, manifestStatus, cookies}`, the
last upstream status of any request and of a manifest (0 before the
first) and the cookies the session's jar refused, counted by `https`,
`domain`, `malformed`, and `cap`
([cookie rules](http-header-playback.md#cookies)). `closeProxy
{token}` returns `{returnValue: true, closed, cookies}`. Callers are
checked as for `fetchManifest`.

- **Server:** `127.0.0.1` only, on an ephemeral port, started on the
  first `openProxy` and closed 30 s after its last session ends. The
  service holds a `proxyKeepAlive` activity from the first session until
  that close. The socket timeout is off.
- **Sessions:** a 128-bit random hex token names one stream's URL and
  headers. A session ends on `closeProxy`, after 2 minutes without a
  request or touch, or when a ninth opens: at most 8 are kept, and the
  oldest idle one goes first, then the oldest streaming one.
- **URL:** `http://127.0.0.1:<port>/p/<token>/<http|https>/<host[:port]><path>?<query>`.
  The upstream path stays intact, so a relative URI resolves under the
  proxy even where the rewriter left it alone. Userinfo and fragments
  are dropped.
- **Upstreams:** a loopback upstream (`127.0.0.0/8`, `::1`, `0.0.0.0`,
  and their mapped forms) fails `openProxy` with `blocked`; a request
  or redirect that reaches one, by name or resolved address, gets 403.
  LAN addresses stay allowed.
- **Requests:** GET, HEAD, and OPTIONS only (OPTIONS answers the CORS
  preflight and allows `Range`); every response carries
  `Access-Control-Allow-Origin: *` and exposes `Content-Length`,
  `Content-Range`, and `Accept-Ranges`. A `Host` other than
  `127.0.0.1:<port>` or `localhost:<port>` gets 403; an unknown or
  expired token gets 404.
- **Headers:** the channel's headers go upstream, sanitized as for
  `fetchManifest`; when the channel sets no User-Agent, the app supplies
  the TV's, as for `fetchManifest`. Cookie, Authorization, and URL credentials go only to
  the session's own origin and never over https; another origin gets
  the rest. Of the client's headers only `Range`, `If-Range`, and
  `Accept` (when the channel sets none) pass; its cookies never do.
  Hop-by-hop headers are dropped both ways, and upstream `Set-Cookie`
  never reaches the client. Cookies the session's jar stored are added
  to matching requests ([cookie rules](http-header-playback.md#cookies)).
- **Redirects:** followed in the service, at most 5, under the
  `fetchManifest` rules.
- **Manifests:** a 200 GET whose type or body is an HLS playlist
  (`#EXTM3U`) or an MPD (`<MPD`) is read whole (at most 4 MiB; gzip and
  deflate decoded) and rewritten against its final URL; a body whose
  first 1 KiB is only whitespace streams through. HLS: URI lines
  and every `URI="…"` attribute (`EXT-X-MEDIA`, `EXT-X-MAP`, `EXT-X-KEY`,
  `EXT-X-I-FRAME-STREAM-INF`, `EXT-X-SESSION-KEY`, …); `data:`, `skd:`, and
  other non-http URIs stay. DASH: `BaseURL`, `Location`, and
  `PatchLocation`; absolute or root-relative `SegmentTemplate@media` and
  `@initialization`, `SegmentURL@media`, and `Initialization@sourceURL`,
  with `$…$` identifiers kept. A `../` above the upstream root stops at
  the root (RFC 3986), never climbing into the proxy's own path. After a redirect an MPD without a top-level
  `BaseURL` gains one, so relative segments resolve against the final URL.
  License URLs (`dashif:laurl`, `ms:laurl`, `clearkey:Laurl`) are left
  alone; license requests keep their usual path.
- **Segments:** streamed with backpressure, passing status,
  `Content-Type`, `Content-Length`, `Content-Range`, and `Accept-Ranges`.
  At most 6 upstream requests run per origin, the rest queue. No
  response headers within 10 s gives 504, a body that stalls upstream
  for 30 s ends (time spent waiting on a paused client does not count),
  and a network error gives 502. A client that disconnects aborts
  the upstream request.
- **Logging:** never URLs, headers, or bodies. One line per session when
  it ends, with why it ended and its request, byte, status-class, abort,
  and rewrite counts; a bind failure is a warning.

### Optional VOD inspection

For HTTP(S) movies and episodes, the optional `vod` field of `openProxy`
carries the account's `connectionLimit` (0 for unknown), an `adaptive`
hint for HLS/DASH, and `inspection`: `mkv`, `webm`, `mp4` (including M4V
and MOV), or null. The proxy relays other formats and extensionless URLs
without allocating a parser. A known adaptive entry is fetched without
Range or If-Range. A 206 that covers a complete manifest is rewritten
as a 200 with a new length. Partial responses and media segments keep
their original byte ranges.

Only a confirmed one-connection account serializes reads of the entry
file within a session. A new Range cancels a different in-flight GET
before starting; HEAD and duplicate reads queue. HLS/DASH and segment
requests retain the usual concurrency. This does not limit other sessions.

For inspected titles the player subscribes to `inspectProxy` with
`{token, subscribe: true}`. After acknowledgment, each message carries
`{returnValue: true, token, update}`. The update contains container info,
track descriptions or timed text, never video. Only the entry URL feeds
inspection. A 200 starts at zero; a 206 must have a valid Content-Range.
HEAD, errors and encoded responses do not feed it. No inspection request
goes upstream. A missing header or tail can leave stream info incomplete.

MKV ASS/SSA tracks include `assHeader` with the script and styles from
`CodecPrivate` (32 KiB per track, 64 KiB of serialized headers across
the proxy session). Their timed text is the original Matroska dialogue
packet. The app reconstructs the event times and draws the overlay.

For embedded WebVTT, `webVtt` identifies the block layout. The proxy
passes the decoded text to the app unchanged. A `matroska` block holds
the cue text. A `webm` block also carries an identifier and cue settings
on the first two lines.

For MP4, M4V and MOV, `mp4Codec` identifies `tx3g` or `wvtt`. The same
`audioTracks` and `isForced` fields as MKV carry audio languages, default
candidates and whole-track subtitle flags. For same-group references with
different language codes, `forcedBy` carries source languages for the app
to compare using its ISO language tables. The inspector
starts with 8 KiB per `trak`, skipping large audio/video tables once the
metadata is known. It expands an incomplete prefix to at most 256 KiB.
For an audio track it can skip `minf` and read up to 8 KiB after it for `elng`.
It maps `stts`, `stsc`, `stsz` and `stco`/`co64` to absolute
sample offsets and presentation times, including a single rate-one edit
with an optional empty lead-in. It accepts up to 16 text tracks and 16,384
samples in total. A reader retains up to 64 KiB of initial data until the
index arrives. After discovery at most four incomplete samples of up to
16 KiB each are assembled across overlapping or out-of-order responses.
`tx3gStyle` carries the default face flags, size and RGBA color, and
`styles` carries up to 64 overrides per sample. Each `wvtt` sample emits
up to 32 independent cues with distinct payload offsets and up to 512
bytes of `sttg` settings each. Each turn decodes up to 64 samples. Bursts queue up to 512 additional
samples or 128 KiB of copied subtitle bytes, whichever comes first.

Each session retains at most 512 cues and 128 Ki UTF-16 code units across
tracks. One subscriber receives the current snapshot and retained cues,
then updates. Closing the session releases the parser, subscription and
outstanding reads. Sessions without inspection keep their existing behavior.

After an unindexed seek, the reader holds at most 64 candidate blocks
(64 KiB per reader) until a following Cluster confirms the boundary and
timestamp order. Up to eight zlib decoders run at once. The session queues
at most 56 more compressed blocks totaling at most 128 KiB; overflow drops
subtitles rather than delaying playback.

### Running it on a desktop

Off the TV (no `webos-service`) the service starts the proxy at once on
`IPTV_PROXY_PORT` (default 47390) and adds loopback control routes:
`POST /open` with the `openProxy` JSON body, answering
`{returnValue, url, token}` (400 on failure), and `POST /touch` and
`POST /close` with `{token}`. `POST /inspect` with `{token}` streams the same
inspection events as newline-delimited JSON. They take the same `Host` check, accept an
`Origin` only from `localhost` or `127.0.0.1`, and are never served on
webOS. `IPTV_PROXY_ALLOW_LOOPBACK=1` lets the proxy reach an upstream on
this machine (other than itself), as the E2E server is. How to run the
desktop preview against it is in
[HTTP header playback](http-header-playback.md#desktop-preview).

## Aspect ratio

The webOS video plane ignores CSS (`object-fit`, transforms), so the
player menu's Aspect Ratio sets the TV's own per-app setting instead:
`com.webos.settingsservice/setSystemSettings` with category
`aspectRatio`, the app's id as `app_id`, and key `arcPerApp`. The web
app's identity gets `Access denied` from settingsservice, and so does
reading it, so the app calls the service's `setAspectRatio`, which sends
the request on an anonymous palmbus handle.

| Menu | `arcPerApp` | Picture |
|---|---|---|
| Auto | `original` | The stream's own shape |
| 16:9 | `16x9` | Stretched to 16:9 |
| 4:3 | `4x3` | Stretched into a centered 4:3 box |
| Zoom | `allDirZoom` | The TV's 4-way zoom: uniform, edges cropped |

The TV also lists `vertZoom` (vertical stretch only) and hides
`full_wide`, `32x9`, `32x12`, and `twinZoom`; the service accepts only
the four values above. The zoom amount (`allDirZoomHRatio` /
`allDirZoomVRatio`, 0–15, default 12) is left to the TV's menu.

### When the app writes

The TV keeps a single `arcPerApp` value for the app. It persists after
the app exits, and the user can change it from the TV's menu. The
per-channel records say what each channel wants, not who set the value
now on the TV, so `iptv_aspect_dirty` records whether the app set it.
The app writes only:

- a remembered ratio, when it differs from the last value the app wrote;
- `original` on a channel without one, and only while
  `iptv_aspect_dirty` says the current value is the app's;
- any pick from the player menu, which always writes and shows a toast
  on failure.

Tuning in replaces a ratio the user set in the TV's menu only on a
channel with a remembered ratio, or while `iptv_aspect_dirty` is set,
when it writes `original` once; the app cannot read `arcPerApp` to tell.
Reset App keeps `iptv_aspect_dirty`, since the TV keeps the ratio.
On the settingsservice route, after a `denied`, `bad_value`, `no_bus`,
or `settings_failed` failure, tuning in stops writing for the session
(the flag stays) until a menu pick succeeds; a tune-in made meanwhile is
applied once that pick succeeds. Any other failure (`timeout`,
`superseded`, `bus_error`, an unreachable service, or another Luna
error) is retried on the next tune-in. The app gives up on a request the
service has not answered in 7 s and treats it as `timeout`. Failures are
logged as `event=player.aspect_failed reason=…` once per reason per
session.

### videooutput fallback

webOS 26+ refuses `arcPerApp` to every identity, the anonymous handle
included, while still answering other settingsservice keys. When
settingsservice answers a write with a refusal (`Access denied`, not
permitted or allowed, an unknown method, or not supported), the service
logs `event=player.aspect.fallback backend=videooutput
reason=settings_denied|settings_unsupported` once and, for the rest of its
life, sends every write to `com.webos.service.videooutput` on the same
anonymous handle instead; the TV is never probed by version. A timeout, a
broken bus, or a malformed reply is not a refusal: it fails that write
and the next one tries settingsservice again.

videooutput shapes one media at a time, so the app sends its current media
and picture box with each write: `mediaId` is the media's own id (a Luna
pipeline's id on the Luna path), and `display` is `"full"` or the preview
box in the app's 1920x1080 space. The service reads `getStatus` before
each write and acts only on the connected video whose `appId` is the app's
and whose `context` is exactly that `mediaId`; it never touches another
app's video or a global sink. The source size comes from that status row,
not from the page. It then sends `display/setDisplayWindow` with `context`:

| Menu | Request |
|---|---|
| Auto | `fullScreen: true`, or the preview box as `displayOutput`; no input rectangles, which drops an earlier crop |
| 16:9, 4:3 | `displayOutput` the largest centered 16:9 or 4:3 box inside the picture's box, `fullScreen: false`, both inputs the full source |
| Zoom | The Auto picture enlarged by a third: `sourceInput` the centered part of the source that still fits the box (even pixels), `originalInput` the full source; full screen when that fills the screen, else a centered `displayOutput` |

`originalInput` and `sourceInput` are always sent together, since
videooutput rejects either one alone. The fallback's zoom amount is fixed;
the TV menu's zoom strength applies only to the settingsservice route.

The app (`src/services/aspect-ratio.ts`) keeps both routes. On the
settingsservice route nothing changes: the value persists across media and
`iptv_aspect_dirty` behaves as above. Once a reply carries
`backend: "videooutput"`, the app instead writes the channel's ratio
again for each new media once it reaches its metadata (or starts playing),
on every source size change, and on every preview or full-screen layout
change, skipping a write identical to the last one sent. Each of these
writes only after the page has painted the change (two animation frames;
a burst of changes restarts the wait and writes the latest picture once):
the TV moves the picture to the video's new box or source size after the
paint, with the native and the Luna path alike, and drops any crop as it
does, so an earlier write would be undone. Until then a menu pick or any
other write uses the picture as last painted. An Auto media the
app never cropped is left alone. While the app owns a media's window, the
Luna path's own `setDisplayWindow` placement is skipped, so routine
layouts cannot undo the crop, and once the app gives the window back the
next placement is always sent; the legacy route keeps that placement
unchanged. A videooutput write never sets `iptv_aspect_dirty`, since the
TV setting was not written.

A write that reaches the service before the media is connected answers
`video_pending` with `backend: "videooutput"`. That is expected, not a
failure: a menu pick shows no toast, nothing is logged, and the app writes
again when the media is ready. Any other failure on this route
(`video_failed` when videooutput refuses the window or the status read,
`bus_error`, `timeout`) is logged once per reason and toasted on a menu
pick. A pending or failed write keeps its place as the last one sent, so a
routine relayout (the live preview's runs every second) does not resend
it; instead the app retries it at most three times, a second apart. The
media's `loadedmetadata` or `playing` event sends a write that missed once
more with fresh retries, and so does a menu pick; a write that landed is
not resent. A different media, size, box, or mode writes at once,
including one that changed, or a new load that started, while the first
reply was still to say which route the service takes. A new
load drops the retries left, and a videooutput reply for the last load's
media no longer counts toward the new one.

### Service queue

The service writes one value at a time: a request that arrives while one
is in flight waits, a newer one replaces it (the replaced one answers
`superseded`), and a write not answered in 5 s, across all of its
settingsservice and videooutput steps, is canceled before the next goes
out; a late answer to a canceled step is ignored. A palmbus handle that
throws, answers with anything but a JSON object (both `bus_error`), or
lets a write time out is dropped, and the next write builds a new one. Request: `{ "value": "allDirZoom" }`, optionally
with `"mediaId": "m1"` and `"display": "full"` or
`{ "x": 960, "y": 100, "width": 800, "height": 450 }` (rounded and
clipped to the 1920x1080 canvas); reply: `{ "returnValue": true,
"value": … }` (plus `"backend": "videooutput"` on that route) or
`returnValue: false` with `errorCode` `denied`, `bad_value`,
`bad_display`, `no_bus`, `timeout`, `superseded`, `bus_error`,
`settings_failed`, `video_pending`, or `video_failed`. A reply from the
videooutput route, success or failure, carries `backend: "videooutput"`.

## Phone remote

The phone page (`bundled-service/src/phone-page/`, which
`scripts/build-phone-page.mjs` builds into one HTML file for the service)
turns a phone into a remote for the TV.

### Tabs

- **Remote**, **Search**, and **Setup**.
- The page opens on the tab used last (a cookie), and on Setup the first
  time.
- A sideways swipe moves to the next or previous tab, except when it
  starts:
  - within 24px of the screen's side, where Safari's back and forward
    swipes begin;
  - on a key that presses on touch-down;
  - on a form field;
  - in a sideways scroller.

### Search and AI requests

- **Without AI**, the empty Search tab says what AI requests need, above
  its channels:
  - with no AI server in the setup state, a link that opens the Setup
    tab's AI group;
  - with one, a note to turn on "Use AI features" on the TV.
- **With AI**, it offers a few example requests (one tap asks) above the
  channels, and the conversation adds on below them.
- **Conversation.** Each request and what came of it stays for the page's
  life, the last 20 of them. A request sent while one is answered waits
  its turn, since the TV cancels an earlier request for a newer one.

What a request can do:

| Request | What the TV does |
| --- | --- |
| Play a channel, program, movie, or series | Tunes or opens it (see "Channel matching" below). |
| Switch by number ("channel 5") | Tunes the channel at that place in the list. |
| What's on now, how long is left, what's next | Answers from its own guide; the AI only recognizes the question, and nothing about what plays goes to it. |
| Remind me of a program | Sets a reminder for the next airing found, with Undo. |
| Search | Lists channels, programs, movies, and series. Programs of the channels it names by their whole name come from those channels ("what's on Alpha tonight"), ranked as any search, and a reminder is set only for a program it names there; for a past time, aired programs are listed too, with catch-up where they have it. |
| Next or previous channel | Steps as the remote's channel keys do. |
| Go back | Tunes the channel on before the latest switch. |
| Volume up or down, mute, unmute | Changes the TV's sound. |
| Audio track, subtitles | Switches them on what plays, with Undo. |
| Pause, resume | Controls what plays. |
| Open the guide or Settings | Opens that section. |
| Skip ahead or back ("back 30 seconds") | Moves what plays by the length asked, or 30 seconds, within it, with Undo (back to live for a timeshift that was live); waits a moment for one just started to load; says so where it can't be skipped through, or is already at its start or end. |
| Start over | Plays it from the start, or the program on air from its start: from the archive when it can [start over](catchup-formats.md#start-over), else as far back as a timeshift holds, with Undo. A skip that reaches now in a start over plays live, and its Undo replays the start over from where it was. |
| Back to live | A timeshift goes to its live edge, a catch-up to its channel live, a movie or an episode to the live channel watched last. |
| Next or previous episode | Steps through the series playing; during the next episode's countdown, starts it at once. |
| Add a channel to favorites, or remove it | The one it names or numbers, else the channel playing (live or catch-up), with Undo. Channels found only loosely are listed to tune, with a note to name one exactly. |
| Add a movie or series to the watchlist, or remove it | The one it names, as listed or without a provider's tags, year, and quality, where only one matches (removing, the one on the watchlist); with no name, the movie playing or the series of the episode playing; with Undo. Otherwise titles are listed to open, with a note to name one exactly. A favorite of a movie or series means the watchlist. Needs an Xtream account. |
| Replay an aired program ("yesterday's news") | Plays the latest aired program it names that catch-up has, from where it was left, trying the next where the archive refuses one; the others are listed, aired ones with their own catch-up button. A weekday or an hour means the latest one so far (the day or week before's, while the one named holds nothing aired yet), and playing something that has aired is a replay. A channel alone plays only a program titled with its name, and a time alone only lists. A few channels' archives are tried before the rest are listed. Says so where catch-up has none of them. |
| Record | Says the TV can't record, and lists programs to set a reminder for (see below). |
| Anything else, such as turning the TV off | Says plainly that it can't be done from the phone yet. |

Channel matching:

- A channel tunes when the request names it, give or take spacing, a
  country tag, or a picture quality, or when it is the one channel found.
- Channels found only loosely are listed to pick from.

A recording request lists, each a reminder away:

- the programs it names;
- else the ones next, or at the time it names, on the channel it names or
  numbers;
- else those on the channel playing.

### Relay

```
phone ──POST /companion/command──▶ service ──serviceEvents: companion-request──▶ app
phone ◀──────── reply ──────────── service ◀──POST /companion/requests/:id───── app
```

- The phone posts one command per press:

  | Command | What it does |
  | --- | --- |
  | `key` | A remote key: the same `Action` the TV remote sends, through `KeyHandler.press`. |
  | `play-pause` | Pauses or resumes what plays. |
  | `section` | Opens Live, Guide, Movies, or Series. |
  | `audio-track`, `subtitle-track` | Switches a track. |
  | `play-channel` | Tunes a channel by key; a row offered for a list place carries its `index`, which wins while that stream is still there. |
  | `program` | A future program toggles its reminder; one on air tunes in. |
  | `unremind` | Removes a reminder; never tunes in. |
  | `replay` | Plays an aired program as catch-up, once the archive confirms it, from where it was left. |
  | `favorite` | Adds a channel to favorites or removes it. |
  | `watchlist` | Adds a movie or series to the watchlist or removes it; only a title that phone was shown, in the same account, and still unguarded. |
  | `seek` | Seeks to a position: a seek's Undo, refused once something else plays, or a live stream was loaded again. |
  | `open-title` | A movie plays, a series opens; only a title that phone was shown, in the same account, and still unguarded. |
  | `search` | A plain search. |
  | `ask` | An AI request. |
  | `volume` | Volume and mute. |

- While a prompt, a dropdown, or list editing owns the TV's keys, commands
  that would change the view, a favorite, or the watchlist are refused,
  and the phone says so; remote keys still go through.
- The service checks only the shape (`companion/bridge.ts`); the app
  decides everything.
- A command waits 20 seconds for the TV's reply (60 for `ask`), and at
  most 16 wait at once.

### State

- After any change the phone could show (a key, a view, playback, tracks),
  the app publishes a snapshot to `PUT /companion/state`, and the phone
  long-polls it.
- The snapshot holds what plays and its program, the audio and subtitle
  tracks, recent and favorite channels, and whether Movies, Series, and AI
  requests are available.
- While a phone is in use, the app also refreshes it every minute so the
  program titles stay current, and sends only a snapshot that changed.
- An open page says hello every few minutes to stay in use.

### Volume

- The service changes the volume and mute itself through `com.webos.audio`
  on its anonymous palmbus handle, without waking the app.
- If the TV refuses that handle, the press goes to the app, which calls the
  same methods as itself.

### Privacy

- Nothing a phone sees includes a stream URL, a login, or a channel,
  program, or title that parental controls guard.
- A guarded channel that plays shows no name.
- Text from the TV reaches the page only through `textContent`.

### Lifecycle

- The remote works while the app is in the foreground; a stop also ends
  every open phone connection.
- When the app returns from the background, the service binds its previous
  port again with the same setup token, so an open phone page reconnects
  by itself and says hello again.
- A new service process keeps the saved setup token and binds the port it
  had when that is free, so a bookmarked page opens paired.
- The player menu's **Phone Remote** row shows the same QR code, address,
  and pairing code as Settings; it closes a minute after the last key.

## Event-driven updates

When a phone uploads, deletes, or submits a source change, the TV updates
within milliseconds. There is **no background polling**.

A successful POST or DELETE on the HTTP side calls an `onChange` hook,
which iterates the active `serviceEvents` subscriber list and calls
`msg.respond({event})` on each one. Upload events refresh `/uploads`.
Setup events make `SetupClient` consume the pending actions, update the
existing `StorageService` models, publish a sanitized `/setup-state` snapshot,
and acknowledge each action. Source and EPG changes then reload data;
online-subtitle and AI changes only update the subtitle and AI fields of the
Settings form, keeping any field edited on the TV. EPG edits use one
`manual-epg-sources` action containing the complete ordered list, so priority
and playlist scope change atomically. The phone waits for that
acknowledgement before showing “Saved on TV”. Source-removal actions use the
same queue, so deleting a Playlist or Xtream account remains idempotent.
Source-enable actions also use this queue for URL, Xtream, and uploaded
playlists; missing `enabled` fields remain backward-compatible and mean enabled.

The TV also publishes state after service startup and local Settings changes.
The phone page's Setup tab refreshes the snapshot periodically. Xtream snapshots contain
the account id, display name, server URL, and username, but never the password.
Online-subtitle snapshots contain only the preferred language and configured
flags for each provider, plus the OpenSubtitles username. AI snapshots contain
the server URL and model plus configured flags for the API key and extra HTTP
headers. API keys, passwords, header values, and login tokens never leave the
TV. The phone shows configured secrets as a
fixed `********` mask that does not reveal their length. An unchanged mask
preserves the value, one delete clears the field, and replacement text updates
only that field. A saved AI key and extra headers stay with their server: when
an AI action moves the server URL to another origin (scheme, host, or port),
or clears it, without re-entering them, the TV drops them (`event=llm.setup.key_dropped`),
and the phone clears their masks as soon as the address changes.

Rejected uploads (HTTP 400) and missing-id deletes (HTTP 404) do **not**
fire the event.

An upload replaces the stored playlist of the same name only once its copy is
on disk, so a full disk (HTTP 400) or a power cut leaves a whole playlist. A
replacement that fails or stops partway is undone, or finished if only the
old copy was left to remove, at the latest when the server next starts.

Uploaded files remain server-authoritative. Setup actions remain in a shared
in-memory queue until the TV acknowledges them. If the app misses a push,
bundled-service initialization consumes the queue after reconnecting.

## Setup authorization

The setup token is 128 random bits, saved as `.setup-token` in the data
directory, so it survives service restarts. The four-digit pairing code is
new for each service process, since a fixed one could be guessed across
many lockouts. `/info` is available
only over loopback, so only the TV app can obtain the tokenized setup URL for
the QR code. It also returns a random four-digit code for computers that open
the short root URL manually. The public page exchanges that code for the full
token. Each attempt counts before its code is read, so guesses sent together
all count: five from one client lock it out for one minute, and the 21st
from any clients closes `/pair` for a minute that doubles each time, up to
an hour (`event=pairing.locked`); Reset pairing reopens it. A right code
does not count, ten quiet minutes clear the count, a lock-free hour brings
the cooldown back to a minute, a client quiet for a minute starts over, and
a clock set back never lengthens a lock. The code itself stays
what the TV shows, and the QR code never needs it. `/pair` refuses a
request whose `Origin` is another site, and only loopback answers carry
`Access-Control-Allow-Origin: *` (the app's own reads), so no other page a
phone or computer on the LAN opens can read the phone routes. Every request
must name the TV by its address, `localhost`, a single-label name, or a
local suffix (`.local`, `.lan`, `.home`, `.home.arpa`, `.internal`,
`.localdomain`), so a
public domain re-pointed at the TV (DNS rebinding) is refused. A page in the
TV's own browser could read the loopback routes, but the server listens only
while the app is in the foreground, when no such page runs.

The phone page keeps the token in `localStorage` and drops it from the
address bar, so a bookmark or a screenshot of the page never carries it. A
`403` for the token in use switches to another saved one (a newer tab's, or
the one saved before an old QR link) and otherwise asks for the pairing code;
a `403` for a token the page has already replaced just resends or polls again.

The token is required to submit source changes, query their status, upload M3U
files, read the sanitized setup state, or remotely read or delete uploads,
since a playlist can carry account credentials. Publishing
state and reading or acknowledging queued actions is loopback-only, which
prevents another LAN client from injecting state or reading Xtream
credentials. Upload identifiers are validated before file access so requests
cannot escape the upload directory. **Reset pairing** in Settings asks
first, then calls `/pair/reset`, which replaces the token and pairing code, invalidates
every paired phone, and answers its held requests with `403`. When the new
token cannot be saved it removes the old one, so the next run starts with a
new token; if that fails too it answers `500` and the TV says the service is
unavailable. The process exits once it idles after the app leaves
the foreground.

The phone page binds the port it had last (saved as `.lan-port` in the data
directory, so it survives service restarts) first, then
the first free port of 16888, 13579, and 19999, so its address stays put;
a phone keeps its token per origin, port included, so a new port means
pairing again; all sit below Linux's ephemeral range (32768 and
up), so the TV's own outgoing connections never hold them. When all are
refused, for any reason, it falls back to an ephemeral port
(`event=lan.port_taken` names each refused port and its error code).

## Foreground / background lifecycle

The service is tied to the app's visibility. When the app is backgrounded
(`visibilitychange → hidden`) the app calls Luna `stop`, which closes the
HTTP listener and releases the `keepAlive` activity — neither the LAN
port nor the service process lingers while other webOS apps are in use.

An app closed from outside, as `ares-launch --close` does, is never hidden
first, so it sends no `stop`. The service notices that its `serviceEvents`
subscription ended and closes the server ten seconds later
(`event=lan.idle_stop`), unless a `start` or a new subscription arrives
first, as after a page reload.

When the app is foregrounded (`visibilitychange → visible`) it calls
Luna `start` again, which re-binds the HTTP server on its previous port,
then the first free preferred port, then a new ephemeral one, and resubscribes to
`serviceEvents`. `Settings.refreshSetupInfo()` and
`Settings.refreshUploads()` run so the QR code and upload list reflect the
new port and current state.

The service process itself stays alive across stop/start cycles — only
the HTTP server is torn down. Luna respawns the process on cold start
(first call to `start` after a TV reboot or app uninstall). The HTTP
server binds only on `start`: a process spawned by any other method,
such as a dev-mode reminder alert at air time with the app closed,
opens no LAN port.

## Why this shape?

- **Why a separate process?** webOS sandboxes the app and won't let it
  open a server socket on a non-loopback interface. The bundled service
  runs alongside but independently.
- **Why an OS-assigned port?** A fixed port (e.g. 8890) collides
  unpredictably with whatever else is running on the TV. The OS-assigned
  port is reported back through Luna's `start` response, so the app and
  the phone always agree.
- **Why Luna push and not polling?** Polling wakes the device ~20×/min
  per active Settings view to detect a change that happens maybe twice
  per session, and adds 1–3s lag. Push is built into the platform — one
  `subscribe: true` request from the app, `msg.respond()` from the
  service.
- **Why stop/start on background?** Holding an open LAN port and a
  keepAlive activity while the app is invisible is wasteful and a small
  attack surface. Closing it on hidden costs only a fresh `listen(0)`
  when the app returns.
- **Why M3U only — why not EPG upload too?** The upload plumbing is
  content-agnostic and could carry an XMLTV file just as easily, but it
  would be the wrong model for EPG:
  - **EPG is time-sensitive; an upload is a frozen snapshot.** The app
    refreshes EPG periodically and keeps only a ±7-day program window
    (`src/services/epg-service.ts`, `src/parsers/xmltv-parser.ts`). An
    uploaded XMLTV file is stale within a day or two and effectively
    empty within a week — so the user would have to re-upload every
    couple of days, forever. A playlist, by contrast, is static: upload
    once and it stays valid. Upload fits M3U precisely because M3U
    doesn't expire.
  - **EPG almost always travels as a URL.** It's embedded in the M3U
    header (`x-tvg-url` / `url-tvg`, auto-detected) or fetched from a
    public aggregator. The "I have a file but no hosted URL" gap that
    justifies M3U upload barely exists for EPG.
  - **The local-source case is already covered — and stays fresh.** The
    manual EPG source list in **Settings → EPG**, plus the
    localhost→playlist-host rewrite in `src/services/playlist-service.ts`
    (for users running a local proxy like xTeVe/Threadfin that serves
    M3U and XMLTV from the same box), let the TV *pull* fresh EPG by URL.
    Pull stays current automatically; a push upload does not. For EPG,
    pull strictly dominates.

  If genuine demand for fully offline, file-based EPG ever shows up, the
  better shape is a per-playlist EPG URL the TV can re-pull, not a
  one-shot upload that throws away the freshness guarantee.
