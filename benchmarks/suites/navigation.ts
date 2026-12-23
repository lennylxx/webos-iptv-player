import { pageProbe, pageTools } from '../probes/page-tools.ts';
import type { BenchmarkRunOptions, BenchmarkSuites } from '../shared/types.ts';
import { assertSearchIndexSamples, searchTools } from './search.ts';

export const runViewReopenCycle = pageProbe(pageTools, async function runViewReopenCycle(
  { click, key, waitFor, settle, sleep }) {
  click('[data-section="live"]');
  await waitFor('#view-channels:not(.hidden)');
  await settle();
  // After a pointer tab click the first key only shows the parked ring;
  // the app consumes it exactly when its deferred owner holds one.
  if (document.querySelector('[data-ring-owner="deferred"] .focused-parked')) {
    key('Enter', 13);
    await settle();
  }
  key('Enter', 13);
  await waitFor('#view-player:not(.hidden)');
  if (document.querySelector('#player-osd:not(.hidden) .osd-controls')) key('Backspace', 461);
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');
  key('', 403);
  await waitFor('#view-epg:not(.hidden)');
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');

  click('[data-section="movies"]');
  await waitFor('#view-movies:not(.hidden)');
  click('[data-section="series"]');
  await waitFor('#view-series:not(.hidden)');
  if (document.querySelector('.tab-bar-search')?.classList.contains('expanded')) {
    click('[data-section="search"]');
    await settle();
  }
  click('[data-section="search"]');
  const searchInput = document.querySelector<HTMLInputElement>('.tab-bar-search-input')!;
  searchInput.value = 'zzzz-no-match';
  searchInput.dispatchEvent(new Event('input', { bubbles: true }));
  await waitFor('#view-search:not(.hidden)');
  click('[data-section="live"]');
  await waitFor('#view-channels:not(.hidden)');
  await settle();
  // Retained-heap samples must exclude in-flight Search payloads and its
  // one-second shared-worker idle grace period.
  await sleep(2500);
  return { nodes: document.getElementsByTagName('*').length };
});

export function summarizeRetainedMemory(beforeBytes: number, cycleBytes: number[]) {
  const toMiB = (value: number) => Math.round(value / 1_048_576 * 10) / 10;
  const samplesMiB = cycleBytes.map(toMiB);
  return {
    cycles: cycleBytes.length,
    beforeMiB: toMiB(beforeBytes),
    samplesMiB,
    growthMiB: samplesMiB.length > 1
      ? Math.round((samplesMiB[samplesMiB.length - 1] - samplesMiB[0]) * 10) / 10
      : 0,
  };
}

export function assertRetainedMemory(report: {
  samplesMiB: number[];
  growthMiB: number;
}) {
  if (report.samplesMiB.length < 3) {
    throw new Error('Retained-memory validation requires at least three reopen cycles');
  }
  const allowance = Math.max(5, report.samplesMiB[0] * 0.05);
  if (report.growthMiB > allowance) {
    throw new Error(
      `View reopen retained ${String(report.growthMiB)} MiB; allowance is ${allowance.toFixed(1)} MiB`,
    );
  }
}

export const runBenchmarkSuites = pageProbe(searchTools, async function runBenchmarkSuites(
  { round, distribution, key, click, clickCenter, frame, settle, waitFor, sleep, measureKeys,
    recordFrame, waitForSearchQuery, measureQuery, settleSearchIndexes, measureSearchIndexBuild, longTaskWindow },
  options: BenchmarkRunOptions,
) {
  const watchdogIntervalMs = 100;
  let watchdogLast = performance.now();
  let watchdogMaxGapMs = 0;
  let watchdogHeartbeats = 0;
  const watchdogTimer = setInterval(() => {
    const now = performance.now();
    watchdogMaxGapMs = Math.max(watchdogMaxGapMs, now - watchdogLast);
    watchdogLast = now;
    watchdogHeartbeats++;
  }, watchdogIntervalMs);
  const pixelSize = (selector: string, property: 'height' | 'width') => {
    const element = document.querySelector<HTMLElement>(selector);
    if (!element) return '';
    const numeric = parseFloat(element.style[property]);
    if (!Number.isFinite(numeric)) return element.style[property] || '';
    const formatted = String(Math.round(numeric)).replace(
      /\B(?=(\d{3})+(?!\d))/g,
      '_',
    );
    return `${formatted}px`;
  };
  const assertWindow = (selector: string, name: string) => {
    const mounted = document.querySelectorAll(selector);
    if (!mounted.length) throw new Error(`${name} virtual window is blank`);
    return mounted.length;
  };
  const activateGroup = async (group: string) => {
    const item = document.querySelector(`.group-item[data-group="${group}"]`);
    if (!item) throw new Error(`Missing benchmark group ${group}`);
    item.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
    key('Enter', 13);
    await settle();
    return {
      group,
      rendered: assertWindow('.channel-main .channel-item', `Group ${group}`),
      totalSize: pixelSize('.channel-list-spacer', 'height'),
      channels: Math.round(
        parseFloat(
          document.querySelector<HTMLElement>('.channel-list-spacer')?.style.height || '0',
        ) / 88,
      ),
    };
  };
  const longTaskDurations: number[] = [];
  let longTaskObserver = null;
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      longTaskObserver = new PerformanceObserver((list) => {
        list.getEntries().forEach((entry) => longTaskDurations.push(entry.duration));
      });
      longTaskObserver.observe({ entryTypes: ['longtask'] });
    } catch {
      longTaskObserver = null;
    }
  }
  const inputQueryDistribution = async (selector: string, query: string) => {
    const handlerValues = [];
    const frameValues: number[] = [];
    const waitForResult = async () => {
      const started = performance.now();
      while (performance.now() - started < 30_000) {
        const input = document.querySelector<HTMLInputElement>(selector);
        if (input?.dataset.searchQuery === query
            && input.dataset.searchPending === 'false') return;
        await sleep(5);
      }
      throw new Error(`Timed out waiting for search input ${selector}`);
    };
    for (let i = 0; i < options.querySamples; i++) {
      let input = document.querySelector<HTMLInputElement>(selector);
      if (!input) throw new Error(`Missing search input ${selector}`);
      input.value = query === '' ? 'zzzz-reset' : '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const resetQuery = query === '' ? 'zzzz-reset' : '';
      while (true) {
        input = document.querySelector<HTMLInputElement>(selector);
        if (input?.dataset.searchQuery === resetQuery
            && input.dataset.searchPending === 'false') break;
        await sleep(5);
      }
      input = document.querySelector<HTMLInputElement>(selector);
      if (!input) throw new Error(`Search input disappeared ${selector}`);
      input.value = query;
      const started = performance.now();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      handlerValues.push(performance.now() - started);
      await waitForResult();
      await recordFrame(frameValues, started);
    }
    return {
      handler: distribution(handlerValues),
      frame: distribution(frameValues),
    };
  };
  const searchOpenDistribution = async () => {
    const icon = document.querySelector('[data-section="search"]')!;
    const slot = document.querySelector('.tab-bar-search')!;
    const values: number[] = [];
    const clickIcon = () => clickCenter(icon);
    for (let i = 0; i < options.querySamples; i++) {
      if (slot.classList.contains('expanded')) clickIcon();
      await frame();
      const started = performance.now();
      clickIcon();
      values.push(performance.now() - started);
      await frame();
    }
    return distribution(values);
  };

  const channelList = {
    rendered: document.querySelectorAll('#view-channels .channel-item').length,
    totalSize: pixelSize('.channel-list-spacer', 'height'),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
  };
  for (let i = 0; i < options.keySamples; i++) key('ArrowUp', 38);
  const channelScroller = document.querySelector('.channel-main')!;
  const wheelTarget = document.querySelector('.channel-main .channel-item');
  if (!wheelTarget) throw new Error('Channel List virtual window is blank before wheel scrolling');
  wheelTarget.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  channelScroller.scrollTop = 88 * 10_000;
  channelScroller.dispatchEvent(new WheelEvent('wheel', {
    deltaY: 88 * 10_000,
    bubbles: true,
  }));
  channelScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
  key('ArrowDown', 40);
  await settle();
  const wheelFocus = document.querySelector('.channel-main .channel-item.focused');
  const wheelToDpad = {
    rendered: assertWindow(
      '.channel-main .channel-item',
      'Channel List after wheel-to-D-pad',
    ),
    focusedConnected: Boolean(wheelFocus?.isConnected),
  };
  if (!wheelToDpad.focusedConnected) {
    throw new Error('Wheel-to-D-pad navigation left focus detached');
  }
  channelScroller.scrollTop = 0;
  channelScroller.dispatchEvent(new Event('scroll', { bubbles: true }));
  await settle();
  const groupSwitchValues = [];
  const groupSwitchStates = [];
  for (let cycle = 0; cycle < 3; cycle++) {
    for (const group of ['builtin:all', 'source:Group 1', 'source:Small Group']) {
      const started = performance.now();
      groupSwitchStates.push(await activateGroup(group));
      groupSwitchValues.push(performance.now() - started);
    }
  }
  await activateGroup('builtin:all');
  const groupSwitching = {
    ...distribution(groupSwitchValues),
    states: groupSwitchStates,
  };

  const recentGroup = document.querySelector(
    '.group-item[data-group="builtin:recently-watched"]',
  )!;
  recentGroup.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  key('Enter', 13);
  await waitFor('.recent-item');
  // Selecting a group keeps focus on it; Right moves into its list.
  key('ArrowRight', 39);
  await settle();
  if (!document.querySelector('.recent-item.focused')) {
    throw new Error('Recently Watched did not take focus');
  }
  const recentlyWatched = {
    rendered: document.querySelectorAll('.recent-item').length,
    liveRendered: document.querySelectorAll('.recent-live').length,
    catchupRendered: document.querySelectorAll('.recent-catchup').length,
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
  };
  const allGroup = document.querySelector('.group-item[data-group="builtin:all"]')!;
  allGroup.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  key('Enter', 13);
  await waitFor('.channel-item:not(.recent-item)');

  document.querySelector('.channel-item:not(.recent-item)')!.dispatchEvent(
    new CustomEvent('nav:hover', { bubbles: true }),
  );
  key('Enter', 13);
  await waitFor('#view-player:not(.hidden)');
  if (document.querySelector('#player-osd:not(.hidden) .osd-controls')) key('Backspace', 461);
  const sidebarStarted = performance.now();
  key('ArrowLeft', 37);
  await waitFor('#player-sidebar:not(.hidden)');
  const sidebarOpenMs = round(performance.now() - sidebarStarted);
  const initialLogoSpacers = document.querySelectorAll(
    '#player-sidebar .channel-logo-wrap[data-logo-src]',
  ).length;
  const initialLogoImages = document.querySelectorAll(
    '#player-sidebar img.channel-logo[src]',
  ).length;
  const invalidLogoImages = document.querySelectorAll(
    '#player-sidebar img.channel-logo:not([src])',
  ).length;
  const sidebarElement = document.querySelector('#player-sidebar')!;
  const transitionEnd = new Event('transitionend', { bubbles: true });
  Object.defineProperty(transitionEnd, 'propertyName', { value: 'transform' });
  sidebarElement.dispatchEvent(transitionEnd);
  const logoFrameValues = [];
  const logoCounts = [document.querySelectorAll(
    '#player-sidebar img.channel-logo[src]',
  ).length];
  for (let frameIndex = 0; frameIndex < 120; frameIndex++) {
    const started = performance.now();
    await frame();
    logoFrameValues.push(performance.now() - started);
    logoCounts.push(document.querySelectorAll(
      '#player-sidebar img.channel-logo[src]',
    ).length);
    if (frameIndex >= 23 && logoCounts[logoCounts.length - 1] >= 2) break;
  }
  let maxLogosPerFrame = 0;
  for (let index = 1; index < logoCounts.length; index++) {
    maxLogosPerFrame = Math.max(
      maxLogosPerFrame,
      logoCounts[index] - logoCounts[index - 1],
    );
  }
  const sidebar = {
    openMs: sidebarOpenMs,
    rendered: document.querySelectorAll('.sidebar-ch-item').length,
    totalSize: pixelSize('.sidebar-channel-spacer', 'height'),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
    logoReveal: {
      initialSpacers: initialLogoSpacers,
      initialImages: initialLogoImages,
      invalidImages: invalidLogoImages,
      revealed: logoCounts[logoCounts.length - 1],
      maxPerFrame: maxLogosPerFrame,
      frame: distribution(logoFrameValues),
    },
  };
  key('Backspace', 461);
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');

  const epgLongTasks: Pick<PerformanceEntry, 'startTime' | 'duration'>[] = [];
  let epgLongTaskObserver = null;
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      epgLongTaskObserver = new PerformanceObserver((list) => {
        list.getEntries().forEach((entry) => epgLongTasks.push({
          startTime: entry.startTime,
          duration: entry.duration,
        }));
      });
      epgLongTaskObserver.observe({ entryTypes: ['longtask'] });
    } catch {
      epgLongTaskObserver = null;
    }
  }
  const epgStarted = performance.now();
  key('', 403);
  await waitFor('#view-epg:not(.hidden)');
  const epgOpenMs = round(performance.now() - epgStarted);
  await frame();
  const epgFinished = performance.now();
  const epgFirstFrameMs = round(epgFinished - epgStarted);
  if (epgLongTaskObserver) {
    epgLongTaskObserver.takeRecords()
      .forEach((entry) => epgLongTasks.push({
        startTime: entry.startTime,
        duration: entry.duration,
      }));
    epgLongTaskObserver.disconnect();
  }
  const epgTasks = longTaskWindow(epgLongTaskObserver ? epgLongTasks : null, epgStarted, epgFinished);
  click('#epg-channels [data-channel-idx="0"]');
  await waitFor('.epg-programme-item');
  click('#epg-channels [data-channel-idx="1"]');
  await settle();
  const epgChannelTransition = {
    selected: document.querySelector(
      '#epg-channels [data-channel-idx="1"].selected',
    ) !== null,
    renderedPrograms: assertWindow(
      '#epg-programmes .epg-programme-item',
      'EPG channel transition',
    ),
  };
  const dateItems = document.querySelectorAll('#epg-dates [data-day-index]');
  if (dateItems.length < 3) throw new Error('EPG benchmark requires three date options');
  const epgDateTitles = [];
  for (let dayIndex = 0; dayIndex < 3; dayIndex++) {
    click(`#epg-dates [data-day-index="${String(dayIndex)}"]`);
    await settle();
    epgDateTitles.push(
      document.querySelector('#epg-programmes .epg-prog-title')?.textContent?.trim() || '',
    );
  }
  if (new Set(epgDateTitles).size !== 3) {
    throw new Error('EPG date transitions did not render three distinct schedules');
  }
  click('#epg-dates [data-day-index="1"]');
  click('#epg-channels [data-channel-idx="0"]');
  await settle();
  key('ArrowRight', 39);
  const epgPrograms = {
    rendered: document.querySelectorAll('.epg-programme-item').length,
    totalSize: pixelSize(
      '#epg-programmes .epg-virtual-spacer',
      'height',
    ),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
  };
  key('ArrowLeft', 37);
  const epgChannels = {
    rendered: document.querySelectorAll('.epg-channel-item').length,
    totalSize: pixelSize(
      '#epg-channels .epg-virtual-spacer',
      'height',
    ),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
  };
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');

  // Browse is open once its rails have settled; the fixture's rails are all
  // empty, so the populated category is reached through All Categories.
  const openCatalog = async (view: 'movies' | 'series') => {
    await waitFor(`#view-${view}:not(.hidden)`);
    await waitFor(`#view-${view} [data-all-categories]`);
    const started = Date.now();
    while (document.querySelector(`#view-${view} [data-rail-pending]`)) {
      if (Date.now() - started > 30_000) throw new Error(`${view} rails never settled`);
      await sleep(25);
    }
  };
  const openCategorySidebar = async (view: 'movies' | 'series') => {
    click(`#view-${view} [data-all-categories]`);
    await waitFor(`#view-${view} .catalog-sidebar-item[data-sidebar-key="side:c:13"]`);
  };

  const moviesStarted = performance.now();
  click('[data-section="movies"]');
  await openCatalog('movies');
  const moviesOpenMs = round(performance.now() - moviesStarted);
  await openCategorySidebar('movies');
  const movieCategoryRendered = document.querySelectorAll(
    '#view-movies .catalog-sidebar-slot',
  ).length;
  const movieCategoryTotalSize = pixelSize(
    '#view-movies .catalog-sidebar-track',
    'height',
  );
  const moviesGridStarted = performance.now();
  click('#view-movies .catalog-sidebar-item[data-sidebar-key="side:c:13"]');
  await waitFor('#view-movies .catalog-grid-cell');
  const movies = {
    openMs: moviesOpenMs,
    gridLoadMs: round(performance.now() - moviesGridStarted),
    categoryRendered: movieCategoryRendered,
    categoryTotalSize: movieCategoryTotalSize,
    rendered: document.querySelectorAll('#view-movies .catalog-grid-cell').length,
    totalSize: pixelSize(
      '#view-movies .catalog-grid-track',
      'height',
    ),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
  };

  const seriesStarted = performance.now();
  click('[data-section="series"]');
  await openCatalog('series');
  const seriesOpenMs = round(performance.now() - seriesStarted);
  await openCategorySidebar('series');
  const seriesGridStarted = performance.now();
  click('#view-series .catalog-sidebar-item[data-sidebar-key="side:c:13"]');
  await waitFor('#view-series .catalog-grid-cell');
  const seriesGridLoadMs = round(performance.now() - seriesGridStarted);
  const detailStarted = performance.now();
  click('#view-series .catalog-tile[data-item-id="s0"]');
  await waitFor('#view-series .episode-row');
  const detailLoadMs = round(performance.now() - detailStarted);
  document.querySelector('#view-series .episode-row')!.dispatchEvent(
    new CustomEvent('nav:hover', { bubbles: true }),
  );
  const episodes = {
    rendered: document.querySelectorAll('#view-series .episode-row').length,
    totalSize: pixelSize(
      '#view-series .series-episodes-spacer',
      'height',
    ),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
  };
  key('Backspace', 461);
  await waitFor('#view-series .catalog-grid');
  const series = {
    openMs: seriesOpenMs,
    gridLoadMs: seriesGridLoadMs,
    detailLoadMs,
    rendered: document.querySelectorAll('#view-series .catalog-grid-cell').length,
    totalSize: pixelSize(
      '#view-series .catalog-grid-track',
      'height',
    ),
    navigation: await measureKeys('ArrowDown', 40, options.keySamples),
    episodes,
  };

  await settleSearchIndexes(true);
  const searchIndexBuild = await measureSearchIndexBuild(
    () => click('[data-section="search"]'),
  );
  const searchInitialOpenMs = searchIndexBuild.openMs;
  click('[data-section="search"]');
  const storedSearchIndexes = await settleSearchIndexes(false);
  const searchIndexBuildWarm = {
    ...await measureSearchIndexBuild(() => click('[data-section="search"]')),
    storedIndexes: storedSearchIndexes,
  };
  const input = document.querySelector<HTMLInputElement>('.tab-bar-search-input')!;
  input.value = 'movie';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitFor('#view-search:not(.hidden)');
  await waitFor(
    '#view-search [data-search-virtual="movies"] .search-virtual-rail-spacer',
  );
  input.value = 'rareprogramneedle';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitFor('#view-search .search-program-row');
  input.value = '';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  const searchOpen = await searchOpenDistribution();
  const queryDistribution = (query: string) => measureQuery(
    document.querySelector<HTMLInputElement>('.tab-bar-search-input')!, query, options.querySamples,
  );
  const queries = {
    channelsBroad: await queryDistribution('channel'),
    channelsSparse: await queryDistribution('rarechannelneedle'),
    moviesBroad: await queryDistribution('movie'),
    moviesSparse: await queryDistribution('raremovieneedle'),
    programsBroad: await queryDistribution('program'),
    programsSparse: await queryDistribution('rareprogramneedle'),
    noMatch: await queryDistribution('zzzz-no-match'),
  };
  input.value = 'rarechannelneedle';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitForSearchQuery('rarechannelneedle');
  const sparseCounts = {
    channels: document.querySelectorAll(
      '#view-search .search-channel-tile',
    ).length,
    movies: 0,
    programs: 0,
  };
  input.value = 'raremovieneedle';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitForSearchQuery('raremovieneedle');
  sparseCounts.movies = document.querySelectorAll(
    '#view-search [data-search-virtual="movies"] .catalog-tile',
  ).length;
  input.value = 'rareprogramneedle';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitForSearchQuery('rareprogramneedle');
  sparseCounts.programs = document.querySelectorAll(
    '#view-search .search-program-row',
  ).length;
  if (sparseCounts.channels !== 1 || sparseCounts.movies !== 1
      || sparseCounts.programs !== 1) {
    throw new Error(`Sparse search rendered unexpected counts: ${JSON.stringify(sparseCounts)}`);
  }
  input.value = 'program';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await waitForSearchQuery('program');
  const search = {
    initialOpenMs: searchInitialOpenMs,
    indexBuild: searchIndexBuild,
    indexBuildWarm: searchIndexBuildWarm,
    open: searchOpen,
    queries,
    renderedPrograms: document.querySelectorAll(
      '#view-search .search-program-row',
    ).length,
    programTotalSize: pixelSize(
      '#view-search [data-search-virtual="programmes"] .search-virtual-list-spacer',
      'height',
    ),
  };

  if (longTaskObserver) {
    longTaskObserver.takeRecords()
      .forEach((entry) => longTaskDurations.push(entry.duration));
    longTaskObserver.disconnect();
  }
  await settle();
  clearInterval(watchdogTimer);
  const stress = {
    watchdogIntervalMs,
    heartbeats: watchdogHeartbeats,
    maxEventLoopGapMs: round(watchdogMaxGapMs),
    freezeThresholdMs: 5000,
    documentAlive: document.documentElement.isConnected,
  };

  click('[data-section="live"]');
  await waitFor('#view-channels:not(.hidden)');
  const auxiliaryChannel = document.querySelector('.channel-main .channel-item');
  if (!auxiliaryChannel) throw new Error('Missing channel for auxiliary search benchmarks');
  auxiliaryChannel.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  key('Enter', 13);
  await waitFor('#view-player:not(.hidden)');
  if (document.querySelector('#player-osd:not(.hidden) .osd-controls')) key('Backspace', 461);
  key('ArrowLeft', 37);
  await waitFor('#player-sidebar:not(.hidden)');
  (sidebar as typeof sidebar & {
    search: { queries: Record<string, Awaited<ReturnType<typeof inputQueryDistribution>>> };
  }).search = {
    queries: {
      empty: await inputQueryDistribution('.sidebar-search-input', ''),
      broad: await inputQueryDistribution('.sidebar-search-input', 'channel'),
      sparse: await inputQueryDistribution('.sidebar-search-input', 'rarechannelneedle'),
      noMatch: await inputQueryDistribution('.sidebar-search-input', 'zzzz-no-match'),
    },
  };
  const sidebarSearchInput = document.querySelector<HTMLInputElement>('.sidebar-search-input')!;
  sidebarSearchInput.value = 'rarechannelneedle';
  sidebarSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
  while (document.querySelector<HTMLInputElement>('.sidebar-search-input')?.dataset.searchPending === 'true') {
    await sleep(5);
  }
  if (document.querySelectorAll('.sidebar-ch-item').length !== 1) {
    throw new Error('Sparse Sidebar search did not render one channel');
  }
  sidebarSearchInput.value = '';
  sidebarSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  key('Backspace', 461);
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');

  key('', 403);
  await waitFor('#view-epg:not(.hidden)');
  const epgSearch = {
    queries: {
      empty: await inputQueryDistribution('.epg-search-input', ''),
      broad: await inputQueryDistribution('.epg-search-input', 'channel'),
      sparse: await inputQueryDistribution('.epg-search-input', 'rarechannelneedle'),
      noMatch: await inputQueryDistribution('.epg-search-input', 'zzzz-no-match'),
    },
  };
  const epgSearchInput = document.querySelector<HTMLInputElement>('.epg-search-input')!;
  epgSearchInput.value = 'rarechannelneedle';
  epgSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
  while (document.querySelector<HTMLInputElement>('.epg-search-input')?.dataset.searchPending === 'true') {
    await sleep(5);
  }
  if (document.querySelectorAll('.epg-channel-item').length !== 1) {
    throw new Error('Sparse EPG channel search did not render one channel');
  }
  epgSearchInput.value = '';
  epgSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');

  key('', 405);
  await waitFor('.edit-hints');
  const editChannel = document.querySelector('.channel-main .channel-item');
  if (!editChannel) throw new Error('Missing channel for EPG mapping benchmark');
  editChannel.dispatchEvent(new CustomEvent('nav:hover', { bubbles: true }));
  key('Enter', 13);
  click('[data-epg-action]');
  await waitFor('.epg-mapping-search');
  const epgMapping = {
    queries: {
      empty: await inputQueryDistribution('.epg-mapping-search', ''),
      broad: await inputQueryDistribution('.epg-mapping-search', 'guide'),
      sparse: await inputQueryDistribution('.epg-mapping-search', 'rareguideneedle'),
      noMatch: await inputQueryDistribution('.epg-mapping-search', 'zzzz-no-match'),
    },
  };
  const sparseMappingInput = document.querySelector<HTMLInputElement>('.epg-mapping-search')!;
  sparseMappingInput.value = 'rareguideneedle';
  sparseMappingInput.dispatchEvent(new Event('input', { bubbles: true }));
  while (document.querySelector<HTMLInputElement>('.epg-mapping-search')?.dataset.searchPending === 'true') {
    await sleep(5);
  }
  if (document.querySelectorAll('.epg-mapping-option[data-epg-channel]').length !== 2) {
    throw new Error('Sparse EPG mapping search did not render auto plus one candidate');
  }
  key('Backspace', 461);
  key('Backspace', 461);
  await waitFor('#view-channels:not(.hidden)');
  return {
    channelList,
    recentlyWatched,
    sidebar,
    epg: {
      openMs: epgOpenMs,
      firstFrameMs: epgFirstFrameMs,
      ...epgTasks,
      mapping: epgMapping,
      search: epgSearch,
      channelList: epgChannels.navigation,
      programList: epgPrograms.navigation,
      renderedChannels: epgChannels.rendered,
      renderedPrograms: epgPrograms.rendered,
      channelTotalSize: epgChannels.totalSize,
      programTotalSize: epgPrograms.totalSize,
    },
    movies,
    series,
    search: { xtream: search },
    interactions: {
      wheelToDpad,
      groupSwitching,
      epgChannelTransition,
      epgDateTitles,
      sparseSearch: sparseCounts,
    },
    stress,
    longTasks: {
      count: longTaskObserver ? longTaskDurations.length : null,
      totalMs: longTaskObserver ? round(longTaskDurations.reduce((total, value) => total + value, 0)) : null,
      maxMs: longTaskObserver ? round(longTaskDurations.length ? Math.max(...longTaskDurations) : 0) : null,
    },
    nodes: document.getElementsByTagName('*').length,
  };
});

type NavigationReport = Awaited<ReturnType<typeof runBenchmarkSuites>> & {
  parsers: { m3u: { channels: number }; derivedIndexes: { channels: number }; xmltv: { programmes: number } };
  search: { programTotalSize?: string };
};

export function assertBenchmarkScale(suites: BenchmarkSuites, scale: number) {
  const report = suites as NavigationReport;
  const closeTo = (actual: string | undefined, expected: number, tolerance = 0) => {
    const numeric = parseFloat(String(actual).replace(/_/g, ''));
    if (Math.abs(numeric - expected) > tolerance) {
      throw new Error(`Expected extent ${String(expected)}, received ${actual}`);
    }
  };
  const bounded = (name: string, count: number, limit: number) => {
    if (!(count > 0 && count < limit)) {
      throw new Error(`${name} mounted ${String(count)} nodes; expected 1-${String(limit - 1)}`);
    }
  };
  bounded('Channel List', report.channelList.rendered, 60);
  if (report.recentlyWatched.rendered !== 50) {
    throw new Error(
      `Recently Watched mounted ${String(report.recentlyWatched.rendered)} rows; expected 50`,
    );
  }
  bounded('Sidebar', report.sidebar.rendered, 60);
  if (report.sidebar.logoReveal.initialSpacers < 2
      || report.sidebar.logoReveal.initialImages !== 0
      || report.sidebar.logoReveal.invalidImages !== 0
      || report.sidebar.logoReveal.revealed < 2
      || report.sidebar.logoReveal.maxPerFrame > 1) {
    throw new Error(
      `Sidebar logo reveal did not remain blank and frame-paced: ${JSON.stringify(
        report.sidebar.logoReveal,
      )}`,
    );
  }
  bounded('EPG channels', report.epg.renderedChannels, 50);
  bounded('EPG programs', report.epg.renderedPrograms, 40);
  bounded('Movies', report.movies.rendered, 60);
  bounded('Series', report.series.rendered, 60);
  bounded('Episodes', report.series.episodes.rendered, 20);
  bounded('Search programs', report.search.xtream.renderedPrograms, 30);
  assertSearchIndexSamples('Xtream', report.search.xtream);
  if (!report.interactions.wheelToDpad.focusedConnected) {
    throw new Error('Wheel-to-D-pad focus is detached');
  }
  if (!report.interactions.epgChannelTransition.selected
      || report.interactions.epgChannelTransition.renderedPrograms < 1) {
    throw new Error('EPG channel transition did not render its schedule');
  }
  if (report.interactions.epgDateTitles.length !== 3
      || new Set(report.interactions.epgDateTitles).size !== 3) {
    throw new Error('EPG date transition coverage is incomplete');
  }
  const sparse = report.interactions.sparseSearch;
  if (sparse.channels !== 1 || sparse.movies !== 1 || sparse.programs !== 1) {
    throw new Error('Sparse search did not retain exactly one result per collection');
  }
  const expectedGroupCounts: Record<string, number> = {
    'builtin:all': scale,
    'source:Group 1': Math.ceil((scale - 1) / 100),
    'source:Small Group': 1,
  };
  if (report.interactions.groupSwitching.states.length !== 9
      || report.interactions.groupSwitching.states.some((state) =>
        state.rendered < 1 || state.channels !== expectedGroupCounts[state.group])) {
    throw new Error('Repeated group switching rendered an incorrect collection');
  }
  if (!report.stress.documentAlive) {
    throw new Error('App document terminated during the benchmark');
  }
  if (report.stress.heartbeats < 1) {
    throw new Error('Event-loop watchdog did not run');
  }
  if (report.stress.maxEventLoopGapMs >= report.stress.freezeThresholdMs) {
    throw new Error(
      `Event loop froze for ${String(report.stress.maxEventLoopGapMs)}ms`,
    );
  }
  if (report.parsers.m3u.channels !== scale
      || report.parsers.derivedIndexes.channels !== scale
      || report.parsers.xmltv.programmes !== scale) {
    throw new Error('Raw parser benchmark did not produce the requested scale');
  }
  closeTo(report.channelList.totalSize, scale * 88);
  if (!report.recentlyWatched.liveRendered || !report.recentlyWatched.catchupRendered) {
    throw new Error('Recently Watched did not render both mixed-height row types');
  }
  closeTo(report.sidebar.totalSize, scale * 88);
  closeTo(report.epg.channelTotalSize, scale * 72);
  closeTo(report.epg.programTotalSize, scale * 80, 2048);
  // All Categories lists every category in the grid sidebar, empty ones
  // included: a 60px row plus its 6px gap each.
  closeTo(report.movies.categoryTotalSize, scale * 66, 66);
  // Beside the sidebar the grid fits six columns of 395px rows.
  closeTo(report.movies.totalSize, Math.ceil(scale / 6) * 395, 32);
  closeTo(report.series.totalSize, Math.ceil(scale / 6) * 395, 32);
  closeTo(report.series.episodes.totalSize, scale * 138);
  closeTo(report.search.programTotalSize, scale * 109);
}
