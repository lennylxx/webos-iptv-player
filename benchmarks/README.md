# Performance benchmark

The benchmark exercises the real bundled application in Playwright Chromium
with 50,000 channels, groups, programs, movies, series, categories, and episodes. It
uses IndexedDB and localStorage fixtures so network and fixture generation are
excluded from the measured view operations.
Playwright rebuilds the current database schema and seeds current-format
records directly, so schema upgrades are not measured.

## Render cost after the first frame

The render suite is separate from the large-library benchmark. It measures
work over a burst **including animation after the first changed frame**.
Use Node 22.18+ and Playwright Chromium, on an idle machine:

```sh
npm run benchmark:render
npm run benchmark:render:check
npm run benchmark:render:update
RENDER_ROUNDS=1 RENDER_KEYS=8 RENDER_SCENES=live,groups npm run benchmark:render
```

By default, each of `live`, `groups`, `settings`, `sidebar`,
`guideChannels`, `guidePrograms`, `menu` and `aspect` gets five rounds of
60 direction keys, 150 ms apart. Live crosses the virtual window; the
shorter lists reverse direction before the end. The player uses synthetic
silent audio, not a live decoder workload. A fixed date, local playlist
and guide, 1920x1080 viewport, and reduced animation mode keep the UI
comparable. No device or network service is needed.

To measure two revisions, build the older one in a clean worktree with
`npm run build`, then run this in the candidate worktree:

```sh
npm run benchmark:render -- --against ../reference/dist
```

This alternates the order of the two builds each round. Each pass uses a
fresh browser. Focus must move on every key and the complete logical focus
path must match across all passes. A changed bundle, lost trace or changed
process invalidates the run. Wait for two seconds at 65% idle before a pass;
samples with less than 60% host idle or key send **or dispatch** intervals
outside 150 ± 20 ms are retried within a ten-minute budget per pass.
The CPU pass records trusted keydowns in the page; the trace pass uses
renderer EventDispatch timestamps. There is no CPU throttling.

| Field | Meaning |
|---|---|
| `rendererCpuMsPerKey`, `gpuCpuMsPerKey` | Chromium process CPU deltas per key, measured **without** tracing. |
| `totalCpuMsPerKey` | Sum of those two costs per round, then median. Not hardware utilization, whole-tree CPU or input latency. |
| `drawFramesPerKey`, `rasterTasksPerKey` | Renderer draws and raster tasks per key, in a separate trace pass. |
| `paintAreaPerKey` | Visible invalidated layer pixels per key, summed across changed pictures and frames. Overlapping layers count separately. |
| `forcedLayoutMsPerKey` | Renderer main-thread CPU in script-nested Layout slices, excluding style recalculation. |
| `idleDrawFramesPerSecond` | Renderer draws during one quiet second after the entrance animation, before the first key. |

Each pass includes a one-second tail after the last key reaches the page.
A small layout and raster probe runs **after** the end mark. Its cost is
excluded; it distinguishes zero activity from an unavailable trace counter
(`null`). Results go under `test-output/benchmarks/`:
`render-latest.json`, per-build sample JSON and, for a comparison,
`render-comparison.md` and the reference report. `--against` reports
differences; `:check` instead gates against `benchmarks/baseline.json`'s
top-level `render` section. It rejects a mismatched profile, scene set,
focus path or missing previously measured counter. The allowance is the
larger of `BENCHMARK_TOLERANCE` (default 15%) and a noise floor: 1 ms CPU,
1 draw or raster task, 30,000 layer pixels, 0.25 ms synchronous layout, or
2 idle draws/s. Only full-length, all-scene runs with at least three rounds
can update the baseline. Use the same round count for subsequent checks.
The ordinary `benchmark:update` and `benchmark:tv:update` preserve `render`.
The first desktop reference used send timing only. Comparisons against it
warn about the timing difference; new reports record `timing: "dispatch"`.
The original Guide program column has no measured synchronous layout
counter, so that one metric remains informational until a new full update.

### TV render runs

Import a completed TV comparison offline. This never installs or launches
anything. Replace the input path with your saved report.

```sh
npm run benchmark:render:tv -- test-output/benchmarks/tv-render-raw.json
npm run benchmark:render:tv -- test-output/benchmarks/tv-render-raw.json --check
npm run benchmark:render:tv -- test-output/benchmarks/tv-render-raw.json --update
```

The TV baseline lives in `benchmarks/tv-baseline.json` under `render`.
Its own build hashes identify the measured packages independently of the
ordinary TV benchmark. Only compare the same device, list, channel and
animation settings. The five TV scenes are Live, groups, Settings, sidebar
and Guide. They use real inputs, CPU ticks and optional renderer frame
counts, not the desktop layer traces. CPU ticks are interpolated at the
burst boundaries. Only renderer CPU gates TV runs; shared GPU costs and
frame counts are diagnostic. `--check` requires a matching device and
workload fingerprint. The historical TV measurement in the repository
predates fingerprinting: it can be displayed but cannot pass a gate or
replace a verified baseline. Collect and `--update` a fresh pair first.
TV reports use the `tv-render-` output prefix.

**Device operation is separate and explicit.** The following commands
cold-start the app, navigate its existing lists and briefly play a channel
(which can affect history). Dry-run does not install. The second command
performs its own dry-run and then overwrites the installed Web app six
times, alternating both IPKs for three rounds, ending on the candidate
on success. Use a dedicated configured test device and two different JS
bundles. A failed run may leave the last installed version in place.

```sh
TV_DEVICE=lab npm run benchmark:tv -- --render --dry-run
TV_DEVICE=lab npm run benchmark:tv -- --render --install-pair base.ipk candidate.ipk
```

Both use `tv-runner.mjs`. `--render` is mutually exclusive with `--cleanup`,
`BENCHMARK_TV_SUITES` and the `_ONLY` modes. It never seeds or restores
the ordinary synthetic benchmark database. Output goes to
`test-output/benchmarks/tv-render-dry-run.json` or `tv-render-raw.json`;
`tv-latest.json` is left untouched. A dry run closes the app on completion
or failure if it started out stopped.

## Commands

```bash
npm run benchmark          # write test-output/benchmarks/latest.json
npm run benchmark:check    # run and compare with benchmarks/baseline.json
npm run benchmark:update   # run and intentionally replace the baseline
```

The default run uses four-times CPU throttling to make main-thread regressions
more visible on a development computer. The large-playlist memory phase runs
without CPU throttling and is compared only with the matching desktop or TV
baseline. The values can be overridden:

```bash
BENCHMARK_SCALE=50000 \
BENCHMARK_CPU_RATE=4 \
BENCHMARK_KEY_SAMPLES=30 \
BENCHMARK_QUERY_SAMPLES=5 \
npm run benchmark
```

`BENCHMARK_TOLERANCE` controls the comparison allowance and defaults to 15%.
`BENCHMARK_ABSOLUTE_TOLERANCE_MS` defaults to 3ms, preventing tiny navigation
metrics from failing on insignificant scheduler jitter. Frame metrics
(`*.frame.*`, `*FrameMs`, `*FrameGapMs`) move in whole frames, so
`BENCHMARK_FRAME_TOLERANCE_MS` (default 17ms) lets one missed frame pass.
The larger of the percentage and absolute allowances is used.
The comparator rejects mismatched scale, CPU rate, browser, schema version, or
sample counts instead of comparing incompatible reports.

The memory phase also streams a synthetic 400,000-entry Xtream playlist with
50,000 Live streams and a 128 MiB `get.php` response. Override its scale for a
quicker run:

```bash
BENCHMARK_LARGE_PLAYLIST_ENTRIES=10000 \
BENCHMARK_LARGE_PLAYLIST_LIVE=1200 \
BENCHMARK_LARGE_PLAYLIST_BYTES=4194304 \
npm run benchmark
```

`BENCHMARK_LARGE_PLAYLIST_CHUNK_DELAY_MS` optionally paces each 64 KiB chunk.
The desktop run uses a separate browser context; the TV runner serves the same
fixture over LAN. The phase then runs again as `memory.largePlaylistFiltered`
with an include Live-category filter keeping 30 of the 605 categories (about
5% of the Live streams). Both `readyMs` values are regression-gated, while
their RSS and heap measurements remain informational because allocator and
process lifetime effects vary between runs.

`memory.largePlaylistRefresh` loads the full large playlist once, then runs
the app's own automatic refresh `BENCHMARK_LARGE_PLAYLIST_REFRESH_ROUNDS`
times (default 4, at least 2) and records the page heap and renderer RSS
after each refresh and a forced GC. A script injected before the app loads
keeps every timer of an hour or more, so the runner fires the six-hour
playlist refresh timer at once instead of waiting; the guide's interval is
set to 24 hours so its timer stays out of the way, though each refresh still
refreshes the guide as it always does. A round ends once the refresher has
re-armed its six-hour timer, which it does only after the guide and views
caught up, and the playlist cache write has landed
(`event=playlist.cache.write.completed`), plus a 3 s settle for the Search
prewarm that write schedules, which logs nothing when it has nothing to build. The desktop and the TV run the same shim
and round loop (`runLargePlaylistRefreshBenchmark`).

Two heap metrics are regression-gated with the 8 MiB heap allowance:
`firstRefreshHeapDeltaMiB`, from the loaded list to the first refresh, catches
a refresh that keeps the list it replaced once; `heapGrowthMiB`, from the
first refresh to the last, catches one that keeps a list every round, tens of
MiB a round. `compare.mjs` refuses to gate them against a baseline measured
over other rounds, entry counts, or playlist size. `peakHeapMiB`, `peakRssMiB`, and
the per-round RSS are informational.

### Memory after leaving a view

`memory.afterLeave` checks that a view lets go of what it loaded once the
user is back on Live. It runs on the fixture installed again, after the
large-playlist phases. Each scenario waits on Live until no app Worker
runs, forces a GC in the page and in every Worker, and samples the page
heap, the summed Worker heaps, and the number of Workers running; then it
does its work, samples again with the view still shown (`*HeldMiB`,
informational), leaves to Live as a user does, waits, and samples a third
time. The Workers are read over CDP by `worker-observer.mjs`, without
profiling them. Each step first presses a key mapped to no action, so the
app is in key mode and ignores hovers from a pointer an earlier suite left
resting over the page, which would otherwise take the ring from an item
the step clicks.

| Scenario | Work, then the way back to Live | What would stay without the fix |
|---|---|---|
| `phone` | The phone remote's search for a channel, a movie, and a series, through the same command queue and reply route the bundled service gives the phone; the phone then goes idle, and the sample waits out the 30 s its search session lingers | The movie and series catalogs and their name indexes on the page, which phone search no longer loads there |
| `catalogs` | Movies' largest category grid, scrolled 40 rows, then Series' grid and the detail of a title with 50,000 episodes; Live's tab | Every category list, sorted and filtered copy, the browse, grid, and detail DOM, and the title's episodes |
| `search` | Search for programmes, movies, series, and channels, with the stored whole-catalog records made older than the cache index says, so the Worker cannot read them and Search loads both catalogs onto the page; then a channel from the results plays, Red opens the guide, and Back goes to Live | Search's session and its Worker with the index, which playback and the guide used to keep, and the page's copy of the catalogs |
| `guide` | A guide of its own for the first 2,000 channels, 72 half-hour programmes each, under a 60-minute source offset, in the Timeline layout; Channel Down pages through all 2,000 rows; Back | A time index and a shifted copy of the programmes for every channel looked up, where at most 256 stay |

On a TV the `phone` scenario acts as the phone page does: it reads the
setup token the bundled service gives the TV on its loopback, at the port
its Luna heartbeat reports or else one of its usual ones, and posts each
command to the service, which relays it to the app over Luna and answers
with the app's reply. A desktop has no Luna or service, so there a script
installed before the app's own stands in for both, as the phone remote's
end-to-end tests do: it fakes the service's start, captures the app's
subscription to its events to announce a queued command, and answers the
companion request routes. It acts only while a session flag the phase sets
is present.

Each scenario reports `pageRetainedMiB` and `workerRetainedMiB`, the
change from the first sample to the last, and `workersAfter`. The two
heap deltas are gated with the 8 MiB heap allowance. `workersAfter` is
gated with no allowance: a Worker that still runs after the wait is
retained, and the count allowance of one would let it pass. After leaving,
each scenario waits until no Worker runs, at least 2 s (32 s for `phone`)
and at most 15 s (50 s for `phone`). `compare.mjs` refuses to gate the
`guide` scenario against a baseline measured over another guide.

The bounded catalog art, archive, and start-over caches are not measured.
Grid posters are plain images; the art cache holds only hero backdrops,
which load after focus rests 400 ms on a title, and detail art, so passing
its 100 entries takes over 40 s of rests or a hundred detail requests, and
each entry is a URL and a state, far below the heap allowance. The archive
cache and the start-over map only drop entries older than their 10-minute
windows, which a benchmark run does not reach.

The phase adds about 1 minute at the desktop's default settings, plus a
fixture install and the app's start before it. To run only it:

```bash
BENCHMARK_AFTER_LEAVE_ONLY=1 npm run benchmark
node benchmarks/compare.mjs --after-leave            # compare
node benchmarks/compare.mjs --after-leave --update   # replace this part
BENCHMARK_AFTER_LEAVE_ONLY=1 npm run benchmark:tv     # print the TV's result
```

The desktop run writes `test-output/benchmarks/after-leave-latest.json`,
and `--after-leave` gates and updates only `memory.afterLeave` in
`baseline.json`. `BENCHMARK_AFTER_LEAVE_SCENARIOS` (default
`phone,catalogs,search,guide`) limits the run to some scenarios, and the
comparison to those; `--update` after such a run replaces only their
baselines and keeps the other scenarios'.

### Memory growth

```bash
BENCHMARK_MEMORY_GROWTH=all BENCHMARK_INTERACTIVE_CPU_RATE=1 npm run benchmark
```

`memory-growth-suite.mjs` owns the scale matrix, memory metrics and report.
It reuses the interactive fixture server and Search flow. The opt-in
desktop sweep runs `searchSteady` once per point with a fresh
browser context, unthrottled network and no CPU profiler. Unset
`BENCHMARK_INTERACTIVE_PROFILE_DIR` before running a growth sweep; the
runner rejects profiling because it changes Search timings. The command uses
native desktop CPU speed; it is not a TV timing baseline. It waits for Live
and the guide to settle before searching. Each row covers the entire launch,
including import and search, not just the module whose input changed.

| Size | Live | Movies | Series | Input programs |
| --- | ---: | ---: | ---: | ---: |
| xs | 1,000 | 5,000 | 5,000 | 10,000 |
| s | 5,000 | 20,000 | 20,000 | 50,000 |
| m | 20,000 | 100,000 | 100,000 | 100,000 |
| l | 50,000 | 200,000 | 200,000 | 100,000 |
| xl | 100,000 | 500,000 | 500,000 | 500,000 |
| xxl | 200,000 | 1,000,000 | 1,000,000 | 1,000,000 |

`combined` varies all four inputs. `live`, `movies`, `series` and `epg`
vary only that input from `combined-xs`. Isolated catalog runs keep the
playlist export fixed. The number of categories stays at 5,000. At 200,000
Live entries only, `compactLive` omits `num`, `stream_type` and `stream_icon`
from `get_live_streams` to stay under the 32 MiB request limit. The playlist
still includes logos. The XS
point is shared; `epg-m` also represents `epg-l`. To run a subset, set
`BENCHMARK_MEMORY_GROWTH=combined-xs,combined-l,movies-l`. Large points
require substantial host memory. Compare the same case and CPU configuration
across builds. Repeat noisy points before drawing conclusions.

For a separate latency comparison, select
`BENCHMARK_MEMORY_GROWTH=account-s,account-m,account-l`. These synthetic
profiles count shows, not individual episodes. They keep the corresponding
S/M/L Live and guide sizes but use 20,000/50,000/100,000 movies and
5,000/10,000/20,000 shows. They are not part of `all`. Compare the same
profile on both builds, not an account profile against a combined one.

Growth sampling continues after the last query until there has been a
quiet interval without an in-flight search index write. This includes
deferred persistence in the memory peak, not in the UI timing marks.
`test-output/benchmarks/growth-latest.json` is updated after each case.
Save it before another sweep. `failures` lists incomplete points; any such
case fails the run. `programmesKept` and `dropped` are parser counts, not
estimates from the input. `combinedPeakMiB` is the largest sampled sum of
page and Worker JS heaps and CDP backing storage (ArrayBuffers and external
strings), not the sum of their individual maxima or renderer RSS.
`combinedRetainedMiB` measures the same counters after forced GC.
`sampleCount` includes `missingSamples`, which are marked in the timeline
and excluded from all peaks. One missing sample is tolerated; beyond that,
more than 10% missing fails the point. At least one complete sample and the
post-GC measurement are required. Growth stage peaks use the same combined
bytes as the whole run; regular interactive stage peaks use JS heap alone.
`storage.cache` reports the app's cache accounting in bytes at the end of
the run; `storage.originBytes` is the browser's estimate, not a guarantee
that the entire input persisted. Neither is TV storage usage.

### IndexedDB writes

```sh
BENCHMARK_CACHE_WRITES=combined-xs,account-l npm run benchmark
```

Use the memory growth labels, but run separately from the timing sweep.
Each case uses a fresh browser context and opens Search on five launches
with the same storage and synthetic provider: `cold`, `warm`, `unchanged`
(advance the page's refresh clock seven hours), `renewed` (reopen at the
same offset), and `changed` (advance another seven hours and change one
program title). The feed timestamps stay fixed. This measures writes at
desktop speed, without simulated CPU or IndexedDB delays.

`test-output/benchmarks/cache-writes-latest.json` records each phase.
`cacheTx` and `userTx` count committed transactions with writes in the
page and app workers. `writeRequests` counts cache requests, including
range deletes, clears and cursor writes; `userRequests` is separate.
`metadataPuts`, `bodyPuts` and `indexPuts` include adds and cursor updates.
`logicalWriteBytes` sums the app's body and index charges, counting a
chunked record once at its head and excluding metadata. It is neither
physical flash traffic nor the final cache size (`storage.cache.total`).
Aborted transactions and requests are separate. `transactions` breaks
the counts down by realm and store. Missing worker probes and incomplete
samples fail the run rather than reporting zero writes. The `changed`
phase requires a committed write to `epg-cache`; a download, metadata
update, deletion, or aborted write alone does not qualify.

### Compare memory growth and writes

`benchmarks/baseline.json` keeps independent `memoryGrowth` and
`cacheWrites` sections keyed by profile. A normal `benchmark:update`
preserves both. Run a subset against its checked-in reference:

```sh
BENCHMARK_MEMORY_GROWTH=account-l BENCHMARK_INTERACTIVE_CPU_RATE=1 npm run benchmark:check
BENCHMARK_CACHE_WRITES=account-l npm run benchmark:check
```

`node benchmarks/compare.mjs --growth` and `--cache-writes` compare the
corresponding latest report without rerunning it. To compare saved JSON
files, pass their paths with `--growth` or `--cache-writes`. Without
a profile mode the comparator rejects paths rather than reading the
ordinary report. Add `--update` to replace only the
profiles in those reports. Save each report before the next run overwrites
it. For example, to refresh the three-run growth reference:

```sh
for n in 1 2 3; do
  BENCHMARK_MEMORY_GROWTH=combined-xs,combined-l,account-s,account-m,account-l \
    BENCHMARK_INTERACTIVE_CPU_RATE=1 npm run benchmark || exit 1
  cp test-output/benchmarks/growth-latest.json "test-output/benchmarks/growth-$n.json"
done
node benchmarks/compare.mjs --growth --update test-output/benchmarks/growth-[123].json
```

The comparator rejects incomplete sweeps and mismatched workloads,
browser versions or growth settings. It gates median peak and retained
memory and median Search latencies using the normal relative tolerance
with floors of 8 MiB and 100 ms. It also reports the largest sampled
peak against the 250 MiB budget; that warning is not a regression gate.
For writes, all five phases are required. Each metric uses its maximum
across runs. Any increase in counts fails; logical bytes use the relative
tolerance, so a zero-byte reference still requires zero bytes.

### Cold-launch time to interactive

The `interactive` phase launches the app with an empty profile against a
local Xtream, M3U, and XMLTV server and measures when the user can first act.
Each run uses a fresh browser context, so nothing is cached unless the flow
is a warm one:

| Flow | Measured |
|---|---|
| `m3u` | A 200,000-channel M3U with EPG until a D-pad key moves focus in Live |
| `xtreamMovies` | An Xtream account until Live, then Movies, answer a key |
| `m3uWarm`, `xtreamMoviesWarm` | The same relaunch after a seed launch filled the caches |
| `searchCold` | Search opened at once: input ready, the first candidate for a typed query, then all results once movies and series are indexed (`allResultsMs`) |
| `searchSteady` | The same after Live is ready |
| `searchSteadyWarm` | `searchSteady` on a relaunch after a seed launch searched once, so the catalogs and every Search index are cached |

`live.appVisibleMs` records when the app's own UI (the docked tab bar over
a view) first shows, with or without channel rows; `live.visibleMs` waits
for the first channel row. `live.appInteractiveMs` records when the app
answers its first key, an Up press as soon as the UI shows, and
`live.appKeyLatencyMs` times that press; `live.interactiveMs` presses Down
after the first row. The app metrics come from a second launch of each
run, so the early Up press changes nothing the other metrics time.
Live shows its first channels while the rest of a playlist arrives, so
`live.loadedMs` records when the whole playlist finished loading, which can
come after the first key.

The Xtream fixture holds 50,000 Live streams, 200,000 movies, 200,000 series,
and 5,000 categories per type. Each run also records long tasks, request
counts per route, and IndexedDB read and commit counts.

Each run also reports the Live list's channel count, which must match the
fixture. The app renders only the current view, so a run that ended away
from Live, in Movies or Search, reports the count the playlist load logged
instead, or none if the load had not finished.

Once Live (`m3u`) or Movies (`xtreamMovies`) answers its first key, the
probe keeps pressing Up and Down every `keyIntervalMs` (500 ms) until no
background event has fired for 3 s and the main thread had no idle period
missing for over 1 s in those 3 s, since sliced work such as building the
EPG filter for 200,000 channels runs short tasks back to back and logs
nothing. `afterReady` reports these keys'
latency, each from the moment the key was due to the frame its ring
moved, so a key queued behind a long task counts its wait, plus the long
tasks in that window. Background work the app defers past the first key,
such as the playlist cache write, shows up here. A run that does not go
quiet before the settle timeout fails, since its `afterReady` window would
be cut short. A Search flow fails when it misses a needle, except a movie
or series needle in a run whose catalogs loaded only in part
(`search.partialCatalogs` counts the `xtream.catalog.partial` events).

A warm flow first launches unthrottled in the same browser context and
waits until the background settles and the playlist cache was written;
then it unloads the app to a blank page, still unthrottled, and relaunches
with the device and network profile, measuring only that launch. After every measured launch the runner forces a GC and
records the main-thread heap as `heap.retainedMiB`, with `heap.peakMiB`
sampled every 250 ms; `heap.workerPeakMiB` is the peak sum of the live
Worker heaps, and `heap.workerRetainedMiB` their sum after a forced GC at
the end of the run (0 when the app already terminated an idle Worker).
`heap.totalPeakMiB` is the peak of the main-thread and Worker heaps sampled
together, and `heap.totalRetainedMiB` their retained sum.

Each desktop Search run also writes `test-output/benchmarks/<network>-<flow>-<run>-heap.json`.
`timeline` pairs each regular heap sample with the most recent Search, playlist,
or guide milestone (`launch` initially) and the distinct Worker RPCs pending at the
start of sampling. `atMs` and `endMs` bracket both heap reads. A differing
`stage` and `endStage` flags a sample that crossed a milestone; it counts
toward the starting stage. `peaks` keeps the highest combined sample per observed
stage, not the sum of independent peaks. `marks` and `events` use the same
page clock. Pending requests can overlap or wait in a queue; they indicate
timing, not allocation ownership. Short stages may fall between samples.
Seed and app-only launches and the final forced GC are excluded.

Chromium throttles the page's CPU but not a Worker's
([crbug.com/383348380](https://crbug.com/383348380)), so the app Worker
runs at desktop speed and work moved into it would look free. The runner
attaches to each Worker over CDP, samples its CPU profile, and attributes
the samples to the app's Worker requests (`m3u.load`, `xmltv.load`,
`search.prewarm`, …). `work` reports, up to the first key (`readyMs`: Live
for `m3u`, Movies for `xtreamMovies`, the first candidate for Search) and
from then until the run ended:

- `main.beforeReadyMs`, `main.afterReadyMs` — main-thread long-task time;
- `worker.beforeReadyMs`, `worker.afterReadyMs` — Worker CPU, every sample;
- `worker.criticalMs` — Worker CPU before the first key while the main
  thread ran no long task, i.e. time the first key waited on the Worker;
- `worker.projectedDelayMs` — `criticalMs` × (CPU rate − 1), what that wait
  adds on the device, and `projectedReadyMs` — `readyMs` plus it;
- `workerTasks` — per request: count, span, CPU, CPU before the first key,
  and when the last one ended.

`projectedReadyMs` is an estimate: it assumes the Worker's critical-path
CPU is not hidden behind other waits on the device. The main thread's long
tasks count only tasks over 50 ms, while Worker CPU counts every sample.
`BENCHMARK_INTERACTIVE_WORKER_THROTTLE=1` instead throttles the Worker at
the page's rate by pausing it through the debugger, to show how late
results reorder the launch; the debugger inflates the Worker's own CPU
about 1.8x, so this mode reports no projection, and the comparator rejects
a baseline recorded in the other mode.

The phase emulates a TV, not the development computer. `webos4` (default)
and `c5` set the CPU throttling rate from an entry-level webOS 4 SoC and the
OLED77C5 TV baseline, and delay IndexedDB events: each read-only request by
`idbReadMs`, and each transaction that wrote data by `idbCommitMs` plus a
5 ms `fsyncMs`. Chromium before M124 syncs every IndexedDB write transaction
to the TV's eMMC; Playwright's IndexedDB does not. The 5 ms is an estimate,
not a TV measurement, so test the 2–20 ms range when a result depends on it.

The full benchmark skips this phase. `BENCHMARK_INTERACTIVE_ONLY=1` runs
only it and writes
`test-output/benchmarks/interactive-latest.json`, and the `--interactive`
comparator gates and updates only the interactive part of `baseline.json`:

```bash
BENCHMARK_INTERACTIVE_ONLY=1 npm run benchmark
node benchmarks/compare.mjs --interactive            # compare
node benchmarks/compare.mjs --interactive --update   # replace this part
```

At full scale one run of the seven flows takes several minutes on a
desktop host, mostly the two Search flows. These variables shrink or change it:

| Variable | Default |
|---|---|
| `BENCHMARK_INTERACTIVE_RUNS` | `5` |
| `BENCHMARK_INTERACTIVE_FLOWS` | `m3u,m3uWarm,xtreamMovies,xtreamMoviesWarm,searchCold,searchSteady,searchSteadyWarm` |
| `BENCHMARK_INTERACTIVE_NETWORKS` | `unthrottled,50mbps` (also `50mbps-rtt50`, `50mbps-rtt150`) |
| `BENCHMARK_INTERACTIVE_DEVICE` | `webos4` (or `c5`) |
| `BENCHMARK_INTERACTIVE_CPU_RATE`, `_IDB_READ_MS`, `_IDB_COMMIT_MS`, `_IDB_FSYNC_MS` | From the device |
| `BENCHMARK_INTERACTIVE_LIVE`, `_MOVIES`, `_SERIES`, `_CATEGORIES`, `_M3U_CHANNELS`, `_EPG_PROGRAMMES` | 50,000, 200,000, 200,000, 5,000, 200,000, 2 |
| `BENCHMARK_INTERACTIVE_M3U_HEADER` | Unset; extra `#EXTM3U` attributes such as `catchup="shift" catchup-days="7"` (playlist-wide catch-up) |
| `BENCHMARK_INTERACTIVE_RUN_TIMEOUT_MS` | `600000` |
| `BENCHMARK_INTERACTIVE_WORKER_THROTTLE` | Unset; `1` throttles the Worker live instead of projecting its CPU |
| `BENCHMARK_INTERACTIVE_PROFILE_DIR` | Unset; a directory saves a page and a per-Worker `.cpuprofile` per run |
| `BENCHMARK_INTERACTIVE_ALLOW_INCOMPLETE` | Unset; set to skip the completeness assertions |

The p50 of every interactive timing is gated with a 100 ms floor
(`BENCHMARK_INTERACTIVE_ABSOLUTE_TOLERANCE_MS`). IndexedDB counts are
deterministic and gated with a floor of one; Search gates reads and commits
per catalog request because a faster app fetches more categories within its
load budget. `heap.retainedMiB` is gated with an 8 MiB floor, and
`heap.peakMiB` is informational. `work.projectedReadyMs` of `m3u` and
`xtreamMovies` is gated like a timing; the rest of `work` is informational. The comparator rejects a baseline recorded with a different
device, Worker throttle mode, fixture, run count, or network list.

## What is measured

| Suite | Metrics |
|---|---|
| Startup | Cached playlist, indexes, and EPG restoration until Live shows the whole list; then `settle` waits until no Long Task for 1 s and gates the longest one (the deferred guide restore), and hover-to-next-frame latency, measured after it, is regression-gated |
| Cold load | Uncached 50,000-channel M3U fetch, production parse, index build, and render of the whole list |
| Raw parsing | Production M3U and XMLTV parsers plus the production playlist derived-index builder over generated 50,000-item data, and a provider-shaped guide parsed twice — whole feed vs. programmes pre-filtered to the 15% of channels a playlist keeps while retaining the lightweight XMLTV channel catalog for manual mapping, each bracketed by a forced GC so `parsers.xmltvCatalog` reports both duration and retained heap; `parsers.xmltvPipeline` fetches a gzip guide through the production worker-streaming path, with end-to-end timing, maximum animation-frame gap, and separate forced-GC CDP page-heap sampling; derived-index duration, production XMLTV duration, and frame gap are regression-gated |
| Channel List | Bounded DOM size and D-pad handler p50/p95/max |
| Recently Watched | Full rendering at the 50-entry product maximum, alternating 88px Live and 100px Catch-up rows |
| Player Sidebar | Open-to-visible latency, bounded DOM size, D-pad handler distribution, channel-search query handler/frame distributions, and a separately measured frame-paced reveal of pre-decoded logos |
| EPG open, search, and mapping | Red-key-to-visible and red-key-to-first-frame latency, the longest Long Task during that transition, channel-search query distributions, and manual mapping query distributions over a 50,000-channel guide |
| EPG Channel List | 50,000 channels, bounded DOM/extent, and navigation distribution under `epg.channelList` |
| EPG Program List | 50,000 programs for one channel, bounded DOM/extent, and navigation distribution under `epg.programList` |
| EPG Timeline | The Timeline layout over its own guide under `epg.timeline`: Red-key-to-visible and first-frame latency, the longest Long Task during the open, bounded pooled rows, cells, and Guide DOM nodes, and D-pad distributions for row moves within the page and scrolling down and up, programme moves within the page and paging the window right and left, Channel Down/Up pages of rows, and Red back to now |
| Groups | Repeated All/large/small switching plus a separate 50,000-unique-group reload covering Channel List, Sidebar, and EPG group navigation |
| Movies | Category load, 50,000-item grid load, DOM size, and navigation |
| Series | Category/grid/detail load, grid navigation, and episode navigation |
| Parental Controls | Live group selection and the 50,000-category VOD manager — category/item load, bounded DOM and extents in both columns, item and group navigation, and lock toggling |
| Search | Separate Xtream and M3U-only reloads with program-index construction, the main-thread cost of building the worker index after open, and broad/sparse/no-match query distributions |
| Interaction transitions | Rapid wheel-to-D-pad handoff, trusted Magic Remote-style pointer activation, connected focus, EPG channel/date changes, and non-empty virtual windows |
| Frame/long tasks | Action-to-next-frame distributions, frames over 50ms, and Long Tasks observed during the suites |
| Stress watchdog | Maximum event-loop heartbeat gap and explicit post-interaction document liveness |
| Memory | Used/total V8 heap, three post-GC reopen cycles, baseline/peak/retained renderer RSS plus page heap while streaming the large Xtream playlist, unfiltered and with a 5% Live-category filter, and the page and Worker heaps Search, the phone remote's search, Movies and Series, and the guide keep after the user leaves them for Live |

The key distributions record both synchronous main-thread handler time and
action-to-next-frame latency. Search-open remains a synchronous handler
measurement; query distributions run through the production worker and measure
input-to-result-frame latency. Long Task totals provide an independent view of
main-thread stalls across the complete suite.
Structural assertions independently require every virtualized collection to
retain a bounded DOM window and the full scale-derived scroll extent.
Large extents use JavaScript-style digit separators, for example
`"3_600_000px"`, instead of browser-generated scientific notation.

`epg.timeline` reloads the app after Parental Controls with
`iptv_guide_layout` set to `"timeline"` and a guide of its own for the same
50,000 channels: programmes from two hours before the present half hour to
six after on every channel, 30 to 120 minutes long, and on the first 32 rows
30-minute programmes from 18 hours before to 22 after, so the 3-hour window
pages through filled rows. The original guide is restored before the M3U
Search reload. Every sample checks that its key did what it is filed under:
`rows.inPage` alternates Down and Up without scrolling, `rows.scrollDown` and
`rows.scrollUp` scroll the rows on every key, `programmes.inPage` alternates
Right and Left within the page, `programmes.pageRight` and
`programmes.pageLeft` turn the page on every key, `channelDown` and
`channelUp` move a page of rows, and `now` presses Red after Left turned the
page back. Like every suite, it runs with the default `reduced` animation
setting, so the focus ring moves without its `full`-mode slide. The open's
first frame and longest Long Task, the handler and frame p95 of every
distribution, and the Guide's DOM node count are regression-gated.

Xtream Search uses broad and no-match query shapes:

- `channel`: broad channel and program matches.
- `movie`: 50,000 movie matches, including ranking and sorting.
- `program`: 50,000 EPG program matches.
- `zzzz-no-match`: full scans with no result rendering.

Each collection also uses a unique synthetic needle query to capture the
sparse-result case independently of broad-result sorting and rendering.

`search.{xtream,m3u}.settled` times the ranking Search runs once typing
pauses, which also tries a query's spelling in another script and a genre
word's translations. It runs after every other suite, on the fixture
installed again, so nothing it renames or stores reaches them (the TV run
installs it over the run's state and keeps the device backup of the first
install for the final cleanup): every tenth
channel is renamed in Cyrillic, a few to a word only the Cyrillic spelling
of `shorka` finds and a few to a translation only the genre word `football`
finds, under a new playlist timestamp, and the second guide channel gets a
programme on air from an hour ago to two hours ahead, its other programmes
in that window moved after its last one. Sampling starts once Live shows that programme, the app
worker has gone idle, and Search reports its index ready
(`event=search.index.ready`) with every channel and every guide programme
(`programmes`); untimed probes then require the programme needle and, for
Xtream, a movie and a series to be found. A listener wrapped around the
app's own, on the worker Search starts, stamps each answer. Each sample
types the query and times the settled query from its post to the worker
until the page receives the answer, before the app handles it (p50), and
until the frame after it (`frame`); a first ranking per query is not
counted. The p50 values become regression-gated once a baseline that has
them is recorded; until then the comparator reports them as new. A query
sent to a worker started before the benchmark, a failed answer, an app
worker that failed since the page loaded (even when Search recovered on a
new one), or an answer whose channels are not exactly the renamed ones
fails the run.

Sidebar channel search, EPG channel search, and EPG mapping each record empty,
broad, sparse, and no-match searches separately. Each result includes
synchronous input-handler time and input-to-result-frame latency so worker
ranking, result delivery, and rendering remain visible.
These auxiliary searches run after the existing view and unified-search samples
so their 50,000-item indexes do not change the workload of older metrics.

This separates fixed full-scan cost from broad-result sorting and DOM work. It
also gives future search indexing or worker implementations stable before/after
measurements. The production parser hook is inert unless the isolated benchmark
runner injects its separate Chrome-68-compatible parser bundle. The shipped app
bundle contains no benchmark API.
The M3U-only reload asserts that Movies and Series are absent, then repeats the
channel, program, and no-match shapes without catalog ranking.

`search.{xtream,m3u}.indexBuild` follows the main thread from opening Search
on a cold index — no stored `search-index-cache` record and no running app
worker — until `event=search.worker.index.ready`: the wall time
(`readyMs`), the longest animation-frame gap (`maxFrameGapMs`), Long Task
count/total/max, and the synchronous time spent in `postMessage` for every
`search.index` payload (`postMs`, `posts`, and `postBySource`, which
attributes each post to the channel, programme, movie, and series sources it
carries, posted or read from IndexedDB). `cacheFallbacks` lists any
`event=search.worker.cache.fallback` the app logged, where the worker could
not read or verify a source from IndexedDB and the page posted its documents
instead; it should be empty for the seeded caches. `built` counts the source
indexes the worker built rather than loaded. The frame gap, Long Task total,
and post time are regression-gated.

`search.{xtream,m3u}.indexBuildWarm` repeats the same open once the cold
open's source indexes are stored (`storedIndexes`) and its worker has exited,
so the new worker loads every index from IndexedDB (`built` must be 0). Before
each sample the benchmark waits past the startup prewarm and until no stored
index changes and the app worker has exited; the cold sample then clears the
store. Its frame gap and Long Task total are regression-gated.

## Baselines

`benchmarks/baseline.json` is the checked-in reference. `benchmark:check`
compares repeated distributions and fails when any is more than 15% slower.
Baselines are longitudinal regression references for repeated runs in the same
environment, not benchmarks for comparing or ranking different computers or
TV models.
Single-sample startup-ready and view-load timings remain informational because
they are sensitive to IndexedDB and host scheduling. The isolated production
derived-index benchmark is regression-gated because it captures deterministic
main-thread work without instrumenting the shipped app. Startup hover-to-frame
and EPG first-frame/Long-Task timings are also gated because they directly
measure interaction responsiveness. Update the baseline only for an intentional
performance change and review the JSON diff. Increment the report schema version
when metric semantics change.

Sidebar uses p95 for its regression gate. Its channel source is cached between
filter changes, and navigation resolves only selected or currently visible
entries instead of allocating an entry for every channel.

Absolute timings vary by host, Chromium version, and thermal state. Use the
same machine and CPU rate for comparisons, close unrelated heavy processes,
and run a second time when a result is near the tolerance. The automated
benchmark catches regressions early; the LG webOS device remains authoritative
for release validation.

The benchmark starts its own freshly built preview server. It intentionally
does not reuse a process already listening on port 3000, because that could
measure a stale bundle.

### webOS memory budget

After its table, the comparator lists the current run's memory against
LG's recommendation for a webOS app, ["less than 250MB"](https://forum.webostv.developer.lge.com/t/this-app-will-now-restart-to-free-up-memory/5605),
read as 250 MiB. Each line shows the value and its share of the budget,
marked `OVER BUDGET` above 100%. It is report only: an over-budget value
never fails the comparison, and regressions are still judged by the
relative gates above. `enforced` in `memory-budget.mjs` would make it a
gate: an enforced budget gates the p50; the max is a warning only.

The following modes have metrics to list; a plain desktop run prints a line
saying it has none:

- `--growth`: desktop page and Worker heaps plus backing storage. With
  `--tv`, sampled renderer RSS instead.
- `--interactive`: each flow's `heap.totalPeakMiB`, the highest sampled
  sum of the page's and the Worker's JS heaps. The line shows the p50 of
  the runs and their max, and marks `MAX OVER BUDGET` when only the max
  is over.
- `--tv`: renderer RSS. `memory.highWaterMiB` is the renderer's peak since
  its process started (VmHWM), never reset, so it is listed once; each
  phase's `peakRssMiB` is the peak its RSS sampler saw. A phase that fell
  back to VmHWM, without a sampler, is left out.

Desktop RSS (`memory.largePlaylist*.*RssMiB`) is left out: it includes the
desktop browser's own processes, so it does not compare with a TV.

## LG webOS runner

### Memory growth and cache writes

Use the same running development installation as the ordinary TV suites.
The runner checks the installed version, `js/app.js` and `js/app-worker.js`
against the local build. It does not build, install or remove an app.
Use a build without startup playlist presets for baseline measurements.
The runner pins the synthetic playlist and blocks phone and upload sync
during measurement, but a preset can still trigger cache eviction.
Run one mode at a time:

```sh
TV_DEVICE=lab BENCHMARK_CACHE_WRITES=combined-xs npm run benchmark:tv
TV_DEVICE=lab BENCHMARK_MEMORY_GROWTH=account-l npm run benchmark:tv
TV_DEVICE=lab BENCHMARK_CACHE_WRITES=account-l npm run benchmark:tv
node benchmarks/compare.mjs --tv --growth
node benchmarks/compare.mjs --tv --cache-writes
```

The runner uses the ordinary TV fixture backup and restore. It injects
a cold account into the installed player, keeps its cache through all
five write phases, and resets it before the next profile. Cleanup restores
the original backup. After an interruption run `npm run benchmark:tv:cleanup`
with the same runner and app build before switching versions.

Each successful sweep saves a timestamped report and refreshes only
`test-output/benchmarks/tv-growth-latest.json` or
`test-output/benchmarks/tv-cache-writes-latest.json`. No baseline is
changed by measuring or comparing. Add `--update` to the matching
comparison to merge **only the measured profiles** into `memoryGrowth`
or `cacheWrites` in `benchmarks/tv-baseline.json`. For example:

```sh
node benchmarks/compare.mjs --tv --growth --update
node benchmarks/compare.mjs --tv --cache-writes --update
```

To aggregate repeated runs, pass the saved JSON paths after the flags.
Use the same selection, device, firmware and build for every run. New
reports identify the installed build by a digest of the app and Worker
bundles rather than the Git revision of the machine running the benchmark.
The profile includes the reported storage quota. Comparing a different
quota fails the configuration check rather than attributing a change
in index admission to the build.
The ordinary TV suite, render measurements, unselected profiles and
desktop baseline are independent. A normal TV baseline update also
preserves both profile sections.

The TV runs at native speed over the LAN. Growth samples renderer RSS
every 100 ms. Comparisons show which profiles ran first, the cache bytes
and entries already present, and, for growth, the starting RSS and its
increase to peak. These are diagnostics, not regression gates. The memory
budget still uses absolute peak RSS.
`VmHWM` covers the renderer's entire lifetime, including
earlier profiles, so it is diagnostic only. Retained RSS is
measured after collecting the page and Worker heaps, while Search is
open. The separate JS heap metrics exclude backing storage, which TV CDP
may not expose. Do not compare them with the desktop combined figures.
The write probe runs separately and counts actual IndexedDB requests
even when the TV has room for fewer indexes than a desktop.

### Ordinary TV suites

The ordinary suites preload channel objects and absolute program times
to keep the fixture predictable. They do not measure how much space the
player saves by packing these records. Use the memory growth and cache
write profiles above for that comparison: they import synthetic feeds
through the player's normal network and storage paths.

Run the ordinary TV benchmark only on a disposable or development installation of
the app. Its writes can make the app's cache budget evict the device's
other caches (catalogs, guide, subtitles); cleanup restores only what the
fixture replaced and lets the app rebuild its accounting, so those caches
come back only as the app downloads them again.

The TV runner needs webOS 22 or later (Chromium 87): the functions it
injects use syntax from Chromium 80. `npm run benchmark:tv:cleanup` injects
only plain code, so it needs just a debugger that runs scripts before a
page's own and awaits promises in evaluation, which webOS 5 and later have.
Both check what they need first and stop with a clear message before
touching any data.
A restore that fails leaves the app stopped and the backup in place, and
the message says to rerun `npm run benchmark:tv:cleanup`; the app loads
again only after a restore succeeds.

Install and cold-start the exact build that should be measured, then run:

```bash
./build.sh --install
npm run benchmark:tv
npm run benchmark:tv:update
npm run benchmark:tv:check
```

To run only the three large-playlist memory phases, which take minutes
instead of the full run's time, use the command below;
`BENCHMARK_AFTER_LEAVE_ONLY=1` runs only the after-leave phase the same way.

```bash
BENCHMARK_LARGE_PLAYLIST_ONLY=1 npm run benchmark:tv
```

It prints each phase's result, as the desktop's
`BENCHMARK_LARGE_PLAYLIST_ONLY=1` run does, and writes no report. It installs
the fixture and cleans up as the full run does, so the TV's own data is
backed up first and restored, with the app stopped, at the end, including
the Live-category records the app keeps for the large-playlist accounts.

To run only some phases and still get a report, name them in
`BENCHMARK_TV_SUITES`, comma-separated: `hover`, `rawParsers`, `core`
(Channel List, Sidebar, guide, catalogs, Xtream Search), `pointer`,
`reopen`, `xmltv`, `xmltvCatalog`, `parental`, `m3uSearch`, `groups`,
`coldLoad`, `largePlaylist`, `derivedIndexes`, `afterLeave`, and
`settledSearch`. An unknown name stops the run before it touches the TV
and lists the valid ones; so does combining it with an `_ONLY` variable.
The phases run in a full run's order, with the
same fixture install and cleanup, and `tv-latest.json` lists them in
`partialSuites`. `benchmark:tv:check` then gates only the metrics the run
measured, and `benchmark:tv:update` refuses it, so a baseline always
comes from a full run.

```bash
BENCHMARK_TV_SUITES=core,parental npm run benchmark:tv:check
```

The TV runner connects to the running app's page over CDP using the same
connection flow as `scripts/tv.sh`. It does not use Playwright or desktop CPU
throttling. Results are written to
`test-output/benchmarks/tv-latest.json`, and the independent checked-in
reference is `benchmarks/tv-baseline.json`.

`benchmark-suite.mjs` owns the shared, browser-side fixtures, measurements,
and assertions used by both runners. `performance.spec.ts` supplies Playwright
orchestration for the desktop benchmark, while `tv-runner.mjs` owns Node/CDP
orchestration for the TV benchmark — connecting to the device, reloading the
app, injecting the shared functions via `Runtime.evaluate`, and writing the
report.

Live shows its first channels while the rest of a playlist arrives, under a
progress bar along the tab bar. Every reload that times or counts channels
(`waitForPlaylistLoaded`) waits for a Live row and for that bar to end, so
startup, cold-load, group, and large-playlist times still mean the whole list
is ready; an older build without the bar shows Live only once its list has
loaded, so the same wait measures it alike.

The TV run warns instead of failing on one known device deviation: a warm
Search open that rebuilt an index the TV's small storage quota left unstored.

The Movies All Categories rail lists every fixture category, the six empty
ones included, since it is the catalog's complete index once some categories
have no rail.

The desktop XMLTV pipeline uses Playwright's immediate route fulfillment to
isolate CPU and memory cost. The TV run starts temporary LAN HTTP servers for
the XMLTV and large-playlist phases. XMLTV uses 16 KiB chunks with 1ms between
chunks, measuring real `ReadableStream` delivery and download/parse overlap.
The servers close automatically after their measurements. Timing also records
the largest animation-frame gap. During memory passes, one persistent SSH
session samples renderer RSS; this avoids per-sample SSH connection overhead
and reports RSS peak, average, and delta alongside the CDP heap metrics.

### WSL 2 NAT

Default WSL 2 networking uses NAT and a virtual Ethernet adapter, so services
inside WSL are not directly exposed to devices on the LAN. Advertise the
Windows host's LAN address and choose a fixed port for the two temporary
servers, which run sequentially:

```bash
BENCHMARK_SERVER_HOST=192.0.2.10 \
BENCHMARK_SERVER_PORT=18080 \
npm run benchmark:tv
```

Configure a Windows `portproxy` rule that forwards the port to the current WSL
address, and allow the inbound TCP port through Windows Firewall. The host
override changes only the URLs sent to the TV; the servers still listen inside
WSL. Windows 11 mirrored networking can avoid the NAT forwarding setup when it
is available and permitted by the local network policy.

Without these variables, the runner keeps its original behavior: it derives the
advertised address from the route to the TV, listens on all interfaces for TV
runs, and lets the operating system choose ephemeral ports.

CDP page-heap readings do not include the worker's transient parse heap. The
streaming report marks this explicitly and includes only the cloned result once
it reaches the page. These heap readings and RSS deltas/high-water values remain
informational because run order, process lifetime, and allocator reuse
contaminate them. The comparator gates streaming duration and frame gap instead.

Before either runner restores the fixture's backup, it stops the app's
page: the page loads the app's URL with `?benchmark-teardown`, which a
script registered to run first stops before any of the app's own scripts,
and the restore runs in that same-origin document once the debugger shows
none of the app's workers left (`app-teardown.mjs`). Every debugger command
on the way to stopping and loading the app again has a time limit, so a
command the TV never answers fails cleanup instead of stalling it. When that cannot be
confirmed, nothing is restored and the backup stays for
`npm run benchmark:tv:cleanup` to retry.

The benchmark does not keep the app's cache accounting itself. Installing
the fixture and restoring the backup both remove the accounting's entry
index, so the app rebuilds it from the records actually stored, dropping
its stored Search indexes as a rebuild does. After each install the runner
has the benchmark bundle's copy of the app's storage code run that rebuild
before the app loads again, so no timed suite pays for it; after a restore
the app does it on its next start. On the TV the app's page is stopped, as
for a restore, while the fixture goes in and the accounting is rebuilt, so
nothing the app had running or deferred writes over them.

Desktop and TV reports are intentionally incompatible. The TV comparator also
requires the same app version, browser user agent, model, SDK version, scale,
and sample counts.

Before injecting fixtures, the runner stores the entire original localStorage
map in a reserved IndexedDB record. It then clears localStorage and writes an
isolated benchmark state, preventing reminders, favorites, Recently Watched,
Last Channel, or future storage keys from being pruned or overwritten. A
`finally` cleanup clears benchmark state, restores every original key, deletes
only benchmark EPG/catalog records, reloads the app, and reports the restored
channel count. The same backup also holds the TV's own Parental Controls
record, PIN included, which is removed for the run, so the parental suite sets
a throwaway PIN. If a run is interrupted, keep the same runner and app
build until cleanup finishes. Restoring across versions is not supported:

```bash
npm run benchmark:tv:cleanup
```

The runner refuses to start while an interrupted backup record exists, so it
cannot silently overwrite the only restore point. It also records V8 heap and,
when TV SSH access is available, renderer RSS and high-water RSS.

Before changing state, the runner hashes the installed `js/app.js` and checks
its version against `appinfo.json`. Both must match the local `dist/js/app.js`
and `package.json`; otherwise the run stops and requests a reinstall. The
reported local commit therefore identifies the bundle actually measured.
