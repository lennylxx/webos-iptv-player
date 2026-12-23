# Player benchmarks

Use Node.js 22.18 or later and the project's Playwright Chromium. Run from the
repository root. `bench` runs TypeScript directly. Only the code injected into
the player needs a browser bundle.

```sh
npm run bench -- list
npm run bench -- check footprint
npm run bench -- run all
npm run bench -- compare all
```

The default is `core` on desktop. Add `--tv` to use the configured development
TV. **Read [TV setup and recovery](#tv-setup-and-recovery) before a device run.**

## Run selected scenes

`list <suite>` shows its scene names. Use `--scene` with one name or a
comma-separated list. The same selections work on desktop and TV.

```sh
npm run bench -- list core
npm run bench -- run core --scene timeline --tv
npm run bench -- run core --scene parental.vod
npm run bench -- run interactive --scene searchCold --network 50mbps
npm run bench -- run render --scene live,sidebar
npm run bench -- run logos --scene schedule,timeline
npm run bench -- run footprint --scene xmltv
npm run bench -- run catalog --scene renewals
npm run bench -- run after-leave --scene guide
npm run bench -- run large-playlist --scene filtered
npm run bench -- run memory-growth --scene account-m
npm run bench -- run cache-writes --scene combined-xs
```

`navigation` runs the linked navigation sequence without Timeline.
`parental.live` and `parental.vod` isolate one source. Required setup
still runs, including warm cache seeding and the ordered write sequence
for each selected account. `--network` selects interactive links only.

Scene reports go under `test-output/benchmarks/scenes/`, separate from
full reports. Use the same flags with `check` or `compare` for `core`,
`interactive`, `logos`, `after-leave`, `memory-growth` and `cache-writes`. Only
compare network/flow pairs present in the reference. A focused run may
have different warm-up costs. `render`, `catalog`, `footprint` and
`large-playlist` scene selections are run-only, as is `core`'s functional
`pointer` check. Never combine `--scene`
with `all`, `update`, `--case`, `--phases` or `--input`.

## Actions

| Action | Collects data | Reads saved results | Changes the baseline |
| --- | --- | --- | --- |
| `run` | Yes | No | No |
| `check` | Yes | No | No; fails on regression |
| `compare` | No | Yes | No; fails on regression |
| `update` | Yes, unless given `--input` | With `--input` | Yes |

`compare` never launches a browser or connects to a TV. `update all` builds a
candidate in the baseline directory. It replaces the reference only after all
selected suites finish and the candidate can be read back. Use `check` before
updating a reference: `update` records the measurements, not a verdict.

If the desktop render pass cannot get a quiet host, the preceding results
remain in `test-output/benchmarks/desktop-render-checkpoint.json`. Once the
host is quiet, use `npm run bench -- update all --resume` to repeat only
rendering. A change to the production build or the reference invalidates the
checkpoint. The reference is still replaced only after rendering succeeds.

## What runs

Desktop and TV share the same workloads, metric definitions and thresholds.
Compare each target to its own reference: a throttled browser and a native
TV do not have the same timing or process overhead.

| Suite | Output | Workload |
| --- | --- | --- |
| `core` | Report | 50,000 items; startup, navigation, guide including Timeline, search, parental controls, parsers, cold load and memory |
| `footprint` | Report | 200,000 live channels, 10,000 programs, parser allocations and poster requests |
| `large-playlist` | Print | 400,000 entries, filtered load and automatic refreshes |
| `after-leave` | Report | Memory remaining after the phone, catalog, search and guide scenarios |
| `memory-growth` | Report | Heap, renderer RSS and search latency at increasing provider sizes |
| `cache-writes` | Report | IndexedDB writes on cold, warm, unchanged, renewed and changed launches |
| `interactive` | Report | First usable input across cold and warm launches and network profiles |
| `catalog` | Report | Paging, retention and category renewals |
| `logos` | Report | Scrolling and logo loading in Live, the player sidebar and both Guide layouts |
| `render` | Report | CPU and frame costs across eight scenes, three to five rounds of 60 keys per scene at 150 ms intervals |

`all` runs every supported independent suite. `core` already includes
`footprint`, `large-playlist` and `after-leave`, so they do not run twice.
Print-only shortcuts accept `run`; use `core` to gate their metrics.
Run one collection at a time. Desktop builds share `dist/` and render timing
is sensitive to other CPU work. A full run builds the preview once, starts a
fresh server for each suite and builds the production bundle for rendering.

Desktop suites use the default OS scheduling policy. Before each suite a
separate Chromium page times the same computation at native speed and at
the requested CPU rate. A busy preflight can wait up to five seconds
for the build and browser startup to settle. The report records the median times, requested
rate, platform, architecture and system-wide idle fractions before and
during collection. The calibration page closes before the workload starts.

`run` keeps the raw measurements. `check`, `compare` and baseline updates
reject a busy host (below 65% idle before or 60% during collection) or a
measured slowdown more than 15% off target. Comparisons also reject a
platform, architecture or rate mismatch, a pre-run load difference over
10 percentage points, or a calibration time change over 15%. These checks
are independent of product tolerances. A desktop environment error is
not a product regression. Close competing CPU workloads and remeasure.
Two historical reports without calibration can still be compared with
each other, but not with calibrated runs. TV measurements are unchanged.

The phone leave test advances only the unique pending search-session expiry
after sampling the held heap. Ambiguous timers keep the full wait. Playlist
refresh can leave its settle window early only after the cache write, index
prewarm, persistence and idle worker exit are confirmed. Neither shortcut
changes the performance clock, real network transfers or garbage collection.

```sh
npm run bench -- run large-playlist
npm run bench -- check memory-growth --case account-l
npm run bench -- check cache-writes --case combined-xs,account-l
npm run bench -- run render --against reference/dist
npm run bench -- compare memory-growth --input run1.json --input run2.json
```

Use `list` for the default growth and write cases. `--case all` selects the
scale sweep, not the separate `account-s`, `account-m` and `account-l` cases.
For a multi-run profile reference, save each complete report before the next
run and pass the files to `update` with repeated `--input` options. A subset
updates just its labels. `compare all` requires the complete default selection.

## Interactive sampling

By default the four cold flows run on both network profiles. Warm flows
start on the unthrottled link. A flow that checks account metadata also
runs on the other link; a flow requesting only the tiny images does not.
A playlist or catalog download invalidates the cached shortcut. Set
`BENCHMARK_INTERACTIVE_NETWORKS=unthrottled,50mbps` to exercise all 14
combinations explicitly, including both warm links.

For `run` and `update`, each combination gets three runs, extended to five
if any available gated metric spans more than half the usual regression
allowance. For `check`, the runner can stop after three or four runs if
each metric has three observations on one side of its limit. Further
samples cannot change the five-run median's pass/fail decision. The measured
key sequence and quiet window never shrink. `BENCHMARK_INTERACTIVE_RUNS=5`
forces a fixed count. The raw report keeps the actual samples. `compare`
checks their medians and repeats the decision with the current reference
and tolerance. If the result is inconclusive, rerun the affected flow
with `BENCHMARK_INTERACTIVE_RUNS=5`.

Cold flows with the same account, network and round share the separate
app-start measurement. Warm flows launch twice, measuring the first app key
before the full pass forces garbage collection. A seed can finish
early after cache commits and worker completion are confirmed. The second
launch reuses that seed only when IndexedDB stayed unchanged; the runner
restores web storage before launching. Otherwise it seeds again and rejects
the pair if cache or index coverage differs or cannot be verified.

## Render sampling

Each scene runs twice with the same keys and focus path. The first pass
measures CPU without tracing. The second collects the trace, so tracing
overhead does not inflate CPU time per key.

For a single build the runner stops a scene after three or four rounds
only if the possible five-round medians are tightly bounded for every
available metric. `check` and `compare` require the same verdict across
the possible medians of both the reference and the candidate. If either
side makes the result inconclusive, remeasure it with `RENDER_ROUNDS=5`.
Raw reports keep the actual round counts and the samples for
stopped scenes. Use `RENDER_ROUNDS=5` to force five rounds. Paired builds
always use fixed counts.

## TV setup and recovery

Use a development installation on the same LAN. The runner checks the
installed app against the local build. A desktop preview rebuilds `dist/`;
build the production version again before switching to TV. Keep the app
open and turn off auto-play and Live preview before measuring rendering.
The render rounds use a local playlist and silent audio, not the
installed account's channels. No second package is needed.

```sh
export TV_DEVICE=lab
./build.sh --install "$TV_DEVICE"
npm run bench -- run core --tv --phases hover,core,pointer
npm run bench -- check all --tv
```

Without `TV_DEVICE`, the CLI uses the configured default or the only device.
An unknown name is an error. The name and endpoint must stay fixed for the
run. `--phases` limits `run core` or `check core` on either target; partial reports cannot
replace a baseline. `BENCHMARK_SERVER_HOST` and `BENCHMARK_SERVER_PORT` select
the address the TV uses to reach the fixture server when automatic routing
does not work.

The runner stops the page before replacing fixture data, keeps a recovery
marker and restores the original state before publishing results. Reminders,
channel state, watch history and playback progress are isolated from the
synthetic account. A large
fixture can evict disposable caches. If a device run is interrupted, keep the
same device selected and recover before starting another run:

```sh
npm run bench -- cleanup --tv
```

Do not clear application storage to remove a pending backup. If cleanup
fails, resolve the connection or storage error and retry cleanup.

## Reading results

Raw reports and samples live under `test-output/benchmarks/`. Desktop and TV
use `baseline.json` and `tv-baseline.json` respectively. Format **v2** is
required. Recollect old data instead of relabeling it. The references keep
gated measurements, diagnostic values and workload dimensions, not raw distributions. The
browser and device are recorded once when shared by all profiles.

`REGRESSION` fails `check` and `compare`. Gates include cached startup,
cold loading, group startup, raw parsing, interaction latency, peak and
retained JS heap, and search latency. Startup times use the larger of 15%
and 100 ms; heap measurements normally use the larger of 15% and 8 MiB.
`groups.startupMs` ends when the grouped playlist is ready. `groups.totalMs`
also includes the navigation samples and is diagnostic only.

`WARNING` flags a diagnostic change without failing the comparison. These
include time to settle, cumulative long tasks, DOM and worker counts,
intermediate phase timings and RSS. Unchanged diagnostics stay out of the
console table. On both targets, `memory-growth` gates peak and retained JS
heap, heap including backing storage, renderer RSS, and the times to the
first search candidate and all results. Lifetime high-water marks are
diagnostic only.
Raw samples, event timelines and fixture setup costs stay in the reports.

In raw Core reports, `epg.openingLongTasks` separates each task's full
duration from its overlap with Guide opening. A negative start offset
means the task began before the Guide key. The gate still uses the full
duration. In growth reports, `firstCandidateTiming` splits the first
result latency into time from typing to observing a matching DOM row
and the wait for the next frame. Neither breakdown changes the gates.

Most metrics allow 15% or an absolute floor, whichever is larger. Floors
include 3 ms for handlers, 17 ms for frame timings and 100 ms for interactive
timings. The 250 MiB TV memory budget is diagnostic, not a regression gate.
The footprint suite uses three-run medians and separate thresholds:

| Measurement | Allowed increase |
| --- | ---: |
| Page retained heap | 1.25 MiB |
| Search worker retained heap | 5% |
| M3U and XMLTV cumulative allocations | 10% each |
| Largest catalog or search poster request | 0 px |

Both targets collect garbage before sampling and report JS heap separately
from heap including backing storage. An unavailable optional measurement
is `null` and listed in `unsupported`, not zero. For example, native runs
do not project worker timing to a simulated CPU. Parser measurements include
collected objects and describe allocation volume, not peak RSS. An unsupported
debugger fails the allocation probe before TV fixture setup.

## Adding a benchmark

Register a standalone workload in `cli/registry.ts` or a phase in `core`.
Keep measurement order and assertions in `suites/`, data in `fixtures/`,
browser code in `probes/` and calculations in `metrics/`. Platform adapters
provide the browser, device lifecycle and optional capabilities. The TV
connector is not a place for test logic. Put comparison paths and tolerances
in `baseline/`, and add colocated tests for the new behavior.

```sh
npm run typecheck:all
npm test -- benchmarks
```
