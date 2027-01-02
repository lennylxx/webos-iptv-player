# VOD subtitles (Xtream movies & episodes)

How this app handles subtitles for **VOD** — Xtream movies and series episodes, played as
progressive `<video src>` (mp4/mkv) through the native pipeline. Two independent sources feed one
picker: subtitles muxed **in the container**, and **sidecar** files listed by the panel. Sidecars
render one of two ways by format: SRT/WebVTT through a reusable application-created `TextTrack`,
ASS/SSA through an `assjs` overlay.

| | |
|---|---|
| **Code** | `src/components/player-tracks.ts`, `src/services/vod-subtitles.ts`, `src/services/indexed-subtitles.ts`, `src/services/indexed-cue-cache.ts`, `src/services/mkv-embedded-subtitles.ts`, `src/services/mp4-embedded-subtitles.ts`, `shared/mp4-subtitles.ts`, `src/services/subtitle-translation.ts`, `src/services/ass-translation.ts`, `src/services/ass-subtitles.ts`, `src/utils/srt.ts`, `src/parsers/mkv-subtitles.ts`, `src/services/xtream-client.ts`, `src/utils/subtitle-tracks.ts` |
| **Live/HLS counterpart** | [`hls-subtitles.md`](hls-subtitles.md) |
| **Audio counterpart** | [`audio-track-selection.md`](audio-track-selection.md) |

## TL;DR

- In-container subtitles surface as native `video.textTracks`. SRT/WebVTT sidecars are synthetic
  picker entries rendered through one reusable track created by `video.addTextTrack()`.
- ASS/SSA sidecars can't be a native `<track>`; they join the **same picker** as synthetic
  options at `ASS_SUBTITLE_BASE + i` and are drawn by `assjs` into an `#ass-overlay`.
- **Off by default** unless a saved pick or matching forced track applies. The choice is **remembered per item** under a
  `vod:<account>:<kind>:<itemId>` key — the same key the VOD audio memory uses.
- Blink draws native and application-track cues, so `::cue` styling applies on-device; `assjs`
  draws ASS cues as HTML/CSS in the overlay.
- The player can also **search online** for a subtitle (SubDL, OpenSubtitles, and Assrt) — always
  offered for VOD once a provider is configured, not only when the bundled tracks come up empty;
  downloaded results reuse the in-memory-text paths for SRT/WebVTT/ASS and are cached to
  avoid re-fetching on replay.
- With AI features on, a shown SRT/WebVTT or ASS/SSA sidecar or app-extracted text track can be
  **translated** into the preferred subtitle language; only cue text is sent, timings and ASS
  styling stay on the TV.

## In-container subtitles

Where the engine exposes subtitle streams muxed into the mp4/mkv as real `video.textTracks`,
`subtitleOptions()` branches on `this.vod` to `nativeSubtitleOptions(videoEl.textTracks)`;
`applySubtitleChoice()` toggles the chosen track's `mode`. The saved pick (or explicit *off*) is
re-applied from `applyNativeSubtitleSelection` once the tracks arrive (`loadedmetadata` /
`addtrack`).

### Text subtitles inside MP4, M4V and MOV

The app reads `tx3g` and `wvtt` from ordinary, nonfragmented files. The same
picker, sync offset, saved selection and streaming translation apply as for MKV.

**Direct playback** reuses the media probe's front or tail range and caches the
sample index with its metadata. Only complete sample tables within those ranges
are available. On webOS a single or unknown connection limit leaves selection
to native and external tracks. Otherwise selecting a track reads its samples
through the same paced reader, seek window and retry policy as MKV. Decoded
cues are saved separately against the index fingerprint. A server that ignores
Range can supply metadata but cannot supply indexed subtitles.

**Proxy for movies and series** uses only bytes requested by playback. No extra
video connection or subtitle range probe is opened.

**Audio language and forced subtitles.** Both paths use the same track parser.
An `elng` language tag takes precedence over the packed `mdhd` code. The player
fills missing native audio languages by position only when track counts agree
and existing languages do not conflict. If the active language is unknown,
the first enabled file audio track with a language is the fallback, then the
first track with a language.
Missing audio labels can be filled even when independent subtitle reads are disabled.

Whole-track signals are the `forced-subtitle` role in `udta/kind`, both high
`tx3g` display flags set, or the target of a `tref/forc` reference within the
same nonzero alternate group and language. References allow equivalent ISO
language codes but keep regional and script distinctions. A track being enabled, its name,
or a flag that only some samples are forced does not turn it on. Individual
`frcd` samples are not extracted into a separate track. Automatic selection
follows the audio language unless the viewer has chosen a track or **Off**.

`tx3g` text is UTF-8 or BOM-marked UTF-16. The app escapes literal markup
and converts the default style and `styl` character ranges to WebVTT bold,
italic, underline and color spans. Font size scales relative to the file's
default (70–200%); the TV font is retained. A track uses at most 128
color/size rules, cleared on switching or hiding subtitles.

Each `wvtt` sample can carry several simultaneous `vttc` boxes. Each becomes
its own cue with inline WebVTT markup and `sttg` positioning (line, position,
size, alignment and writing direction). Regions are not reconstructed.
Both paths retain cue settings through sync changes and translation.
Encrypted tracks,
fragmented sample runs and complex edit lists are not handled by this path.
If the index is at the end, earlier samples outside the retained prefix
are available only if playback reads their bytes again.

### Text subtitles inside an MKV

**Settings → Advanced → Playback → Proxy for movies and series** is off by
default. When enabled, all HTTP(S) movies and episodes use the
[loopback proxy](lan-service.md#optional-vod-inspection). For MKV it reads Tracks
and subtitle blocks from the bytes requested by the player, without a
separate media probe, Cues lookup or subtitle download. The same proxy
reads metadata for MP4, M4V, MOV and WebM. It does not transcode media.

The proxy observes supported text tracks even with subtitles off. A seek
can miss a cue outside the retained window or in a skipped part of the
file. No missing bytes are fetched and a partial track is never cached as
a complete index. If the proxy cannot open, the title plays directly
without independent probes. Native and external subtitles remain available.

**Direct playback (default).** On webOS the app skips the following MKV
subtitle reads if the connection limit is one or unknown at title start.
The media information probe is independent of this limit.

The webOS native pipeline can play the video and audio without exposing embedded `S_TEXT/UTF8`,
`S_TEXT/ASS`, `S_TEXT/SSA`, or WebVTT subtitles. The app reads them with HTTP range requests and
never a full download (`src/parsers/mkv-subtitles.ts`, `src/services/mkv-embedded-subtitles.ts`):

1. **Probe** (on every `.mkv` VOD, in the background, 3 s after the item opens so the video and
   the stream probe open the file first): read the first 256 KB for the Tracks (number, name,
   language, forced, content encoding) and the SeekHead's pointer to the **Cues** index near the
   end of the file (following a second SeekHead when the first only points to it), then read the
   Cues (about 150 KB for a feature film). Muxers such as mkvmerge index every subtitle block with
   its Cluster and relative position, so each block can be read alone.
2. The tracks join the picker as text sidecars (`VodSubtitles.addProgressive`); the menu and OSD
   refresh. Native tracks stay available even if the TV exposes only some tracks or adds them
   later. A native track replaces one regular MKV entry with the same name and language, unless
   that entry is already playing. Forced tracks stay separate because native tracks lack the flag.
   A paired row keeps its menu focus when the playback source changes. Once the probe finishes,
   a saved pick is matched again, preferring the same forced status and then the name and
   normalized language. Track matching preserves regions and scripts even when the language
   picker groups them. A late native track replaces a provisional match only if it better matches
   the saved pick. A manual choice during playback takes precedence over late arrivals.
3. **Loading** starts only when a track is shown and follows playback: one small range read per
   block, from 10 s before the playback position (on the cue clock, so the sync offset counts) to
   180 s after it, and more as playback moves on (`timeupdate`). A seek moves the window. Cues
   appear as they arrive; the sync adjuster shifts them like any sidecar's, and once every block has
   loaded the track is rebuilt in time order. Switching away pauses the load and keeps what it has.
4. **AI translation** works on the cues already received, both with the proxy and with
   indexed Range reads. Switching between the original and its translations keeps the
   same reader, including a pause after repeated read failures. Translation never scans
   the file to fill gaps in the index. The original text stays visible until translated.
   When the menu merges a native track with its extracted counterpart, translation
   uses the extracted text. A saved translation keeps the source's forced flag.

**Embedded WebVTT.** Direct playback and the proxy use the block's timing.
For `S_TEXT/WEBVTT` the payload is the cue text, including its inline markup.
The reader skips style sheets, regions and metadata in BlockAdditions.
For `D_WEBVTT/SUBTITLES` and `D_WEBVTT/CAPTIONS`, the first two lines are
the identifier and positioning settings. The player applies the same
settings as for a WebVTT sidecar and shows only the following text.

**Embedded ASS/SSA.** Both paths read the script and styles from `CodecPrivate`
(up to 32 KiB per track). `MkvAssWindow` reconstructs Dialogue events from block
times and packet fields in read order. It coalesces arrivals for 50 ms and feeds
`assjs` a rolling window from five seconds behind to 30 seconds ahead, including
longer events that overlap it. The overlay uses the same sync offset and font
fallback as ASS sidecars. Embedded fonts are not loaded. Missing or oversized
headers and malformed packets are skipped. Translation uses the ASS text splitter,
so actor names, styling and drawings stay local and karaoke stays in the original.
Unknown header sections are skipped without discarding later styles. Direct reads
also include signs that started before the look-behind window when `CueDuration`
shows that they are still active. The proxy never fetches earlier blocks.

**Forced tracks.** A track the file flags `FlagForced` is forced, its only track included; nothing
else is guessed. Forced tracks are listed like any other, labeled *(Forced)* unless their name says
so, and go through the same selection and rendering, as with HLS `FORCED=YES`:

- with no subtitle pick saved, the forced track in the audio's language shows, or none when no
  forced track is in it. The audio's language is the playing audio track's as the element reports
  it; else, when the element lists as many audio tracks as the file, the file's track at the same
  place; else the file's default (`FlagDefault`) audio track. While no pick is saved, an audio
  change (the picker, a restored pick, or the element's `change` event) moves to the forced track
  in the new language;
- *Off* turns every subtitle off, and a chosen subtitle shows alone;
- a pick remembers that it was forced, so a forced track and a full one sharing a name or language
  each come back as picked.

The probe's `event=vod.subtitle.embedded` carries `forced=<n>`.

**Pacing.** Xtream panels can block a client that sends requests in quick succession, so every
read of a file goes one at a time and at most one a second, a retry included, for all its tracks
together (the gap is clamped, so a clock set back never holds the reads); once the window is loaded, a film
averages about one read every few seconds, close to what a native player demuxing the subtitles
along with the video fetches. The first range read follows the panel's redirect to its media
server, and later reads go there directly, so a film costs one panel request; a failed read goes
once more through the original URL, whose redirect can carry a fresh token. A server that ignores
`Range` (a `200`) ends the probe at once rather than send the file. Failed reads wait 1, 2, 4, 8
and 16 s; after five in a row the load pauses, keeping the cues shown, until the next seek or show,
and the track on screen says so once in a toast (*Subtitle loading
failed*); a probe that fails stays quiet, as the file may hold no subtitles.
A block playback passed before it was read is skipped, and a read that fails after a seek is not
retried there; seeking back queues them again. Stopping playback or opening another file drops the
read in flight; webOS 4's `fetch` can't abort, so there the small read still completes unseen. A reload of the same file
(a reconnect or quality change) reuses the tracks and the cues they loaded instead of probing again.

**Saved tracks.** `indexed-cue-cache.ts` keeps each title's Cues index and the cues read so far in the
subtitle cache (IndexedDB, 30 days, evicted with it), keyed by account, kind, and item, and saves
again ten seconds after new cues load. Opening the title again reads only the front of the file:
when it describes the same file (segment, index position, timecode scale, text tracks,
and a fingerprint of each normalized ASS/SSA header), the
saved index and cues come back, so the Cues index and every block read before cost nothing; a
changed or unreadable save is ignored and the file probed as usual. The probe's
`event=vod.subtitle.embedded` carries `saved=<yes|no>`.

Blocks are found behind a Cluster header of unknown length (5–12 bytes), so each length is tried,
the one learned from two agreeing blocks first; a candidate counts only as a block of the track
whose payload decodes as strict UTF-8 with no control characters (after undoing zlib compression
or header stripping). Direct reads skip encrypted tracks, tracks with no indexed
positions, and image subtitles (PGS/VobSub).

Diagnostics: `event=vod.subtitle.embedded outcome=<found|no_index|failed>` (`tracks`, or
`reason` such as `http_403`/`timeout`) once per probe, and `event=vod.subtitle.embedded.failed
reason=… loaded=<n> total=<n>` each time a track's load pauses after repeated failures. Like the
provider searches, the reads are cross-origin, so the desktop preview fails them under CORS; the
TV's WebView doesn't.

## Sidecar subtitles

Xtream `get_vod_info` / `get_series_info` may list external subtitle files under
`info.subtitles[]` (usually `.srt`, sometimes `.ass`/`.ssa`). `xtream-client`'s `parseSubtitles`
keeps only entries with an **absolute http(s) URL** — panels vary, and a filename we can't
resolve is useless (and unsafe to guess at). These ride the `VodPlayback` into the player, which
splits them by extension (`isAssSidecar`): SRT/WebVTT go to `VodSubtitles`, ASS/SSA to
`AssSubtitles`.

### SRT / WebVTT — reusable application `TextTrack`

`VodSubtitles.attach` records the SRT/WebVTT sidecars as synthetic picker entries. The first
selection fetches and parses the file, then feeds its cues to one track created with
`video.addTextTrack()`. This matters on older webOS releases: they accept programmatic cues on an
empty DOM `<track>` element but may not paint them, while an application-created track does.

The renderer track is reused because `addTextTrack()` tracks cannot be removed from a persistent
video element. Switching sidecars clears and repopulates its cues; the internal renderer track is
filtered out of the picker so each sidecar appears exactly once under its real name. While the
video is paused, Chromium keeps drawing a removed or rewritten cue until the track's mode changes,
so after a switch, and after a translated batch rewrites a cue on screen, the track goes
`hidden` and back to `showing` in one task (`WebVttCueTrack.redraw`), with no blank frame. Parsed cues
stay cached for the current VOD item. A `WEBVTT` file is parsed directly; anything else is treated
as SRT and converted first (`srtToVtt` / `parseSubtitleFile` in `src/utils/srt.ts`). An SRT
`{\an1}`–`{\an9}` tag becomes the cue's positioning and leaves its text: `{\an7}`–`{\an9}` at
the top (`line` 0), `{\an4}`–`{\an6}` in the middle (`line` 50%), the rest at the bottom, with
the keypad's left and right columns aligning the text `left` or `right`.

### ASS / SSA — `assjs` overlay

ASS/SSA carry positioning, styling and karaoke a `<track>` can't express, so they're rendered by
[`assjs`](https://github.com/weizhenye/ass) (MIT) — a DOM/CSS ASS renderer. DOM/CSS was chosen
over libass/WASM so **the browser does font fallback** (the TV's system fonts, incl. CJK, with
**no bundled fonts**) and it stays small (tens of KB) and degrades feature-by-feature on old
browsers rather than breaking — so the core renders at the compatibility floor, while
newer TVs get the advanced tags. `assjs` is loaded with a **lazy dynamic `import('assjs')`** that
esbuild keeps in a deferred `__esm` wrapper, so a TV that never plays ASS never runs it; an import
or fetch failure logs a warning and leaves subtitles off (never a crash or blank screen).

`AssSubtitles` (`src/services/ass-subtitles.ts`) owns the `assjs` instance and an `#ass-overlay`
`<div>` positioned over the video plane (`pointer-events:none`, below the OSD/menu). Since ASS
sidecars aren't native tracks, `subtitleOptions()` appends a synthetic `SubtitleOption` per ASS
sidecar at index `ASS_SUBTITLE_BASE + i` (a high base, disjoint from real textTracks indices and
the `-1` Off / `-2` CC sentinels). `applySubtitleChoice` routes by range: an ASS index shows that
sidecar (`AssSubtitles.show(i)`) and disables every native track; a native index or Off calls
`AssSubtitles.hide()` — **one path draws at a time**. A `gen` counter guards a race where a newer
selection/stop lands mid-fetch; `stop` calls `AssSubtitles.destroy()` to tear down the instance
and drop the overlay. `assjs` starts drawing frames only on a `play`/`playing` event and prefers
`video.requestVideoFrameCallback` when present — which exists on webOS Chromium 87+ hardware video
planes but never fires. `AssSubtitles.render` hides `requestVideoFrameCallback` during construction
so `assjs` uses `requestAnimationFrame`, triggers its `seeking` handler to paint the current frame
even while paused, and triggers `playing` when the video is already playing.

Memory is unchanged: an ASS pick is remembered by name/lang under the same
`vod:<account>:<kind>:<itemId>` key, and `chooseSubtitleIndex` matches it across all options
(native and ASS), so it restores like any other pick.

**Fetch:** the sidecar is a plain cross-origin GET of the panel-provided URL. It works on-device
(as the HLS subtitle-segment fetch does); the desktop preview is subject to CORS. An ASS/SSA
file over 32 MiB (`MAX_ASS_BYTES` in `src/utils/fetch-helper.ts`) fails to load, and so does any
other subtitle over 16 MiB (`MAX_BODY_BYTES`), so a movie sent in its place cannot fill the TV's
memory. ASS/SSA files get more room because they can embed fonts, though `assjs` skips those.
Online search has the same limits. A zip may take 32 MiB, since it may hold an ASS file.

## Online subtitle search (SubDL, OpenSubtitles & Assrt)

The player can also search **external subtitle databases** and apply a result in-memory. It's
offered for **any** VOD item once a provider is configured (not only when the bundled tracks are
empty), so a user can swap in an online subtitle when a bundled one is out of sync or in the wrong
language. Downloaded subtitles reuse the sidecar paths (SRT/WebVTT → reusable application
`TextTrack`, ASS/SSA → `AssSubtitles` overlay), and the pick + its text are cached so replay never
re-fetches.

| | |
|---|---|
| **Code** | `src/services/subtitle-search/` (types, subdl-provider, opensubtitles-provider, assrt-provider, subtitle-search-service), `src/components/subtitle-search-overlay.ts`, `src/utils/unzip.ts`, `src/utils/subtitle-decode.ts` |
| **Player integration** | `src/components/player-tracks.ts` (`openSubtitleSearch`, `applyOnlineSubtitle`, `restoreOnlineSubtitle`) |
| **Persistence** | Downloaded text in `src/services/idb-cache.ts`; picks in the `online-sub-picks` user store through `src/services/storage-service.ts` |
| **Settings** | `src/components/settings.ts` (Online Subtitles block) |

### Providers

`types.ts` defines `SubtitleProvider` (a common `search` + `download` interface); each provider is
a factory reading its config from `StorageService`.

- **SubDL** — `api.subdl.com`, `api_key` param, no login. Downloads are `.zip` archives extracted
  by `firstSubtitleFromZip` (`src/utils/unzip.ts`, a lazy `import('fflate')`).
- **OpenSubtitles** — `api.opensubtitles.com` (REST). Needs an `Api-Key` header **and**
  username/password: the provider logs in for a token, caches it, and does one silent re-login +
  retry on `401`. Its results include a **download count**.
- **Assrt** — `api.assrt.net`, a Chinese-subtitle community with a JSON API and no WAF. Ships a
  built-in shared token (`DEFAULT_ASSRT_TOKEN`), so `isConfigured()` is always true and Assrt is
  **on by default** (the "Search online…" entry therefore shows for every VOD); a personal token
  in Settings overrides it. Chinese subs are often GB18030, so it decodes raw bytes via
  `decodeSubtitleBytes` (UTF-8 strict, then GB18030).

`languages.ts` maps provider-specific tags to standard language, region and script codes.
Assrt's structured flags take precedence over descriptions. A multilingual result matches
each declared language and remembers the matched one when downloaded.

The aggregator `subtitleSearchService` runs every configured provider in parallel, merges the
results, and shows only matches for the preferred language. A base code matches all variants;
a specific variant falls back to unqualified results only if no exact match exists.
With no preference or no match,
it shows all results so the viewer can still pick a source to translate. Results are ordered
by download count, then provider order.
A provider that throws is logged and skipped, not fatal.

### Search keys

The player builds a `SubtitleQuery` from `VodPlayback.searchMeta` (populated by the catalog views
from `get_vod_info` / `get_series_info`): `imdbId`/`tmdbId`/`year` for movies; `season`/`episode`
plus the **series'** `imdbId`/`tmdbId` for episodes (OpenSubtitles takes them as `parent_imdb_id`
/ `parent_tmdb_id`, SubDL with the season and episode); and `title` as the always-available
fallback, which Assrt always uses.

`title` is the work's own name, tidied by rules (`cleanSearchTitle` in
`subtitle-search/title-cleanup.ts`): an episode uses its series name, not the player's
`Series — S1E2 — Episode` label. Language/country tags at either end (`|EN|`, `[FR]`, `(DE)`, and
a bare `EN - `, `UK: `, or trailing `| FR` in capitals) are removed only for known codes, so `QXZ: …` or `[QRZ]`
stay. Release tags (`4K`, `1080p`, `HEVC`, `MULTI`, …) are removed only after the title or inside
brackets, and word-like ones (`HD`, `Dual`, `Multi`) only in capitals, so `HD Alpha` stays. A
bracketed year, or the last dotted one, is kept as `year`; the end is cleaned until nothing more
goes, so `Title [EN] (2019) HD` becomes `Title`. A leading capital `IT:` reads as a tag. The search box starts with this title. An episode
resumed from Continue Watching keeps its series' ids, which the resume entry stores.

**AI search title.** When the automatic search finds nothing and AI features are on, the raw
catalog name (only that, with the item type) goes to the AI model (`suggestSearchTitle`, JSON
schema: `title`, `year`, `season`, `episode`, `original_title`). The search runs again by title
alone (ids already found nothing) with the cleaned title (even when it matches the rule-based one,
if the first search went by id), then, if still empty, with the
original or English title the model gave — the one step that relies on the model's own knowledge,
so it only runs second and the user still picks from the release names. The search box shows the
title searched. Replies are cached per name; a typed search never calls the model, and a typed
search or closing the overlay supersedes (and cancels) one under way.
`event=subtitle.search.ai_title outcome=<found_title|found_original|none|unchanged|empty|failed>
results=<n>` (plus `reason` on failure) records each attempt, without the name.

### Player UI

The subtitle picker gains a **"Search online…"** entry (index `-3`, `SEARCH_ONLINE_INDEX`), shown
only for VOD with a provider configured. It opens a `SubtitleSearchOverlay` that shows "Searching…"
then a D-pad list. Each row reads `<Provider> · <Language> · <ReleaseName> · HI` with the
**download count** right-aligned as a `DOWNLOAD_ICON` badge when the provider supplies one.
All provider text is untrusted, rendered through `html` (escaped). Selection is wired through
the overlay's `click` handler so desktop pointers and the Magic Remote use the same activation path.

A **persistent search box** sits above the list, prefilled with the detected title. Opening runs
the structured search automatically; pressing **Up** from the top result focuses the box, and
editing + **Enter** re-runs the search with `manualQuery` set (the player's `runSubtitleSearch`),
which overrides the structured keys — for items with no IMDb/TMDB id or a mislabeled title. The box
owns its own `keydown` (Enter submits, Down hands off to the results, Back returns to the list),
matching the Search section's box; because the box is always present, "No subtitles found" and
search errors render inline **without auto-closing**, so the user can retry (only the post-pick
"Download failed" message auto-dismisses).

### Applying & restoring

`applyOnlineSubtitle` downloads the subtitle (`{ text, format }`), caches the text in IndexedDB
(`setCachedSubtitle`, keyed `<providerId>:<id>`), and saves the pick metadata per item
in the `online-sub-picks` user store, keyed `<accountId>|<kind>|<itemId>`. The text is handed to the existing
renderers as an in-memory sidecar (a `text` field instead of a `url`): SRT/WebVTT via
`VodSubtitles.addOnline`, ASS/SSA via a synthetic `vodAssSidecars` entry.

On replay, `restoreOnlineSubtitle` reads the saved pick, tries the IndexedDB cache first (a
hit never calls the provider — important for OpenSubtitles' ~5 downloads/day free tier), and only
re-downloads on a cache miss.

### Settings

The **"Online Subtitles"** block offers **Any**, 14 presets, and **More languages…** on both the
TV and the phone. Both search the same offline catalog, the union of the three providers'
known languages after normalization (`shared/subtitle-languages.ts`). Unspecified Chinese is a
fallback for either script, not a separate preference. Presets show native names.
**More languages…** excludes the presets, sorts by English name, and matches both native and
English names. It displays native names except for Santali and Syriac, whose scripts the TV
fonts cannot render. **Any** shows all results.
Provider codes and aliases are used internally for matching, not for text search.
Only a selected row is saved.
The TV uses a D-pad-friendly
dropdown rather than a native `<select>`. Provider credentials include a SubDL API key, OpenSubtitles
API key + username/password, and an optional Assrt token (blank = shared token). The preferred
language filters search results and sets the default translation target; the
OpenSubtitles password lives only in the TV's `localStorage`.

### Caveats

- **On-device only.** Provider API calls are cross-origin; only the webOS WebView (which ignores
  the CORS rules browsers enforce) can make them — `npm run preview` can't.
- **OpenSubtitles `User-Agent`.** Its API wants a `User-Agent` header that scripts can't set in a
  WebView, so verify OpenSubtitles downloads on a real TV; SubDL/Assrt are lower-risk.
- **No exotic Unicode symbols in UI text.** Provider labels and release names are escaped, but the
  TV's font won't render uncommon symbols — stick to letters, digits, punctuation.

## AI subtitle translation

With **Use AI features** on (see the AI features settings), the Subtitles menu adds
**"Translate to {language}"** under the subtitle list while the shown subtitle is an SRT/WebVTT
or ASS/SSA sidecar or a text track extracted by the app, and the target language differs.
The target is the
**Preferred subtitle language**, else the UI language; Traditional and Simplified Chinese count as
different languages. Native-only tracks and live subtitles are not translated. The row
stays hidden while AI features are off, and for a title that parental controls protect, also
while the PIN holds it open: its subtitles are not sent, and a saved translation shows the source.

- Picking it adds a picker entry next to its source (a `VodSubtitles.addTranslation` entry that
  starts as a copy of the source cues) and shows it. The menu tags it **"{name} · AI · EN"** with
  the target's code (`targetCode`: uppercase including region or script, 简中/繁中 for Chinese in every UI language), the name giving
  way to the tag; the OSD names it in full, **"{name} · AI translation ({language})"**, as does
  the toast when it is picked from the list (Translate itself shows no toast over the OSD).
  Untranslated lines keep the original text; translated batches replace cue text in place
  (`setCueTexts` updates the live `VTTCue.text`), so the offset and sync adjuster still apply.
  File translations show progress in the picker and OSD. Streaming tracks have no known total.
- For embedded text, `StreamingTranslation` shares the selected track's playback
  window. It groups arrivals for 250 ms and takes up to 16 lines at a time from the
  current position through the next 60 seconds, accounting for subtitle sync. Seeking
  reprioritizes the next batch. Late replies cannot restore evicted cues or overwrite a
  new selection. Identical batches use the existing AI cache. Each window sends one
  request at a time. After a seek, the new window can start while a request already
  sent for the old position finishes into the cache. Two consecutive unusable replies
  stop translation, including replies to parts of a split batch. Reselecting the
  translation retries skipped lines without replacing successful translations.
- A saved translation resumes only when the source type, track ID, name, language,
  and forced flag match. Older picks without an ID wait for pending track discovery
  and require one unambiguous metadata match. A temporary language-only match can
  play but isn't sent to the model.
- **"Translate to another language…"** opens a **Translation language** list while the shown
  subtitle is translatable: the default target first, then the Settings
  languages, the UI language, and targets already used, less the source's own language. Picking
  one translates into it for this playback only; the Settings language stays, and the title
  remembers the pick like any subtitle choice. Each language keeps its own entry, and the
  one-press row hides only while the default target's translation is shown.
- `SubtitleTranslation` splits the cues into fixed batches (at most 40 lines, a quarter of the
  **Context size** setting) and sends each as numbered plain text, one `[n] text` line per cue
  with `<br>` for a line break, through `LlmService.runText` — never times, titles, or URLs. The
  reply is parsed the same way (full-width `【n】`/`［n］` markers too), so a missing or garbled line
  keeps only that line in the original language. The reply limit is at least 2048 tokens or three
  times the batch, capped by the room the context size leaves. Blank cues are not sent.
- Only the words of a cue are sent (`src/services/cue-translation.ts`, over the splitter shared
  with ASS in `subtitle-markers.ts`). Markup at a cue's edges (a WebVTT file's `{\an8}`, `<font …>`, `<c.…>`,
  `<v …>`, `<lang …>`, edge `<i>`) stays on the device; markup between the words travels as a
  marker: `<i>`/`<b>`/`<u>` paired inside the cue as such, anything else (inline timestamps,
  `<font>`, a lone toggle) as `<x1/>`, `<x2/>`, …. Ruby readings describe the source words, so a
  translated cue leaves out `<ruby>`, `<rt>…</rt>`, and `</ruby>` and sends only the base text.
  Tags pair as the WebVTT parser pairs them (an end tag closes the open tag on top when the names
  match). A reply whose markers don't add up, or that would leave more tags unpaired than the
  cue had, keeps its words without the inner markup and without each edge tag whose partner was
  inside, so no tag is left open. Entities (any HTML named entity, and numeric ones) are decoded
  before sending and the reply is escaped (`&amp;`, `&lt;`, `&gt;`) before it goes back into the
  cue, whether the file was SRT or WebVTT, since both are drawn as WebVTT cue text. A cue with no
  `<`, `{`, or `&` is sent byte for byte as before, and batches are planned on each cue's
  original text, so batches of such cues keep their cache; only a batch with markers gets the
  extra system-prompt sentence asking to keep them. A cue with more than eight inner markers is
  sent as plain text the way heavy ASS typesetting is (ASS: more than four).
- For sidecar files, two workers each take the unfinished batch nearest the **current** playback position (then the
  ones before it), so a seek is translated next; batches within a minute of it go out at
  foreground priority.
- Fixed batches make every usable answer a cache hit on replay (the `llm-cache` store). A reply
  with fewer than half its lines is not cached and leaves the batch for a later run; when the
  first two replies are unusable the run stops with "Subtitle translation failed".
- Throttles, overloaded servers, and dropped connections are retried by the AI client itself
  (see below); the run sends no batch again on its own. A batch the server's content policy
  blocks counts as unusable. Any other failure, or the daily limit, stops the run with a toast, keeping what was translated: the daily limit's, "AI setup
  problem" for a refused key or a setup error (as for program info), else "Subtitle translation
  failed".
- Switching to another subtitle stops the run: queued batches are dropped, but batches already
  sent finish and are cached (`finishStarted`), so stopping never wastes a paid request. A stop
  ends quietly even if such a batch fails afterwards, and the first failure ends the run at once
  (toast, Translate row back), cutting short any retry wait; a resumed run waits for the batches
  still out. An identical request already out (e.g. after a quality change rebuilds the job) is
  shared instead of sent again. A
  stopped, unfinished translation brings back **"Translate to {language}"**, which resumes it.
- The pick is remembered with the other subtitle choices as the **source** subtitle plus
  `translateTo`, and restored over its source on replay while AI features are on (otherwise the
  source shows).
- **ASS/SSA** (`src/services/ass-translation.ts`) translates only the visible text of `Dialogue`
  events. Everything before the Text field (timings, style, margins), the Script Info and Styles
  sections, and `Comment` lines stay byte for byte. Override blocks before and after the text stay
  in place; a block inside it travels as a marker: `<i>`/`</i>` (and `b`, `u`, `s`) for a block that
  only toggles that and has its other half in the line, `<x1/>`, `<x2/>`, … for any other block,
  a lone toggle, or a drawing. A toggle right at the
  text's edge whose other half sits inside the line (`{\i1}Title{\i0} said …`) travels as a
  marker too. An ASS batch with markers gets the same extra system-prompt sentence; one without
  markers is the same request as for SRT and shares its cache. A reply whose markers don't add up, or whose closing marker comes before
  its opening one, keeps its text without the line-internal styling and without any edge toggle
  turning a style on whose other half was inside, so no style is left switched on (an edge block that also sets
  other tags, like `{\pos(1,2)\i1}`, keeps them and loses only that toggle; a `\r` inside turns
  every toggle off, and `\b` is bold at 1 or a weight from 700); an edge toggle turning a
  style off stays, and so does a whole-line toggle; an edge toggle facing away from the text (`{\i0}` before it, `{\i1}` after it) is never sent. A line
  with more than four line-internal blocks
  (typesetting) is sent as plain text the same way, keeping only its drawings as markers.
  `\N` (and `\n` under `\q2`) is a line break, other `\n` and `\h` a space,
  and `{`, `}`, and `\` are removed from replies so they can't form tags. Karaoke lines (`\k`),
  drawings (`\p1` until `\p0`), and lines with no visible text are not sent; signs are. One
  text repeated across layers or events (border and fill layers, tracked signs) is sent once and
  translated alike; units go in time order, a repeated one at its earliest showing. Embedded
  tracks reuse replies across batches while selected, up to 512 recent texts or 128 Ki UTF-16
  code units for the source and reply combined. Each layer keeps its own styling. The
  translation is a synthetic ASS entry that `assjs` draws from the rebuilt file, which leaves out
  the sections `assjs` doesn't read (`[Fonts]`, `[Graphics]`, …). A shown source is parsed only
  while a translation could be offered (AI features on, VOD, no MSE), once, and kept while it or
  one of its translations shows. Since a redraw rebuilds the whole instance,
  translated batches redraw within a second only when one of their events shows between 5 s
  before and 60 s after the playback position, else at most every 60 s, and at once on a seek or
  when the run ends (a rebuild of a 10k-event file takes 150–250 ms in the Chromium 53
  simulation). A file with no Dialogue text to translate shows no Translate row, and a saved
  translation of it shows the source instead, with no translation entry in the menu.
- Diagnostics (no subtitle text): `subtitle.translate.start` (target, lines, batches, remaining,
  resume; for ASS also `format=ass` and the `skipped` events), and once per run that
  wasn't stopped either `subtitle.translate.done` or `subtitle.translate.incomplete` (reason `lines_kept`,
  `unusable_reply`, or the failure; failed batches; done/kept/cached/requested/total lines and
  batches; `tags_dropped`, the cues or ASS lines that lost their inner styling); `subtitle.translate.restore` (`restored`, `ai_off`, or `locked`, then `nothing_to_translate` when a restored ASS source has no text to translate) once per opening of an item, a reload such
  as a quality change included.
  Request failures also log `llm.request.failed` (feature, reason, status, and a hint from a fixed
  set where one applies, e.g. `hint=output-cap` for a reply cut off at the output cap).

**Context size.** **Test connection** reads the model's context window where the server reports
one on `/models`, in this order: `meta.n_ctx`, `max_model_len`, `loaded_context_length`,
`context_length`, `context_window`, `max_context_length`, `max_input_tokens`,
`model_info.context_window`, `top_provider.context_length`, `inputTokenLimit`; else the per-slot
`n_ctx` from `/props`; else the training maximum `meta.n_ctx_train`. It also reads the model's
output cap (`max_output_tokens`, `outputTokenLimit`, `max_completion_tokens`, `max_tokens`,
`model_info.max_output_tokens`, `top_provider.max_completion_tokens`), which lowers every request's
`max_tokens`. A server that doesn't report its output cap but refuses a budget over it ("must be
<= N", "[1, N]", "at most N", "between 1 and N", "cannot exceed N", "to N (exclusive)", a
validation error's `ctx.le` for the field; only right after the output field, and never below 64)
teaches it: the request goes once more within it, the cap is saved with the capabilities at once,
so requests waiting in line already go within it (`llm.output.capped`), and the batch jobs and
translations size their batches so a reply fits it. A reply of a batch still cut off at the cap fails as
too long without lowering Context size, so the batch goes again in smaller parts. Any reply that
stops at its token budget is never kept in the cache; subtitle and program translation use no
part of it (a batch of several goes again in halves), and a single item counts as an unusable
reply, not a setup problem: the run goes on, and the batch jobs skip that one item. Detection's probe
learns a cap below its 1000-token budget the same way. Many hosted services report neither. The setting snaps to
the largest preset that fits (the smallest, 2048, when none does): it is always lowered to fit, but
raised only from the default or from a size an earlier test set (saved as `detectedContextTokens`),
so a smaller size the user picked stays. `llm.context.detected` logs the source and size.
The default is 16000, and 8192 for a LAN or loopback server that reports no context, since some
local servers cut a longer prompt short instead of refusing it; the form's default follows the
address typed until a size is picked or a test reports one, and a size learned from a server (a
test, or an overflow) is dropped for the default when the server or model changes, on the TV or
from the phone; a size the user picked stays. Saved sizes clamp to 2048–128000, the presets'
range. A prompt the server refuses as too long for its context (or for a per-request token cap)
lowers the setting to the size the error names, or halves the size the request was planned with,
once for requests sent together (`llm.context.lowered`); the batch jobs, program translation, and
subtitle translation then send that batch again in smaller parts, and size the batches they
haven't sent yet for the new size so those don't overflow first; a single item fails.
Subtitle batches hold at most 40 lines; a run started after the setting dropped plans its
unfinished batches again for the new size.
The background batch jobs (AI program genres, parental suggestions) send at most 200 items a
batch at 16000 and more in step with a larger context, as long as a reply covering every item
fits 8192 tokens: up to 580 titles for genres and 338 groups for parental suggestions at 128000
(1000 titles: 5 requests at 16000, 2 at 128000).


**AI server compatibility** (`src/services/llm/`). The base URL is used as entered, without
trailing slashes or a pasted `/chat/completions` (on the TV, the phone page, and phone setup);
no path such as `/v1` is added. Requests always carry an output budget
(`max_tokens`, or `max_completion_tokens` once a 400 names it) and no sampling parameters. The
first request for a server, model, and key runs two probe ladders, saved with the settings and
reused for 7 days (`llm.capability.detected`):

- **Thinking control.** `reasoning_effort` steps `none` → `minimal` → `low` → left out on a
  400/422 that names it or no field at all, or on a server error that names reasoning, effort, or
  thinking (a chat template that throws). LAN and loopback servers also get
  `chat_template_kwargs: {enable_thinking: false}`, dropped on an error that names it. Whether the
  model still thought is logged (`still_thinking`), not acted on.
- **Structured output.** `json_schema` with `strict: true` (every schema lists every property as
  required and forbids extra ones) → `json_object` (with a prompt that says JSON) → prompt-only,
  on a 400/422 or a reply that isn't valid JSON for the schema.

A saved rung the server later refuses steps down once and is saved (`llm.capability.stepped`).
Replies keep only `content` (only its `text` parts when it is a list); reasoning fields and
`<think>` blocks, also an unclosed one or a lone `</think>`, are dropped. An empty reply cut off by
the budget goes once more with twice the budget (`llm.reply.truncated`). Errors are classified from
the body in any common shape (a list of errors, `error` as an object or a string, `message`,
`detail` and a validation error's `detail[].msg` and `loc`, `code`, `type`, `param`,
`metadata.error_type`), and only the classification is kept; sizes are read only from the
human-written text, never from codes or statuses: a bad key (401, 400 naming the key,
`authentication_error`); a 403 for a model the account may not use, a region the service doesn't
serve, or a missing model (setup problems); a spent quota (402, quota or billing codes, money
wording such as balance or credit, per-day limits) that fails background work at once for 30 s
and shows the daily-limit message, while a foreground action may still try; a throttle (other
429s, a 5xx with code 429, throttle wording; per-minute wording wins over quota words, and a named
wait or throttle wording wins over a bare "quota") that waits for `Retry-After`,
`retry-after-ms`, a `retryDelay` or "retry in" in the body, or the reset of the
`x-ratelimit-*` limit that ran out, else backs off 2 s, 4 s, 8 s, 16 s with jitter, up to four
retries (`llm.request.retry`, with the reason); a wait over a minute fails the request and, until
it ends, every new request for that server, model, and key at once (`llm.queue.rejected`), and
one over an hour counts as a spent quota. A spent quota's refusal also covers only that server,
model, and key, so another key goes on.
A response that leaves `x-ratelimit-remaining-requests` at 0 with a reset within a minute pauses
the queue until it. Overloaded servers (502/503/529, also when a gateway's page mentions a
timeout) retry like a throttle; dropped connections and other server errors retry twice, except a
LAN server's bare 500 during detection, which is a ladder step. Each try takes its own queue slot,
so a backoff holds no slot another request could use (the retry then goes ahead of later requests
of its priority). Test connection's probes retry at most once and only after a wait of 10 s or
less, and fail at once while the server's queue is paused longer; a feature's own detection waits
like any request. `/props` gives up after 5 s. A
timeout (504 or the app's own) is not sent again, since it already held the server's slot. A
caller that stops during a wait gets no retry, even for a request it lets finish. A
content-policy block is never retried: the batch jobs and subtitle translation skip that batch.

## Subtitle offset (sync)

The same per-stream offset (positive = later, step 0.25 s, range ±60 s; remembered under
`vod:<account>:<kind>:<itemId>`) applies to VOD:

- **Sidecar SRT/WebVTT** cues are owned by `VodSubtitles`, so `setOffset(s)` bakes the
  offset into the reusable renderer's loaded cues and shifts existing ones.
- **ASS/SSA** uses `assjs`'s `ass.delay = s` (remembered so a later `show()` re-applies it).
- **In-container native tracks** are foreign (the demux owns the cues); they are shifted
  best-effort by `shiftForeignTrack` (idempotent, base-time cache) — if the platform
  rejects cue-time mutation the cues simply stay unshifted.
