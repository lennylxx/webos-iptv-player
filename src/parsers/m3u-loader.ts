import type { Channel, ParsedPlaylist } from '../types';
import {
  M3UStreamParser,
  parseM3UBytes,
  type M3UParseOptions,
} from './m3u-parser';
import {
  createXtreamLiveMatcher,
} from '../utils/xtream-live-match';
import { createLogger } from '../utils/logger';
import { FetchSession, FetchStopError, progressTimeouts } from '../utils/fetch-session';
import { channelExactStreamIdentity } from '../utils/channel-identity';
import { createGroupNameMatcher, type XtreamGroupNameFilter } from '../utils/xtream-category-filter';
import { runAppWorkerTask } from '../workers/app-worker-client';
import type {
  M3UBatchProgress,
  M3UWorkerChunk,
  M3UWorkerRequest,
  M3UWorkerResponse,
  XtreamCatchupCounts,
  XtreamCatchupRequest,
} from '../workers/tasks';
import type { XtreamLiveReference } from '../utils/xtream-live-match';
import {
  loadServerClockResult,
  type XtreamLiveStream,
  type XtreamServerClock,
  type XtreamServerClockResult,
} from '../services/xtream-client';
import { xtreamCatchupSource } from '../utils/xtream-url';
import { catchupStringSharer } from '../utils/catchup-strings';
import { catchupYieldsToArchive, clearDerivedCatchup, revokeInheritedCatchup } from '../utils/catchup-url';
import { CONFIG } from '../config';
import { heldLiveStreams, holdBatches } from '../workers/held-values';
import { holdWorkerValue } from '../services/worker-held-records';
import { channelRows, LIVE_BLOCK_SIZE, packChannels } from '../services/live-channel-block';

export type M3ULoadResult = M3UWorkerResponse;
export interface M3ULoadProgress {
  inputBytes: number;
  totalBytes?: number;
  chunks: number;
  channelsProcessed: number;
  channelsKept: number;
  channelsDropped: number;
}
const log = createLogger('M3ULoad');
const PROGRESS_INTERVAL_BYTES = 8 * 1024 * 1024;
const activeLoads = new Map<string, FetchSession>();
let nextLoadToken = 1;

export function cancelM3ULoad(token: string): void {
  activeLoads.get(token)?.stop('cancelled');
}

export async function fetchAndParseM3U(
  url: string,
  timeout = 30000,
  liveStreams?: XtreamLiveStream[],
  xtreamBaseUrl = '',
  onProgress?: (progress: M3ULoadProgress) => void,
  groupFilter?: XtreamGroupNameFilter,
  playlistId?: string,
  holdChannels = false,
  xtreamCatchup?: XtreamCatchupRequest,
  onChannels?: (channels: Channel[]) => void,
  signal?: AbortSignal,
  heldLive?: { token: string; kept: number },
): Promise<M3ULoadResult> {
  if (signal?.aborted) throw new FetchStopError('cancelled');
  const inWorker = typeof Worker !== 'undefined';
  const started = Date.now();
  const token = signal ? `m3u-${String(nextLoadToken++)}` : undefined;
  const filter = liveStreams !== undefined
    ? 'live_catalog'
    : xtreamBaseUrl
      ? 'unavailable'
      : 'none';
  log.info(
    'M3U stream load started',
    'event=playlist.m3u.load.started',
    `filter=${filter}`,
    `items=${String(heldLive?.kept ?? liveStreams?.length ?? 0)}`,
    `timeoutMs=${String(timeout)}`,
  );
  const request: M3UWorkerRequest = {
    url,
    timeout,
    ...(heldLive ? { liveToken: heldLive.token } : {}),
    xtreamLive: !heldLive && liveStreams
      ? liveStreams.map(stream => {
          const ref: XtreamLiveReference = { streamId: stream.streamId, directSource: stream.directSource };
          if (stream.directExactOnly) ref.directExactOnly = true;
          if (stream.archive) {
            ref.archive = true;
            ref.archiveDurationDays = stream.archiveDurationDays;
          }
          if (stream.isAdult) ref.isAdult = true;
          return ref;
        })
      : undefined,
    ...(xtreamBaseUrl ? { xtreamBaseUrl } : {}),
    ...(groupFilter ? { xtreamGroupFilter: groupFilter } : {}),
    ...(playlistId !== undefined ? { playlistId } : {}),
    ...(holdChannels && inWorker ? { holdChannels } : {}),
    ...(holdChannels && inWorker && playlistId && (!xtreamBaseUrl || (liveStreams && xtreamCatchup))
      ? { compactChannels: true } : {}),
    ...(liveStreams && xtreamCatchup ? { xtreamCatchup } : {}),
    ...(token ? { token } : {}),
  };
  const cancel = (): void => {
    if (!token) return;
    if (!inWorker) cancelM3ULoad(token);
    else runAppWorkerTask('m3u.load.cancel', { token }).catch(() => undefined);
  };
  const channelBatches: Channel[] = [];
  const ids = playlistId === undefined ? [] : [playlistId];
  const shareFields = channelFieldSharer(playlistId === undefined ? null : ids);
  let revokedBefore = 0;
  // In place, so every surface shows it on its next render; the next batch's
  // arrival renders the lists. Repeats are harmless.
  const revokeArrived = (before: number): void => {
    const end = Math.min(before, channelBatches.length);
    for (let i = revokedBefore; i < end; i++) revokeInheritedCatchup(channelBatches[i]);
    revokedBefore = Math.max(revokedBefore, end);
  };
  const handleChunk = (chunk: M3UWorkerChunk): void => {
    if (chunk.kind === 'catchupRevoked') {
      revokeArrived(chunk.before);
      return;
    }
    if (chunk.kind === 'channels' || chunk.kind === 'channelBlock') {
      if (chunk.kind === 'channelBlock') chunk.block.exceptions.forEach(shareFields);
      const batch = chunk.kind === 'channelBlock' ? channelRows(chunk.block, ids) : chunk.channels;
      if (chunk.kind === 'channels') batch.forEach(shareFields);
      // No spread: a large chunk would overflow the call stack.
      for (const channel of batch) channelBatches.push(channel);
      onChannels?.(batch);
    } else {
      log.info(
        'M3U stream load progress',
        'event=playlist.m3u.load.progress',
        `bytes=${String(chunk.inputBytes)}`,
        `chunks=${String(chunk.chunks)}`,
        `emitted=${String(chunk.channelsEmitted)}`,
        `dropped=${String(chunk.channelsDropped)}`,
      );
    }
    onProgress?.({
      inputBytes: chunk.inputBytes,
      ...(chunk.totalBytes ? { totalBytes: chunk.totalBytes } : {}),
      chunks: chunk.chunks,
      channelsProcessed: chunk.channelsEmitted + chunk.channelsDropped,
      channelsKept: chunk.channelsEmitted,
      channelsDropped: chunk.channelsDropped,
    });
  };
  let result: M3UWorkerResponse;
  signal?.addEventListener('abort', cancel);
  try {
    result = inWorker
      ? await runAppWorkerTask('m3u.load', request, handleChunk)
      : await fetchAndParseM3UInWorker(request, handleChunk);
  } catch (error) {
    // The caller stopped it: not a failure to report.
    if (signal?.aborted) throw error;
    const details = m3uWorkerFailureDetails(error);
    log.error(
      'M3U stream load failed',
      'event=playlist.m3u.load.failed',
      `stage=${details?.stage ?? 'worker'}`,
      `reason=${details?.reason ?? 'exception'}`,
      `filter=${details?.filter ?? filter}`,
      `bytes=${String(details?.inputBytes ?? 0)}`,
      `chunks=${String(details?.chunks ?? 0)}`,
      `elapsedMs=${String(details?.elapsedMs ?? Date.now() - started)}`,
      error,
    );
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
  if (result.catchupRevokedBefore) revokeArrived(result.catchupRevokedBefore);
  result.data.channels.forEach(shareFields);
  onChannels?.(result.data.channels);
  if (channelBatches.length) {
    result.data.channels = channelBatches.concat(result.data.channels);
  }
  if (result.held) holdWorkerValue(result.data.channels, result.held, false);
  log.info(
    'M3U stream loaded',
    'event=playlist.m3u.load.completed',
    `transport=${result.metrics.transport}`,
    `filter=${result.metrics.filter}`,
    `bytes=${String(result.metrics.inputBytes)}`,
    `chunks=${String(result.metrics.chunks)}`,
    `kept=${String(result.metrics.channelsKept)}`,
    `dropped=${String(result.metrics.channelsDropped)}`,
    `elapsedMs=${String(result.metrics.elapsedMs)}`,
  );
  return result;
}

interface M3UWorkerFailureDetails {
  stage: string;
  reason: 'cancelled' | 'timeout' | 'http' | 'exception';
  filter: M3UWorkerResponse['metrics']['filter'];
  inputBytes: number;
  chunks: number;
  elapsedMs: number;
}

class M3UWorkerError extends Error {
  constructor(
    message: string,
    readonly details: M3UWorkerFailureDetails,
  ) {
    super(message);
    this.name = 'M3UWorkerError';
  }
}

function m3uWorkerFailureDetails(error: unknown): M3UWorkerFailureDetails | null {
  if (!(error instanceof Error) || !('details' in error)) return null;
  const details = error.details;
  if (!details || typeof details !== 'object') return null;
  const value = details as Record<string, unknown>;
  const filter = value.filter;
  const reason = value.reason;
  return typeof value.stage === 'string'
    && (reason === 'cancelled' || reason === 'timeout' || reason === 'http'
      || reason === 'exception')
    && (filter === 'none' || filter === 'unavailable' || filter === 'live_catalog')
    && typeof value.inputBytes === 'number'
    && typeof value.chunks === 'number'
    && typeof value.elapsedMs === 'number'
    ? {
        stage: value.stage,
        reason,
        filter,
        inputBytes: value.inputBytes,
        chunks: value.chunks,
        elapsedMs: value.elapsedMs,
      }
    : null;
}

export async function fetchAndParseM3UInWorker(
  request: M3UWorkerRequest,
  emitChunk?: (chunk: M3UWorkerChunk, transfer?: ArrayBuffer[]) => void,
): Promise<M3UWorkerResponse> {
  const started = Date.now();
  const references = request.liveToken ? heldLiveStreams(request.liveToken) : request.xtreamLive;
  if (references === null) throw new Error('Live catalog expired');
  const catchup: XtreamCatchupStamp | undefined = references && request.xtreamCatchup
    ? { ...request.xtreamCatchup, clock: null }
    : undefined;
  const liveFilters = createXtreamM3ULiveFilters(
    references,
    request.xtreamBaseUrl,
    request.xtreamGroupFilter,
    catchup,
  );
  let emittedChannels = 0;
  let keptEmitted = 0;
  let catchupRevokedBefore = 0;
  const playlistIds = request.playlistId === undefined ? null : [request.playlistId];
  const seen = playlistIds ? new Set<string>() : null;
  let duplicates = 0;
  const held: Channel[][] | null = request.holdChannels ? [] : null;
  const holdBatch = (channels: Channel[]): void => {
    if (held && channels.length) held.push(channels);
  };
  // Kept here so the UI thread can merge a single playlist without hashing it.
  const uniqueStreams = (channels: Channel[]): Channel[] => {
    if (!seen || !playlistIds) return channels;
    let kept = 0;
    for (const ch of channels) {
      const identity = channelExactStreamIdentity(ch);
      if (seen.has(identity)) {
        duplicates++;
        liveFilters.dropDuplicate?.(ch);
        continue;
      }
      seen.add(identity);
      ch.playlistIds = playlistIds;
      channels[kept++] = ch;
    }
    channels.length = kept;
    return channels;
  };
  let inputBytes = 0;
  let totalBytes = 0;
  let chunks = 0;
  let nextProgressBytes = PROGRESS_INTERVAL_BYTES;
  let reportedInputBytes = -1;
  let reportedChannelsEmitted = -1;
  let reportedChannelsDropped = -1;
  const options: M3UParseOptions = {
    ...(liveFilters.streamLocationPrefilter
      ? { streamLocationPrefilter: liveFilters.streamLocationPrefilter }
      : {}),
    ...(liveFilters.channelPostfilter
      ? { channelPostfilter: liveFilters.channelPostfilter }
      : {}),
    onCatchupInheritanceRevoked: () => {
      // Every channel sent so far came before the revoking one.
      catchupRevokedBefore = keptEmitted;
      if (keptEmitted) emitChunk?.({ kind: 'catchupRevoked', before: keptEmitted });
      if (held) {
        for (const batch of held) {
          for (const channel of batch) revokeInheritedCatchup(channel);
        }
      }
    },
    ...(emitChunk
      ? {
          channelBatchSize: LIVE_BLOCK_SIZE,
          onChannelBatch: (channels: Channel[]) => {
            emittedChannels += channels.length;
            const kept = uniqueStreams(channels);
            keptEmitted += kept.length;
            const progress = {
              inputBytes,
              ...(totalBytes ? { totalBytes } : {}),
              chunks,
              channelsEmitted: emittedChannels,
              channelsDropped: liveFilters.getDroppedCount(),
            };
            holdBatch(kept);
            const block = request.compactChannels && request.playlistId && keptEmitted > LIVE_BLOCK_SIZE
              ? packChannels(kept, request.playlistId) : null;
            if (block) {
              emitChunk({ kind: 'channelBlock', block, ...progress }, [block.ends.buffer, block.days.buffer]);
            } else {
              emitChunk({ kind: 'channels', channels: kept, ...progress });
            }
            rememberProgress(progress);
          },
        }
      : {}),
  };
  const session = new FetchSession(request.url, progressTimeouts(request.timeout));
  if (request.token) activeLoads.set(request.token, session);
  // The clock request runs alongside the playlist fetch and stops with it.
  const clockStop = new AbortController();
  let clockSettled: XtreamServerClockResult | null = null;
  const clockReady = loadXtreamCatchupClock(
    references,
    request.xtreamCatchup,
    clockStop.signal,
  ).then(result => (clockSettled = result));
  let transport: M3UWorkerResponse['metrics']['transport'] = 'stream';
  let stage = 'fetch';
  try {
    const response = await session.open();
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${response.statusText}`);
    if (catchup) {
      // The clock wait doesn't count against the playlist's own timeout.
      const resume = session.pause();
      catchup.clock = (await awaitCatchupClock(clockReady))?.clock ?? null;
      resume();
    }
    totalBytes = decodedResponseLength(response.headers);
    stage = 'read';
    let data: ParsedPlaylist;
    if (!session.streaming) {
      transport = 'array_buffer';
      const bytes = await session.readAll();
      inputBytes = bytes.length;
      chunks = bytes.length ? 1 : 0;
      emitM3UProgress();
      stage = 'decode_parse';
      data = parseM3UBytes(bytes, request.url, options);
    } else {
      const parser = new M3UStreamParser(request.url, options);
      const decoder = new PlaylistStreamDecoder(text => parser.write(text));
      while (true) {
        stage = 'read';
        const next = await session.read(64 * 1024);
        if (next.done) break;
        if (!next.value?.length) continue;
        inputBytes += next.value.length;
        chunks++;
        emitM3UProgress();
        stage = 'decode_parse';
        decoder.write(next.value);
      }
      stage = 'decode_parse';
      decoder.finish();
      stage = 'finish';
      data = parser.finish();
    }
    emitM3UProgress(true);
    const channelsKept = data.channels.length + emittedChannels;
    data.channels = uniqueStreams(data.channels);
    holdBatch(data.channels);
    return {
      data,
      ...(held?.length ? { held: { token: holdBatches(held) } } : {}),
      ...(catchupRevokedBefore ? { catchupRevokedBefore } : {}),
      metrics: {
        transport,
        filter: liveFilters.mode,
        inputBytes,
        chunks,
        channelsKept,
        channelsDropped: liveFilters.getDroppedCount(),
        ...(seen ? { duplicates } : {}),
        ...(liveFilters.catchupCounts
          ? { catchup: liveFilters.catchupCounts(clockSettled) }
          : {}),
        elapsedMs: Date.now() - started,
      },
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new M3UWorkerError(message, {
      stage,
      reason: session.stopReason
        ? session.stopReason
        : stage === 'fetch' && message.startsWith('HTTP ')
          ? 'http'
          : 'exception',
      filter: liveFilters.mode,
      inputBytes,
      chunks,
      elapsedMs: Date.now() - started,
    });
  } finally {
    if (request.token) activeLoads.delete(request.token);
    session.close();
    clockStop.abort();
  }

  function emitM3UProgress(force = false): void {
    if (!emitChunk || (!force && inputBytes < nextProgressBytes)) return;
    const progress: M3UWorkerChunk = {
      kind: 'progress',
      inputBytes,
      ...(totalBytes ? { totalBytes } : {}),
      chunks,
      channelsEmitted: emittedChannels,
      channelsDropped: liveFilters.getDroppedCount(),
    };
    if (force
      && progress.inputBytes === reportedInputBytes
      && progress.channelsEmitted === reportedChannelsEmitted
      && progress.channelsDropped === reportedChannelsDropped) return;
    emitChunk(progress);
    rememberProgress(progress);
    while (nextProgressBytes <= inputBytes) {
      nextProgressBytes += PROGRESS_INTERVAL_BYTES;
    }
  }

  function rememberProgress(chunk: M3UBatchProgress): void {
    reportedInputBytes = chunk.inputBytes;
    reportedChannelsEmitted = chunk.channelsEmitted;
    reportedChannelsDropped = chunk.channelsDropped;
  }
}

interface XtreamM3ULiveFilters {
  mode: M3UWorkerResponse['metrics']['filter'];
  streamLocationPrefilter?: (location: string) => boolean;
  channelPostfilter?: (channel: Channel) => boolean;
  getDroppedCount(): number;
  catchupCounts?: (clock: XtreamServerClockResult | null) => XtreamCatchupCounts;
  dropDuplicate?: (channel: Channel) => void;
}

export interface XtreamCatchupStamp extends XtreamCatchupRequest {
  /** Filled in once the panel answers, before the first channel is parsed. */
  clock: XtreamServerClock | null;
}

/** The panel clock for catch-up times; fetched only when a stream is archived. */
export async function loadXtreamCatchupClock(
  references?: readonly XtreamLiveReference[],
  catchup?: XtreamCatchupRequest,
  signal?: AbortSignal,
): Promise<XtreamServerClockResult> {
  if (!references || !catchup || signal?.aborted
    || !references.some(reference => reference.archive)) {
    return { clock: null };
  }
  try {
    return await loadServerClockResult(catchup.credentials, signal);
  } catch {
    return { clock: null, failure: 'request_failed' };
  }
}

/** Waits at most `waitMs` more for the clock, so a slow panel can't hold up the
 *  playlist. A race, not an abort: Chromium 53 can't abort a stalled body. */
export function awaitCatchupClock<T>(
  ready: Promise<T>,
  waitMs: number = CONFIG.XTREAM.CATCHUP_CLOCK_WAIT_MS,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>(resolve => {
    timer = setTimeout(() => resolve(null), waitMs);
  });
  return Promise.race([ready, late]).then(clock => {
    clearTimeout(timer);
    return clock;
  });
}

export function createXtreamM3ULiveFilters(
  references?: XtreamLiveReference[],
  baseUrl = '',
  groupFilter?: XtreamGroupNameFilter,
  catchup?: XtreamCatchupStamp,
): XtreamM3ULiveFilters {
  let droppedChannels = 0;
  if (references === undefined) {
    const keepGroup = groupFilter ? createGroupNameMatcher(groupFilter) : null;
    return {
      mode: baseUrl ? 'unavailable' : 'none',
      ...(keepGroup
        ? {
            channelPostfilter: (channel: Channel) => {
              if (keepGroup(channel.group)) return true;
              droppedChannels++;
              return false;
            },
          }
        : {}),
      getDroppedCount: () => droppedChannels,
    };
  }

  const liveMatcher = createXtreamLiveMatcher(
    references,
    baseUrl,
  );
  const stampCatchup = catchup ? createXtreamCatchupStamper(references, liveMatcher.liveIds, catchup) : null;
  const adultIds = new Set(references.filter(stream => stream.isAdult).map(stream => stream.streamId));
  const exactOnly = new Set(references.filter(stream => stream.directExactOnly).map(stream => stream.directSource));
  return {
    mode: 'live_catalog',
    streamLocationPrefilter: location => {
      if (liveMatcher.streamLocationPrefilter(location)) return true;
      droppedChannels++;
      return false;
    },
    channelPostfilter: channel => {
      const streamId = liveMatcher.resolveStreamId(channel.url);
      if (!streamId) {
        droppedChannels++;
        return false;
      }
      stampCatchup?.stamp(channel, streamId);
      if (adultIds.has(streamId)) channel.sourceAttributes = { ...channel.sourceAttributes, adult: '1' };
      if (liveMatcher.directId(channel.url) === streamId) channel.xtreamDirect = true;
      if (exactOnly.has(channel.url)) channel.directExactOnly = true;
      channel.catchupStreamId = channel.catchupStreamId || streamId;
      channel.liveStreamId = streamId;
      return true;
    },
    getDroppedCount: () => droppedChannels,
    ...(stampCatchup
      ? { catchupCounts: stampCatchup.counts, dropDuplicate: stampCatchup.forget }
      : {}),
  };
}

function createXtreamCatchupStamper(
  references: readonly XtreamLiveReference[],
  knownIds: ReadonlySet<string>,
  catchup: XtreamCatchupStamp,
): {
  stamp(channel: Channel, streamId: string): void;
  forget(channel: Channel): void;
  counts(clock: XtreamServerClockResult | null): XtreamCatchupCounts;
} {
  const archived = new Map<string, XtreamLiveReference>();
  for (const reference of references) {
    if (reference.archive) archived.set(reference.streamId, reference);
  }
  const counts: XtreamCatchupCounts = {
    streams: catchup.catalogStreams ?? references.length,
    archived: catchup.catalogArchived ?? archived.size,
    enabled: 0,
    unmatched: 0,
    clock: 'missing',
  };
  // Counted once de-duplication keeps them, as the page's matching did.
  const enabled = new WeakSet<Channel>();
  return {
    stamp(channel, resolvedId) {
      if (!archived.size) {
        clearDerivedCatchup(channel);
        return;
      }
      // A provider id from the URL wins when the catalog knows it.
      const streamId = channel.catchupStreamId && knownIds.has(channel.catchupStreamId)
        ? channel.catchupStreamId
        : resolvedId;
      const stream = archived.get(streamId);
      if (!stream) {
        if (!streamId) counts.unmatched++;
        else clearDerivedCatchup(channel);
        return;
      }
      channel.catchupStreamId = streamId;
      channel.catchupAccountId = catchup.accountId;
      // Header defaults yield to the account's archive, as archive days do.
      if (!channel.catchupSource || catchupYieldsToArchive(channel)) {
        delete channel.catchupDerived;
        delete channel.catchupInherited;
        channel.catchup = 'xtream';
        channel.catchupSource = xtreamCatchupSource(
          catchup.credentials,
          streamId,
          catchup.output,
        );
        channel.catchupDays = stream.archiveDurationDays ?? 0;
        counts.enabled++;
        enabled.add(channel);
      }
      stampCatchupClock(channel, catchup.clock);
    },
    forget(channel) {
      if (enabled.delete(channel)) counts.enabled--;
    },
    counts(settled) {
      if (catchup.clock) return { ...counts, clock: 'ok' };
      if (settled?.clock) return { ...counts, clock: 'late', lateClock: settled.clock };
      if (!archived.size) return { ...counts };
      return { ...counts, clockFailure: settled ? settled.failure ?? 'no_server_info' : 'wait' };
    },
  };
}

export function stampCatchupClock(channel: Channel, clock: XtreamServerClock | null): void {
  if (clock?.timeZone) channel.catchupTimeZone = clock.timeZone;
  if (clock?.offsetMinutes != null) channel.catchupTimeOffsetMinutes = clock.offsetMinutes;
}

class PlaylistStreamDecoder {
  private prefix: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  private decoder: TextDecoder | null = null;

  constructor(private readonly consume: (text: string) => void) {}

  write(bytes: Uint8Array): void {
    if (!this.decoder) {
      this.prefix = appendBytes(this.prefix, bytes);
      if (!this.activate(false)) return;
      return;
    }
    this.emit(this.decoder.decode(bytes, { stream: true }));
  }

  finish(): void {
    if (!this.decoder) this.activate(true);
    if (this.decoder) this.emit(this.decoder.decode());
  }

  private activate(final: boolean): boolean {
    const detected = detectEncoding(this.prefix, final);
    if (!detected) return false;
    this.decoder = new TextDecoder(detected.encoding);
    this.emit(this.decoder.decode(this.prefix.subarray(detected.offset), { stream: true }));
    this.prefix = new Uint8Array(0);
    return true;
  }

  private emit(text: string): void {
    if (text) this.consume(text);
  }
}

function detectEncoding(
  bytes: Uint8Array,
  final: boolean,
): { encoding: string; offset: number } | null {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: 'utf-16le', offset: 2 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: 'utf-16be', offset: 2 };
  }
  if (bytes.length >= 3
      && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: 'utf-8', offset: 3 };
  }
  if (bytes.length && bytes[0] !== 0xef && bytes[0] !== 0xff && bytes[0] !== 0xfe) {
    return { encoding: 'utf-8', offset: 0 };
  }
  if (bytes.length >= 3 || final) return { encoding: 'utf-8', offset: 0 };
  return null;
}

function appendBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const joined = new Uint8Array(left.length + right.length);
  joined.set(left);
  joined.set(right, left.length);
  return joined;
}

// A compressed body's Content-Length counts the wire bytes, not the decoded
// bytes the reader yields, so only an uncompressed length is a total.
export function decodedResponseLength(headers: Headers | undefined): number {
  if (!headers) return 0;
  const encoding = (headers.get('content-encoding') || 'identity').trim().toLowerCase();
  if (encoding !== 'identity') return 0;
  const length = Number(headers.get('content-length'));
  return Number.isFinite(length) && length > 0 ? Math.floor(length) : 0;
}

// Structured clone preserves shared arrays within a message, not across batches.
function channelFieldSharer(playlistIds: string[] | null): (channel: Channel) => void {
  const shareCatchup = catchupStringSharer();
  return channel => {
    if (playlistIds) channel.playlistIds = playlistIds;
    shareCatchup(channel);
  };
}
