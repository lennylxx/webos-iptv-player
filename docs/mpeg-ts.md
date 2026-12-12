# MPEG-TS on webOS

Live and VOD MPEG-TS (`.ts` URLs, a cached or probed `video/mp2t` route, or
an Xtream `ts` output) plays on the TV's native pipeline through a `<source
type="video/mp2t">`. The desktop preview plays it with mpegts.js.

## One-connection providers on webOS 26

### The problem

On webOS 26, the native pipeline opens one or two extra requests to a TS URL
right after the player's own request, to read the stream's duration. They
carry no User-Agent and read a few tens of KB each. A provider that allows
one connection per account drops the player's request when one arrives:

- the stream never starts, or
- it plays for a few seconds and then ends.

webOS 25 and earlier do not make these requests. Media service
(`com.webos.media/load`) makes them too, so it is no way around them.

The requests come from LG's player-factory library (`libpf`): when a TS
demuxer joins a pipeline whose source is `souphttpsrc` and whose transport
is `URI`, it calls `HTTP_GetTSFileDuration`, which opens its own HTTP session
and reads the PCR near the start and end of the stream. Firmware for webOS 25
and earlier has no such function. Checking a new firmware for it tells
whether the workaround still applies.

### The workaround

The native pipeline skips the duration read under the `PLEX` media
transport, which the app selects through the source type:

```
video/mp2t;mediaOption=%7B%22mediaTransportType%22%3A%22PLEX%22%7D
```

The option must be URL-encoded; raw JSON is ignored. Tested on a webOS 26 TV
against a server that allows one connection, PLEX plays the stream over a
single connection. Live TS, a finite file's duration, seeking, `ended`, and
audio track switching behave as under the default transport. The `DLNA`
transport also skips the read, but `currentTime` never advances, so it is not
used.

### When the app uses PLEX

Only on webOS 26 and later (Chromium 132 and later, `isWebOS26OrLater()`),
and only for a source that needs it. TS otherwise keeps the default
transport, so a provider that allows several connections never changes.
Older webOS and the desktop preview are unaffected.

- **Declared limit:** a channel or VOD title whose playlist allows one
  connection uses PLEX from its first load
  (`src/services/connection-limits.ts`). The limit comes from:
  - an Xtream account's `user_info.max_connections`, read once per session
    in the background, and again after the account is edited or after the
    panel did not answer;
  - an M3U header's `max-conn` attribute, read when the playlist downloads.
    A playlist loaded from the cache learns it at its next refresh.
- **Lost connection:** a live TS on the default transport that loses its
  connection tries PLEX once (`src/components/player-pipeline.ts`):
  - a load that never starts replays over PLEX, after any HTTP header steps
    it still has (see
    [HTTP header playback](http-header-playback.md#escalation-chain));
  - a load that ends or fails within `CONFIG.PLAYER.TS_EARLY_END_MS` of its
    first frame reloads over PLEX at once, outside the reconnect budget.
    Catch-up, movie files, and a hidden app keep their usual handling,
    except a `.ts` channel that turned into a movie file once its length
    read (see [Seeking](seek-preview.md)): that read is the extra
    connection, so it keeps both PLEX retries unless it played to its end.

  When the PLEX attempt plays, its route (`streamRouteKey`: the channel's
  origin and first path segment, so for a standard Xtream `/live/` URL the
  whole panel) keeps PLEX for the session. A stream that fails on PLEX too is dead, not dropped, and its
  route stays on the default transport.

A stream the app cannot identify as TS (no `.ts` extension, no cached type,
and a failed Content-Type probe) plays with no declared type, so the TV
detects the format itself and still makes the extra requests.

### Finite TS

A finite TS file (a movie, or a recording) behaves like this on webOS 26,
tested with a 120 s file served three ways:

| Server | `URI` | `PLEX` |
|---|---|---|
| Range and Content-Length | Duration 119.9 s, seeks, `ended` at the end | The same |
| Content-Length, no Range | Duration 0.08 s, `ended` after 1.5 s | Duration estimated (116.5 s), plays to the end, seeks do nothing |
| Neither (chunked) | Duration `Infinity` until the end, seeks do nothing, `ended` at the end | The same |

Without Range support, the duration read asks for the end of the file and
gets its start, so `URI` ends the file almost at once; `PLEX` skips the read
and estimates the duration from the length. Seeking needs Range support on
either transport. A live stream has no duration, and its `ended` after a
dropped connection starts the usual reconnect
(`event=playback.live.ended`). A live URL that serves a finite clip, such
as an offline notice, therefore replays it: each reload that plays more
than `LIVE_RECONNECT_STABLE_MS` refills the reconnect budget.

Over PLEX, a seek on a server without Range reports its target, falls back
to where playback was, and catches up later at several times normal speed.
`ended` comes only when the stream's data runs out, one file length after
playback started, so after such a seek `currentTime` can sit at the end for
half a minute before it.

### Diagnostics

| Event | When |
|---|---|
| `event=playback.ts.plex reason=single_connection` | A load uses PLEX for a declared one-connection limit |
| `event=playback.ts.plex reason=route` | A load uses PLEX for a route that kept it |
| `event=playback.ts.plex reason=startup` | A load that never started replays over PLEX |
| `event=playback.ts.plex reason=early_end` | A load that ended soon after it started reloads over PLEX |
| `event=playback.ts.plex.route` | A PLEX attempt played, and its route keeps PLEX |
