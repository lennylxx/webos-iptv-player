import type { RawParserBenchmarkOptions, DerivedIndexBenchmarkIo, XMLTVPipelineBenchmarkOptions, XMLTVPipelineBenchmarkIo, XMLTVCatalogBenchmark, XMLTVCatalogBenchmarkIo } from '../shared/types.ts';
import { startXMLTVBenchmarkServer, xmltvSource } from '../fixtures/xmltv.ts';

declare global {
  interface Window {
    __IPTV_CATALOG_BENCHMARK__?: {
      text: string; channelIds: string[]; channelNames: string[]; retained: unknown;
    };
    __IPTV_PIPELINE_BENCHMARK__?: unknown;
    __IPTV_PIPELINE_MEMORY__?: { done: boolean; result: unknown; error: string | null };
  }
}


export function runRawParserBenchmarks(options: RawParserBenchmarkOptions) {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Benchmark parser API is unavailable');
    const round = (value: number) => Math.round(value * 10) / 10;
    const two = (value: number) => `0${String(value)}`.slice(-2);
    const xmltvTime = (value: number) => {
      const date = new Date(value);
      return `${String(date.getUTCFullYear())}${two(date.getUTCMonth() + 1)}`
        + `${two(date.getUTCDate())}${two(date.getUTCHours())}`
        + `${two(date.getUTCMinutes())}${two(date.getUTCSeconds())} +0000`;
    };

    const m3uLines = ['#EXTM3U'];
    for (let index = 0; index < options.scale; index++) {
      m3uLines.push(
        `#EXTINF:-1 tvg-id="ch${String(index)}" group-title="Group ${String(index % 100)}",Channel ${String(index)}`,
        `http://host/${String(index)}`,
      );
    }
    const m3uText = m3uLines.join('\n');
    let started = performance.now();
    const m3uResult = api.parseM3U(m3uText);
    const m3uDuration = performance.now() - started;

    const base = Date.now() - 6 * 24 * 60 * 60 * 1000;
    const xmltvParts = [
      '<tv><channel id="ch1"><display-name>Alpha</display-name></channel>',
    ];
    for (let index = 0; index < options.scale; index++) {
      const start = base + index * 20_000;
      xmltvParts.push(
        `<programme start="${xmltvTime(start)}" stop="${xmltvTime(start + 20_000)}" channel="ch1">`,
        `<title>Program ${String(index)}</title><desc>Description ${String(index)}</desc></programme>`,
      );
    }
    xmltvParts.push('</tv>');
    const xmltvText = xmltvParts.join('');
    started = performance.now();
    const xmltvResult = api.parseXMLTV(xmltvText);
    const xmltvDuration = performance.now() - started;

    return {
      m3u: {
        durationMs: round(m3uDuration),
        bytes: m3uText.length,
        channels: m3uResult.channels,
        groups: m3uResult.groups || 0,
      },
      xmltv: {
        durationMs: round(xmltvDuration),
        bytes: xmltvText.length,
        channels: xmltvResult.channels,
        programmes: xmltvResult.programmes || 0,
      },
    };
}

export function prepareDerivedIndexBenchmark(options: RawParserBenchmarkOptions) {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Benchmark parser API is unavailable');
    return api.prepareDerivedIndexes(options.scale);
}

export function runDerivedIndexBenchmarkSample() {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Benchmark parser API is unavailable');
    return api.measureDerivedIndexes();
}

export function cleanupDerivedIndexBenchmark() {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Benchmark parser API is unavailable');
    api.clearDerivedIndexes();
}

export async function measureDerivedIndexBenchmark(options: RawParserBenchmarkOptions, io: DerivedIndexBenchmarkIo) {
    const sampleCount = 5;
    const round = (value: number) => Math.round(value * 10) / 10;
    await io.evaluate(prepareDerivedIndexBenchmark, options);
    try {
      await io.collectGarbage();
      await io.evaluate(runDerivedIndexBenchmarkSample, undefined);
      const samples = [];
      let latest;
      for (let index = 0; index < sampleCount; index++) {
        await io.collectGarbage();
        latest = await io.evaluate(runDerivedIndexBenchmarkSample, undefined);
        samples.push(latest.durationMs);
      }
      if (!latest) throw new Error('No derived index samples');
      const sorted = samples.slice().sort((a, b) => a - b);
      return {
        durationMs: round(sorted[Math.floor(sorted.length / 2)]),
        samplesMs: samples.map(round),
        channels: latest.channels,
        groups: latest.groups,
      };
    } finally {
      await io.evaluate(cleanupDerivedIndexBenchmark, undefined);
      await io.collectGarbage();
    }
}

/**
 * Build a provider-shaped guide once: many channels, realistic programme
 * bodies, and the subset of channels a playlist would keep. The feed and the
 * parse result are retained on `window` so the caller can force GC between
 * steps and attribute retained heap to each pass.
 */
export function prepareXMLTVCatalogBenchmark(options: RawParserBenchmarkOptions) {
    const two = (value: number) => `0${String(value)}`.slice(-2);
    const xmltvTime = (value: number) => {
      const date = new Date(value);
      return `${String(date.getUTCFullYear())}${two(date.getUTCMonth() + 1)}`
        + `${two(date.getUTCDate())}${two(date.getUTCHours())}`
        + `${two(date.getUTCMinutes())}${two(date.getUTCSeconds())} +0000`;
    };
    const sourceChannels = Math.max(2, Math.round(options.scale / 25));
    const slots = Math.max(1, Math.round(options.scale / sourceChannels));
    const keptChannels = Math.max(1, Math.round(sourceChannels * 0.15));
    const base = Date.now() - 6 * 24 * 60 * 60 * 1000;

    const parts = ['<tv>'];
    for (let index = 0; index < sourceChannels; index++) {
      parts.push(
        `<channel id="ch${String(index)}"><display-name>Channel ${String(index)}</display-name>`,
        `<icon src="http://host/logo/${String(index)}.png" /></channel>`,
      );
    }
    for (let index = 0; index < sourceChannels; index++) {
      for (let slot = 0; slot < slots; slot++) {
        const start = base + slot * 20_000;
        parts.push(
          `<programme start="${xmltvTime(start)}" stop="${xmltvTime(start + 20_000)}"`,
          ` channel="ch${String(index)}"><title>Program ${String(index)}-${String(slot)}</title>`,
          `<desc>Synthetic description for slot ${String(slot)} of channel ${String(index)}, `,
          'padded to the length a real guide carries so programme bodies cost ',
          'what they cost in production.</desc>',
          `<category>Category ${String(index % 12)}</category>`,
          `<icon src="http://host/img/${String(index)}-${String(slot)}.png" /></programme>`,
        );
      }
    }
    parts.push('</tv>');

    // Half the retained playlist carries no tvg-id, so it must match by name.
    const channelIds = [];
    const channelNames = [];
    for (let index = 0; index < keptChannels; index++) {
      if (index % 2 === 0) channelIds.push(`ch${String(index)}`);
      channelNames.push(`channel ${String(index)}`);
    }

    const state = { text: parts.join(''), channelIds, channelNames, retained: null };
    window.__IPTV_CATALOG_BENCHMARK__ = state;
    return {
      bytes: state.text.length,
      sourceChannels,
      keptChannels,
      programmes: sourceChannels * slots,
    };
}

export function runXMLTVCatalogPass(options: { filtered: boolean }) {
    const api = window.__IPTV_BENCHMARK__;
    const state = window.__IPTV_CATALOG_BENCHMARK__;
    if (!api || !state) throw new Error('Catalog benchmark was not prepared');
    const filter = options.filtered
      ? {
          channelIds: state.channelIds,
          channelNames: state.channelNames,
          retainChannelCatalog: true,
        }
      : undefined;
    const started = performance.now();
    const result = api.parseXMLTV(state.text, filter);
    const durationMs = performance.now() - started;
    state.retained = result.retained;
    return {
      durationMs: Math.round(durationMs * 10) / 10,
      channels: result.channels,
      catalogChannels: result.catalogChannels || result.channels,
      programmes: result.programmes || 0,
      programmesSeen: result.programmesSeen || 0,
    };
}

export async function runXMLTVPipelineTimingBenchmark(options: XMLTVPipelineBenchmarkOptions) {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Parser benchmark bundle was not installed');
    let active = true;
    let frameRequest = 0;
    let previousFrame = performance.now();
    let maxFrameGapMs = 0;
    const observeFrame = (timestamp: number) => {
      maxFrameGapMs = Math.max(maxFrameGapMs, timestamp - previousFrame);
      previousFrame = timestamp;
      if (active) frameRequest = requestAnimationFrame(observeFrame);
    };
    frameRequest = requestAnimationFrame(observeFrame);
    let result;
    try {
      result = await api.loadXMLTV(options.url, {
        channelIds: options.channelIds,
        channelNames: options.channelNames,
        retainChannelCatalog: true,
      });
      await new Promise((resolve) => requestAnimationFrame(resolve));
    } finally {
      active = false;
      cancelAnimationFrame(frameRequest);
    }
    return {
      durationMs: Math.round(result.durationMs * 10) / 10,
      maxFrameGapMs: Math.round(maxFrameGapMs * 10) / 10,
      retention: result.retention,
      droppedBudget: result.droppedBudget,
      channels: result.channels,
      catalogChannels: result.catalogChannels,
      programmes: result.programmes,
      programmesSeen: result.programmesSeen,
    };
}

export function startXMLTVPipelineMemoryBenchmark(options: XMLTVPipelineBenchmarkOptions) {
    const api = window.__IPTV_BENCHMARK__;
    if (!api) throw new Error('Parser benchmark bundle was not installed');
    window.__IPTV_PIPELINE_MEMORY__ = { done: false, result: null, error: null };
    void api.loadXMLTV(options.url, {
      channelIds: options.channelIds,
      channelNames: options.channelNames,
      retainChannelCatalog: true,
    }).then((result) => {
      window.__IPTV_PIPELINE_BENCHMARK__ = result.retained;
      window.__IPTV_PIPELINE_MEMORY__ = { done: true, result, error: null };
    }).catch((error) => {
      window.__IPTV_PIPELINE_MEMORY__ = {
        done: true,
        result: null,
        error: error instanceof Error ? error.message : String(error),
      };
    });
}

export function inspectXMLTVPipelineMemoryBenchmark() {
    return window.__IPTV_PIPELINE_MEMORY__;
}

export function releaseXMLTVPipelineBenchmark() {
    window.__IPTV_PIPELINE_BENCHMARK__ = undefined;
    window.__IPTV_PIPELINE_MEMORY__ = undefined;
}

export function inspectXMLTVWorkerRunning() {
    return window.__IPTV_BENCHMARK__?.workerRunning() === true;
}

export function releaseXMLTVCatalogPass() {
    const state = window.__IPTV_CATALOG_BENCHMARK__;
    if (state) state.retained = null;
    return { released: true };
}

export function disposeXMLTVCatalogBenchmark() {
    window.__IPTV_CATALOG_BENCHMARK__ = undefined;
    return { disposed: true };
}

/**
 * Drive the catalog passes from the runner so each parse can be bracketed by a
 * forced GC and a heap reading; retained heap is the point of the filter.
 */
export async function measureXMLTVCatalogBenchmark(scale: number, io: XMLTVCatalogBenchmarkIo) {
  const meta = await io.evaluate(prepareXMLTVCatalogBenchmark, { scale });
  const pass = async (filtered: boolean) => {
    await io.collectGarbage();
    const before = await io.heapUsed();
    const result = await io.evaluate(runXMLTVCatalogPass, { filtered });
    await io.collectGarbage();
    const retainedBytes = (await io.heapUsed()) - before;
    await io.evaluate(releaseXMLTVCatalogPass, undefined);
    return { ...result, retainedBytes };
  };
  const unfiltered = await pass(false);
  const filtered = await pass(true);
  await io.evaluate(disposeXMLTVCatalogBenchmark, undefined);
  await io.collectGarbage();
  return {
    bytes: meta.bytes,
    sourceChannels: meta.sourceChannels,
    keptChannels: meta.keptChannels,
    unfiltered,
    filtered,
    speedup: unfiltered.durationMs / filtered.durationMs,
    retainedHeapReductionPct: unfiltered.retainedBytes > 0
      ? (1 - filtered.retainedBytes / unfiltered.retainedBytes) * 100
      : 0,
  };
}

export async function measureXMLTVPipelineBenchmark(options: XMLTVPipelineBenchmarkOptions, io: XMLTVPipelineBenchmarkIo) {
  const timed = await io.evaluate(runXMLTVPipelineTimingBenchmark, options);
  await io.collectGarbage();
  await io.delay(25);
  await io.collectGarbage();
  const stopProcessMemorySampling = io.startProcessMemorySampling
    ? await io.startProcessMemorySampling()
    : null;
  let processMemory = null;
  let memorySamples;
  let state;
  try {
    await io.collectGarbage();
    memorySamples = [await io.memoryUsed()];
    await io.evaluate(startXMLTVPipelineMemoryBenchmark, options);
    while (true) {
      await io.collectGarbage();
      memorySamples.push(await io.memoryUsed());
      state = await io.evaluate(inspectXMLTVPipelineMemoryBenchmark, undefined);
      if (!state) throw new Error('Missing XMLTV pipeline memory sample');
      if (state.done) break;
      await io.delay(10);
    }
    await io.collectGarbage();
    memorySamples.push(await io.memoryUsed());
  } finally {
    if (stopProcessMemorySampling) {
      processMemory = await stopProcessMemorySampling();
    }
  }
  if (state.error) throw new Error(`XMLTV memory benchmark failed: ${state.error}`);
  const total = (sample: Awaited<ReturnType<XMLTVPipelineBenchmarkIo['memoryUsed']>>) =>
    sample.usedSize
      + (sample.embedderHeapUsedSize || 0)
      + (sample.backingStorageSize || 0);
  const totals = memorySamples.map(total);
  const startMemoryBytes = totals[0];
  const peakMemoryBytes = Math.max(...totals);
  const averageMemoryBytes = totals.reduce((sum, value) => sum + value, 0)
    / totals.length;
  const mib = (bytes: number) => Math.round(bytes / 1_048_576 * 100) / 100;
  await io.evaluate(releaseXMLTVPipelineBenchmark, undefined);
  await io.collectGarbage();
  await io.delay(1100);
  const workerTerminatedAfterIdle = !(await io.evaluate(inspectXMLTVWorkerRunning, undefined));
  if (!workerTerminatedAfterIdle) {
    throw new Error('XMLTV worker remained active after its idle timeout');
  }
  return {
    ...timed,
    memoryScope: 'page heap; excludes worker transient heap, includes cloned retained result',
    transientParseHeapIncluded: false,
    workerTerminatedAfterIdle,
    compressedBytes: options.compressedBytes,
    uncompressedBytes: options.uncompressedBytes,
    samples: memorySamples.length,
    startMemoryMiB: mib(startMemoryBytes),
    peakMemoryMiB: mib(peakMemoryBytes),
    averageMemoryMiB: mib(averageMemoryBytes),
    peakMemoryDeltaMiB: mib(peakMemoryBytes - startMemoryBytes),
    averageMemoryDeltaMiB: mib(averageMemoryBytes - startMemoryBytes),
    peakV8HeapMiB: mib(Math.max(...memorySamples.map(sample => sample.usedSize))),
    peakEmbedderHeapMiB: mib(Math.max(
      ...memorySamples.map(sample => sample.embedderHeapUsedSize || 0),
    )),
    peakBackingStorageMiB: mib(Math.max(
      ...memorySamples.map(sample => sample.backingStorageSize || 0),
    )),
    ...processMemory,
  };
}

export async function measureHostedXMLTVPipelineBenchmark(options: {
    scale: number;
    deviceIp: string;
    chunkBytes?: number;
    chunkDelayMs?: number;
    advertisedHost?: string;
    port?: number;
  }, io: XMLTVPipelineBenchmarkIo) {
  const source = xmltvSource(options.scale);
  const server = await startXMLTVBenchmarkServer(options.deviceIp, source.body, options);
  try {
    return await measureXMLTVPipelineBenchmark(source.options(server.url), io);
  } finally {
    await server.close();
  }
}

export function assertXMLTVCatalogBenchmark(catalog: XMLTVCatalogBenchmark) {
  if (catalog.unfiltered.channels !== catalog.sourceChannels
      || catalog.filtered.programmesSeen !== catalog.unfiltered.programmes) {
    throw new Error('Filtered XMLTV benchmark did not read the same source feed');
  }
  if (catalog.filtered.channels !== catalog.keptChannels
      || catalog.filtered.catalogChannels !== catalog.sourceChannels
      || catalog.filtered.programmes >= catalog.unfiltered.programmes) {
    throw new Error('XMLTV channel filter did not retain the expected playlist subset');
  }
  if (!(catalog.filtered.retainedBytes < catalog.unfiltered.retainedBytes)) {
    throw new Error('Filtered XMLTV parse did not reduce retained heap');
  }
}
