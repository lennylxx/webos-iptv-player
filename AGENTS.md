# AGENTS.md

IPTV player for LG webOS TVs. Vanilla TypeScript (no UI framework), bundled
with esbuild and packaged as a webOS `.ipk`. A separate bundled webOS JS
service (`bundled-service/`) provides LAN M3U uploads over Luna + HTTP. App
id `com.lennylxx.iptv`; targets webOS 4+ (Chromium 53).

## Skills

Procedural workflows live in `.agents/skills/` (open Agent Skills format;
`.claude/skills` is a symlink to it). Load the matching skill before acting:

| Skill | Use when |
| --- | --- |
| `feature-review` | A feature is implemented and its tests pass — run it unasked. |
| `commit` | The user asks to commit. |
| `ui-design` | Building or restyling a view, overlay, or component, or reviewing a UI change. |
| `ui-copy` | Adding or changing any user-visible string, naming a feature, or translating. |
| `legacy-engine` | Adding browser APIs/polyfills, editing CSS layout or `css/legacy-*.css`, writing or debugging E2E tests. |
| `webos-device` | Installing on a TV, or debugging what only reproduces on device. |
| `user-choice` | Asking the user to pick, approve, or confirm anything. |

## Key rules

- Modern *APIs* silently break webOS 4. `npm run lint` and the build gate
  must pass; never change the esbuild `chrome53` target without reason.
- Render with `morph()` + the `html` template — never `innerHTML =`.
  Interpolate untrusted M3U/XMLTV text only through `html`. The one
  exception is the Timeline view (`guide-timeline-view.ts`): inside its
  `data-morph-preserve` surface it keeps pooled nodes and writes
  `Text.data`, classes, and transforms directly for TV performance. Its
  one-time DOM still comes from `html`, and untrusted text reaches it
  only through `Text.data`.
- Every bug fix ships with a regression test that fails without the fix.
- Add a `tv.sh diag` event only when a bug report could not show the
  failure without it; no event beats a noisy one.
- Tests and docs use synthetic identifiers only.
- Never hand-edit the version in `appinfo.json` (it syncs from
  `package.json`), and never hand-edit the generated
  `css/legacy-webos-base.css`.
- CSS: never put a modern selector (e.g. `:focus-within`) in the same rule
  as a legacy one — Chromium 53 drops the whole rule (stylelint
  `iptv/no-mixed-legacy-selector` enforces it). Every legacy fallback
  sits under a top-level `@supports not (...)` or an `html.q-*` class
  that `src/engine-quirks.ts` measures at boot; every polyfill is
  feature-detected.
- Chromium 53 treats a `scrollIntoView` options object as `true`;
  `src/polyfills.ts` fixes it, so never bypass or reimplement that call.
- Only the surface that owns the keys shows a focus ring. Every surface
  owns its focus through a scope on the `Focus` owner stack
  (`src/navigation/focus-scope.ts`): the scope tracks its focused
  `data-key`, and only the owner scope paints its ring, by key, after
  every key, pointer move, push/pop, and `morph()`, so a re-render or a
  virtualized list never loses it. A new modal or overlay registers a
  scope at the right `Tier`, which both routes keys and picks the ring: a
  prompt pushes itself while shown (as `ConfirmationPrompt` does). Its id,
  and the modes of a scope that shows different surfaces by turns, go in
  `src/navigation/scope-ids.ts`; the `ui-design` skill covers the sweep
  and fuzz coverage each then needs. A
  pushed modal keeps the pointer's hover outside it from the surfaces below.
  A `SpatialNav` only picks and hands its pick to its scope; it never
  paints. ESLint keeps the class behind
  `setRing()`/`ringsIn()`; the only `focus/*` disable is the player OSD's
  activity listener. Every E2E test fails when a key press
  leaves two rings on screen. Hover never moves the keys, except that
  the tab bar releases them to hovered
  content; after a pointer tab click, `FocusRing.defer()` keeps the
  content's ring hidden and the first key only shows it.
- `bundled-service/` runs on Node.js 0.12.2: ES5/CommonJS, newer Node APIs
  via `compat.ts`, and `npm run service:smoke` after any change. Read
  `bundled-service/AGENTS.md` before changing the service or its Luna/HTTP
  contract (`setup-client.ts`, `upload-client.ts`, reminder delivery).
- After installing on a TV, cold-restart the app (`build.sh --install`);
  a plain relaunch keeps running the old bundle.
- Commit only when asked, and only through the `commit` skill.

## Commands

```bash
npm install                    # setup
npm run typecheck              # tsc --noEmit (strict)
npm run typecheck:tests        # unit, service, E2E tests (tsconfig.test.json)
npm run typecheck:all          # app + tests + service + benchmarks typecheck
npm run lint                   # stylelint + eslint Chromium 53 compat gate
npm run build                  # typecheck + esbuild bundle into dist/
npm run preview                # build + serve dist/ at http://localhost:3000
npm test                       # vitest run (unit/integration)
npm run test:watch             # vitest watch
npm run test:e2e               # Playwright, 2 projects (see legacy-engine)
npm run test:all               # typecheck + lint + unit + e2e
npm run screenshots            # regenerate README screenshots
npm run service:smoke          # bundled service on real Node.js 0.12.2
npm run service:smoke:matrix   # webOS 4-26 Node runtime matrix
./build.sh [--install [device]]  # package the IPK (see webos-device)
```

Run a single test by file or name:

```bash
npx vitest run src/parsers/m3u-parser.test.ts
npx vitest run -t "parses catchup-source"
```

There is no Prettier/autoformatter, but ESLint + stylelint (`npm run lint`)
and `tsc` strictness are real gates.

## CI

`.github/workflows/build.yml` runs a `check` job (`typecheck:all` —
app, `tests`, `service`, **and** `benchmarks`; `npm run lint` and the
compat gate; `vitest run`) in parallel with sharded Playwright `e2e`
jobs (main shards plus separate shards for the slow `@sweep` navigation
sweeps); once both pass, `package` runs the esbuild bundle,
`service:smoke:matrix`, and packages the IPK. Pushes/PRs to `main`
build; tagged `v*` pushes publish a GitHub release with the `.ipk`.

## Versioning

`package.json` `version` is the **single source of truth**.
`esbuild.config.mjs` syncs it into `appinfo.json` and the `__APP_VERSION__`
build constant; `scripts/sync-version.mjs` runs on `npm version`.

## Architecture

- **Entry `src/app.ts`** — the `App` class instantiates the top-level
  components, owns a `viewStack`, and routes remote-control input.
  `KeyHandler` (`src/navigation/key-handler.ts`) maps key codes
  (`CONFIG.KEYS`) to a small `Action` union (`up`/`down`/`select`/`red`/… in
  `src/types.ts`); `App.handleKey` dispatches to the active view's
  `handleAction`.
- **Views** are plain `<div>`s in `index.html` (`channels`, `player`, `epg`,
  `settings`, `loading`, plus the Xtream `movies`/`series` catalogs and
  `search`) toggled with `show`/`hide` from `src/utils/dom.ts`.
- **Sections & Xtream catalog** — a persistent `TabBar`
  (`src/components/tab-bar.ts`) docks the **Live / Guide / Movies / Series /
  Settings / Search** sections and hosts the multi-account avatar switcher
  (`account-switcher.ts`); `App` owns section switching. Movies/Series
  (`movies.ts`, `series.ts`) share the browse/grid/detail machinery in
  `CatalogView` (`catalog-view.ts`) over the per-account `xtream-catalog`
  cache, with a **Continue Watching** resume rail. `search.ts` ranks
  channels, programs, movies, and series in one view. Movies/Series require
  an Xtream account; M3U-only setups see Live/Guide/Settings/Search.
- **Components** (`src/components/`) own a DOM subtree and re-render through
  `morph()` (`src/utils/morph.ts`), a keyed in-place reconciler fed by the
  `html` tagged template. Reused nodes keep listeners, focus, and scroll, so
  list items carry a stable `data-key`, and so does any sibling that comes
  and goes beside a scroller: unkeyed nodes pair in order by tag, so an
  unkeyed sibling appearing would take the scroller's node. Build a `Safe` with `` html`…` `` and
  pass it to `morph`; bind listeners once (delegated), not per render.
  `Player` delegates media loading and desktop hls.js/mpegts.js/Shaka access
  to `PlayerPipeline` (`player-pipeline.ts`) and audio/subtitle state to
  `PlayerTracks` (`player-tracks.ts`). A desktop MSE library owns its own
  tracks behind the `MseEngine` adapters in `src/components/mse/`
  (`isMseActive()`); on webOS everything plays natively, DASH included — see
  `docs/mpeg-dash.md`.
- **Services** (`src/services/`) expose facades such as `PlaylistService`,
  `EpgService`, `StorageService`, `SetupClient`, `UploadClient`, and
  `ReminderService`. `StorageService` keeps boot-critical configuration under
  `iptv_` localStorage keys and fronts durable user records from
  `idb-user-data`; `idb-cache` owns disposable IndexedDB data and
  `idb-database` owns the shared schema/transactions. A localStorage quota
  error evicts parsed-playlist and stream-MIME caches before retrying.
  `ReminderService` stores reminders, schedules an Activity Manager callback
  per reminder, and resolves a launch param back to a channel. Xtream access
  goes through `createXtreamClient` and the IndexedDB-backed `xtream-catalog`
  cache; `media-probe`, `hls-subtitles`, `vod-subtitles`, and
  `ass-subtitles` back the stream-info readout and subtitle rendering.
- **Navigation** (`src/navigation/`) — `SpatialNav` does geometric D-pad
  focus among `[data-focusable]` elements (grouped by
  `[data-nav-container]`); `KeyHandler` also wires pointer/Magic Remote and
  desktop mouse/wheel input. `Focus` scopes (`focus-scope.ts`) own the
  keys and paint the owner's ring by `data-key`, repainting it after every
  `morph()`; `FocusRing` (`focus-ring.ts`) shows only the owner's ring and
  marks the owner root `data-ring-owner` and `data-focus-scope` and
  the hover target `data-ring-hover`, which the E2E ring audit reads.
  `InputMode` (`input-mode.ts`) is the keys/pointer mode, written only
  by `KeyHandler`.
- **Parsers** (`src/parsers/`) — `parseM3U` / `parseXMLTV` are pure
  functions; keep them tolerant of messy real-world feeds.
- **Config** (`src/config.ts`) — `CONFIG` holds key codes, refresh
  intervals, and player/EPG/storage constants. Prefer it over magic numbers.
- **Bundled service** (`bundled-service/`) — Node.js 0.12.2 CommonJS service
  `com.lennylxx.iptv.service` for LAN setup/uploads, the phone remote
  relay (`src/services/companion/` in the app), dev-mode reminder
  alerts, the Luna path's header-carrying manifest fetch, the Local
  proxy that plays header channels over loopback, and the TV's per-app
  aspect ratio, which settingsservice denies the app itself. See
  `bundled-service/AGENTS.md` and `docs/http-header-playback.md`.
- **Shared** (`shared/`) — the contracts and helpers that at least two of
  the app, the bundled service, and the phone page use: routes, setup,
  upload, reminder, aspect ratio, phone remote, and volume messages, plus
  the locale table and AI server URLs. A file there imports only its
  siblings and stays ES5; the service compiles it through the
  `bundled-service/src/shared` symlink. Import from it rather than
  redeclaring a wire type, route, or method name.

## Conventions

- **Build-time constants** `__APP_VERSION__`, `__APP_ID__`, `__SERVICE_ID__`
  are injected via esbuild `define`. Keep all three in lockstep across
  `esbuild.config.mjs`, `vitest.config.ts`, `e2e/build-defines.ts`, and
  `src/globals.d.ts`.
- **XSS safety.** Channel names, program titles, group titles, and logo URLs
  come from untrusted M3U/XMLTV. Always interpolate them through `html`
  (auto-escapes); wrap only genuinely trusted markup in `raw(...)`. A URL in
  a CSS `url('…')` also goes through `cssUrl()`: the escaper's entities are
  decoded before CSS parses the string. E2E tests guard this.
- **AI calls send plain text.** Requests to the model (`src/services/llm/`)
  carry only the words to transform (subtitle lines, titles, descriptions,
  names), never markup or file formats; the app splits and rebuilds any
  format itself. Treat replies as untrusted plain text: validate them
  strictly (numbered lines, a JSON schema with allowed values) and fall
  back to the original or a simplified result on any mismatch. Inline
  markers, such as ASS translation's mid-line style tags, are allowed only
  where a mismatch falls back safely.
- **TS strictness.** `strict`, `noUnusedLocals`, `noUnusedParameters`,
  `noImplicitReturns` are on — unused symbols fail `typecheck`/CI.
- **Tests** are colocated as `*.test.ts`. Vitest defaults to `node`;
  DOM tests opt in with `// @vitest-environment jsdom` as the **first line**.
  Type a bare `vi.fn()` with its signature (`vi.fn<Options['onSelect']>()`).
- **Synthetic identifiers only — in tests _and_ `docs/`.** No real channel
  names, brands, domains, URLs, audio-track names, or locale-specific
  language codes, in fixtures, log samples, or doc examples. Use
  `http://host/a`, `ch1`/`ch2`, `Track 1/2/3`, `l1`/`l2` (existing
  Alpha/Bravo/Charlie are fine).
- **Logging** uses `createLogger('Tag')` (`src/utils/logger.ts`), giving
  `[Tag]`-prefixed output. Prefer it over bare `console`.
- **Comments** are sparse — a one-line `//` only for a non-obvious *why*. No
  JSDoc that restates a name. Match the surrounding file's density.
- **American English** in new code, comments, tests, docs, and English UI
  copy (`color`, `behavior`, `canceled`). A technical term keeps its
  standard form: API, protocol, and spec names and existing identifiers
  stay as written.

## webOS platform gotchas

- **No exotic Unicode *symbols* in UI text.** The TV's `LG Smart UI` font
  covers whole scripts (Latin/Cyrillic/Greek/Korean, with `LG_Display` for the
  rest), but uncommon *symbols* (e.g. `↺`) render as a blank box. Use an
  **inline SVG** (`fill: currentColor`), as the EPG replay indicator does.
- **Audio tracks switch via `audioTracks[i].enabled`.** The list holds one
  entry **per distinct `LANGUAGE`** with empty `label`/`language`, so names
  come from parsing the master `EXT-X-MEDIA`. **Don't** call
  `com.webos.media/selectTrack` directly: it decode-errors on a track the
  pipeline didn't demux. See `docs/audio-track-selection.md`
  (`src/utils/audio-tracks.ts`).
- **Subtitles switch via `textTracks[i].mode`** on webOS and
  `hls.subtitleTrack` in the preview. They're **off by default** (unless
  `FORCED=YES`); the choice, including *off*, is remembered per channel.
  On-device the app self-renders in-manifest WebVTT into a Blink `TextTrack`,
  so `::cue` styling applies; CEA-608/708 and TTML/IMSC ride the native
  compositor via Luna `setSubtitleEnable`. See `docs/hls-subtitles.md`; VOD
  subtitles (native, SRT/WebVTT, ASS/SSA) are in `docs/vod-subtitles.md`.
- **Magic Remote OK fires a normal `click`** — the full trusted pointer/mouse
  sequence, with `click.target` the topmost element, even over the native
  video plane ([LG guide](https://webostv.developer.lge.com/develop/guides/magic-remote)).
  Drive pointer activation from a `click` listener local to the component,
  not `mouseup`. Components that self-activate mark their root
  `data-self-activate` so the global click handler in `key-handler.ts`
  doesn't double-fire `select`.

## Workflow

- Prefer small, surgical changes that fit the existing architecture over a
  new state container, UI framework, or ad hoc pattern.
- When changing UI behavior, preserve the remote-control and desktop-preview
  experience; keep key handling, focus navigation, and view transitions
  consistent with the `App`/`KeyHandler`/component flow.
- When changing parsers, services, or bundled-service messaging, add or
  update the colocated tests for the touched module.
- **Every bug fix ships with a regression test** — whether the bug came from
  a review, the user, or anywhere else. Add the narrowest test that covers
  it (unit where possible, E2E for UI or focus behavior), and confirm it
  fails without the fix and passes with it.
- **Add `tv.sh diag` events only where a bug report needs them.** Log a
  state the report could not otherwise reveal: a failure or its reason, a
  fallback taken, a detected engine capability, or a decision the code
  made (mode, outcome, count). Don't log routine UI activity (show/hide,
  focus moves, key presses already in the input timeline) or a success
  that later events imply; a fix that leaves no failure state to observe
  needs no event. Log once per occurrence that matters, never per frame
  or per interaction. Use `createLogger` with `event=<area>.<what>` plus
  `key=value` fields (never URLs, credentials, or M3U/XMLTV text), and
  assert each event in a test.
- **Done** means `npm run typecheck`, `npm run typecheck:tests`,
  `npm run lint`, and the relevant tests pass. Then run the
  `feature-review` skill for any finished feature.
- **Git:** commit directly to `main`, only when asked, via the `commit`
  skill — scoped tests first, user-approved message, lines ≤ 72, no trailers.
