import { parseMpd } from '../parsers/mpd-manifest';
import type { DashSubtitleSegment, ManifestSubtitle } from '../types';
import { parseWebVTT, type VttCue } from '../utils/webvtt';
import { createLogger } from '../utils/logger';
import { fetchTextResult, type TextResult } from '../utils/fetch-helper';
import { CONFIG } from '../config';
import { t } from '../i18n';
import { SAME_TIME_S, WebVttCueTrack } from './webvtt-cue-track';

const log = createLogger('DashSubs');
const POLL_MS = 2000;
const ABSENT = [403, 404, 410]; // some stores answer 403 for a file they lack
const MAX_ABSENT = 3; // segments still to play, before a poll gives up
const EARLY_404_S = 12; // a CDN may keep a 404 for ten seconds; a poll adds two
const CUE_RETENTION_S = 30;

interface SeenSegment {
  end: number; // without timing, the position when a manifest last listed it
  cues: VTTCue[] | null; // null until it has loaded
  blockedPoll?: boolean;
}

export class DashSubtitles {
  private video: HTMLVideoElement | null = null;
  private cueTrack = new WebVttCueTrack();
  private timer: ReturnType<typeof setInterval> | null = null;
  // A segment leaves together with its cues, by playback position: polls overlap, so
  // no one manifest tells which segments another poll still needs.
  private seen = new Map<string, SeenSegment>();
  private requests: AbortController | null = null; // aborted on stop(), releasing held reads
  private gen = 0;
  private _active = false;
  private clock: (() => number) | null = null;
  // Track guesses by cue, not text: the same words may really recur at the guessed time.
  private guesses = new Map<VTTCue, { original: VttCue; start: number }>();
  private manifestText: string | undefined;
  private onUnavailable: ((reason: string) => void) | null = null;
  private loadedSegment = false;

  get active(): boolean {
    return this._active;
  }

  async start(
    video: HTMLVideoElement,
    manifestUrl: string,
    want?: { name?: string; lang?: string },
    // Another pipeline's playback clock, when the element plays a placeholder.
    clock?: () => number,
    // The MPD already read, at manifestUrl, when the page cannot read it again.
    manifestText?: string,
    // Called once, after stopping, when the rendition can never render.
    onUnavailable?: (reason: string) => void,
  ): Promise<void> {
    this.stop();
    const gen = ++this.gen;
    this.requests = new AbortController();
    this.video = video;
    this.clock = clock ?? null;
    this.manifestText = manifestText;
    this.onUnavailable = onUnavailable ?? null;
    this.loadedSegment = false;
    try {
      const subtitle = await this.loadSubtitle(manifestUrl, want, gen);
      if (gen !== this.gen || !subtitle) return;
      this._active = true;
      this.cueTrack.attach(video, t('player.subtitles'), subtitle.lang || 'und', this.clock ?? undefined);
      log.info('subtitles on:', 'format=webvtt', 'source=dash');
      await this.refresh(manifestUrl, want, gen);
      if (gen === this.gen) {
        const rolling = subtitle.dash?.needsManifestRefresh;
        let position = this.now();
        let idleMs = 0;
        this.timer = setInterval(() => {
          // A rolling manifest keeps adding segments while a paused playback clock can't retire them.
          if (rolling) {
            const now = this.now();
            idleMs = now === position ? idleMs + POLL_MS : 0;
            position = now;
            if (idleMs >= CUE_RETENTION_S * 1000) return;
          }
          void this.refresh(manifestUrl, want, gen);
        }, POLL_MS);
      }
    } catch (e) {
      this._active = false;
      log.warn('subtitles start failed:', e);
    }
  }

  stop(): void {
    this.gen++;
    this._active = false;
    this.requests?.abort();
    this.requests = null;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.cueTrack.disable();
    this.seen.clear();
    this.guesses.clear();
  }

  private now(): number {
    return this.clock ? this.clock() : (this.video?.currentTime ?? 0);
  }

  setOffset(seconds: number): void {
    this.cueTrack.setOffset(seconds);
  }

  owns(track: TextTrack): boolean {
    return this.cueTrack.owns(track);
  }

  // A bounded read: on webOS 4 a stalled body would otherwise hold its socket for good.
  private fetchText(url: string, headers?: Record<string, string>): Promise<TextResult> {
    return fetchTextResult(url, CONFIG.PLAYER.SUBTITLE_FETCH_TIMEOUT, {
      ...(headers ? { headers } : {}),
      signal: this.requests?.signal,
    });
  }

  private async loadSubtitle(
    manifestUrl: string,
    want: { name?: string; lang?: string } | undefined,
    gen: number,
  ): Promise<(ManifestSubtitle & { isLive: boolean; liveEdge?: number }) | null> {
    let text = this.manifestText;
    let base = manifestUrl;
    if (text === undefined) {
      const res = await this.fetchText(manifestUrl);
      if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      text = res.text;
      base = res.url;
    }
    const now = this.now();
    const parsed = parseMpd(text, base, Number.isFinite(now) ? now : undefined);
    if (gen !== this.gen) return null;
    // A rendition only a manifest re-read can extend is not in the menu.
    const subtitles = this.manifestText === undefined
      ? parsed.subtitles
      : parsed.subtitles.filter(s => !s.dash?.needsManifestRefresh);
    const subtitle = pickWebVttSubtitle(subtitles, want);
    return subtitle && { ...subtitle, isLive: parsed.isLive, liveEdge: parsed.liveEdge };
  }

  private async refresh(
    manifestUrl: string,
    want: { name?: string; lang?: string } | undefined,
    gen: number,
  ): Promise<void> {
    if (gen !== this.gen || !this.video || !this.cueTrack.current) return;
    try {
      const subtitle = await this.loadSubtitle(manifestUrl, want, gen);
      if (gen !== this.gen || !subtitle || !this.cueTrack.current) return;
      const source = subtitle.dash;
      if (!source || source.kind !== 'webvtt') return;
      const segments = source.segments?.length
        ? source.segments
        : source.url ? [{ url: source.url, start: 0, duration: 0 }] : [];
      const currentTime = this.now();
      // No cue can be placed before the clock reports a position.
      if (!Number.isFinite(currentTime)) return;
      for (const segment of segments) {
        const seen = segment.duration ? null : this.seen.get(segmentKey(segment));
        if (seen) seen.end = currentTime;
      }
      this.dropPlayed(currentTime - CUE_RETENTION_S);
      const seekable = this.clock ? null : this.video.seekable;
      const seekableEnd = seekable?.length ? seekable.end(seekable.length - 1) : undefined;
      const ahead = seekableEnd === undefined ? currentTime + 15 : seekableEnd + 5;
      // Without a seekable range, the MPD clock limits which inferred segments are complete.
      const inferred = subtitle.isLive && !source.needsManifestRefresh;
      const completeThrough = inferred && seekableEnd === undefined ? subtitle.liveEdge : undefined;
      // A CDN may cache an early 404 even after the segment becomes available.
      const edge = seekableEnd ?? subtitle.liveEdge ?? (ahead - 5);
      const settled = inferred ? edge - EARLY_404_S : Infinity;
      let absent = 0;
      for (const segment of segments) {
        const end = segment.start + segment.duration;
        if (segment.duration && (segment.start > ahead || end < currentTime - 4
          || (completeThrough !== undefined && end > completeThrough))) continue;
        const key = segmentKey(segment);
        const previous = this.seen.get(key);
        if (previous) {
          // An overlapping poll must not skip a pending request that could stop this poll.
          if (previous.cues === null && end > settled) {
            previous.blockedPoll = true;
            break;
          }
          continue;
        }
        // Marked before it loads: a slow one is still loading when the next poll starts.
        const seen: SeenSegment = {
          end: segment.duration ? end : currentTime,
          cues: null,
        };
        this.seen.set(key, seen);
        let response: TextResult | undefined;
        try {
          response = await this.fetchText(
            segment.url,
            segment.range ? { Range: `bytes=${segment.range}` } : undefined,
          );
        } finally {
          if (!response?.ok && gen === this.gen) this.seen.delete(key); // a failed one loads again
        }
        if (!response.ok) {
          if (gen !== this.gen) return;
          // Segments of an MPD only the service could read go out without its
          // headers; a header refusal before any segment loaded never clears.
          // Any other 4xx, such as a live edge ahead of the origin, retries.
          if (this.manifestText !== undefined && !this.loadedSegment
            && (response.status === 401 || response.status === 403)) {
            this.unavailable(`segment_http_${String(response.status)}`);
            return;
          }
          // Some servers have no file for a segment without lines; the next ones still load.
          // Without timing, nothing tells that one has played.
          const played = !!segment.duration && end <= currentTime;
          if (ABSENT.indexOf(response.status) >= 0 && end <= settled
            && (played || ++absent < MAX_ABSENT)) continue;
          throw new Error(`HTTP ${String(response.status)}`);
        }
        const parsed = parseWebVTT(response.text);
        if (gen !== this.gen || !this.cueTrack.current) return;
        this.loadedSegment = true;
        seen.cues = [];
        for (const cue of parsed.cues) {
          const start = cueMediaTime(segment, cue.start, parsed.mapLocal, cue.end);
          const added = this.addSegmentCue(segment, start, cue, parsed.cues);
          if (added) seen.cues.push(added);
        }
        if (seen.blockedPoll) {
          // Resume all blocked polls once, with a fresh live edge rather than this poll's snapshot.
          void this.refresh(manifestUrl, want, gen);
          return;
        }
      }
    } catch (e) {
      log.debug('subtitles refresh failed:', e);
    }
  }

  private dropPlayed(cutoff: number): void {
    this.seen.forEach(({ end, cues }, key) => {
      if (!cues || end >= cutoff || cues.some(cue => cue.endTime >= cutoff)) return;
      this.seen.delete(key);
      for (const cue of cues) this.guesses.delete(cue);
      this.cueTrack.remove(cues);
    });
  }

  private unavailable(reason: string): void {
    const report = this.onUnavailable;
    this.stop();
    report?.(reason);
  }

  // A line that runs on into another segment comes with both.
  private addSegmentCue(
    segment: DashSubtitleSegment, start: number, cue: VttCue, lines: readonly VttCue[],
  ): VTTCue | null {
    const end = cue.end + (start - cue.start);
    const atEdge = segment.duration > 0 && (start <= segment.start || end >= segment.start + segment.duration);
    // In the first seconds, a copy can pass for a segment-relative line. An end that only
    // rounds past the segment's start is no overlap.
    const mayBeCopy = segment.duration > 0 && cue.start < segment.start && cue.end > segment.start + SAME_TIME_S;
    const occupied = atEdge && start !== cue.start && this.cueTrack.find(start, end, cue.text);
    if (occupied && !mayBeCopy) return null;
    // Only a segment that the line's own times reach can bring the same line.
    if (!mayBeCopy && (!atEdge || start !== cue.start)) {
      return this.cueTrack.addCue(start, end, cue.text, cue.settings);
    }
    const confirmed = this.cueTrack.find(cue.start, cue.end, cue.text);
    if (confirmed) {
      const guess = this.guesses.get(confirmed);
      if (!guess) return null;
      // A real repeat occupies the guessed time. Restore the first line while it can
      // still be shown, and give the repeat its own positioning.
      this.guesses.delete(confirmed);
      this.cueTrack.move(confirmed, guess.original.start - guess.start);
      return this.cueTrack.addCue(cue.start, cue.end, cue.text, cue.settings);
    }
    // A copy that loaded first may have been timed relative to its segment.
    // The same raw times in another segment let us move it back to media time.
    for (const [candidate, guess] of this.guesses) {
      const original = guess.original;
      if (guess.start === start || original.start !== cue.start
        || original.end !== cue.end || original.text !== cue.text) continue;
      this.guesses.delete(candidate);
      this.cueTrack.move(candidate, cue.start - guess.start);
      return null;
    }
    // A repeat can lie entirely inside a longer segment. Its raw times confirm
    // the slot, unlike another copy of the same segment-relative line.
    if (start !== cue.start && ((occupied && !this.guesses.has(occupied))
      || lines.some(line => line !== cue && line.text === cue.text
        && Math.abs(line.start - start) < SAME_TIME_S && Math.abs(line.end - end) < SAME_TIME_S))) {
      return this.cueTrack.addCue(cue.start, cue.end, cue.text, cue.settings);
    }
    const added = this.cueTrack.addCue(start, end, cue.text, cue.settings);
    if (added && start !== cue.start) this.guesses.set(added, { original: cue, start });
    return added;
  }
}

function segmentKey(segment: DashSubtitleSegment): string {
  return segment.range ? `${segment.url}|${segment.range}` : segment.url;
}

export function cueMediaTime(
  segment: DashSubtitleSegment,
  cueStart: number,
  mapLocal: number,
  cueEnd = cueStart,
): number {
  if (!segment.duration) return cueStart;
  const relative = cueStart - mapLocal;
  // A segment-relative line starts within the segment; this one began in an earlier one.
  const carriedOver = relative >= segment.duration && cueEnd >= segment.start - 1;
  const looksAbsolute = (cueStart >= segment.start - 1 || carriedOver)
    && cueStart <= segment.start + segment.duration + 1;
  return looksAbsolute ? cueStart : segment.start + relative;
}

export function pickWebVttSubtitle(
  subtitles: ManifestSubtitle[],
  want?: { name?: string; lang?: string },
): ManifestSubtitle | null {
  const candidates = subtitles.filter(s =>
    s.dash?.kind === 'webvtt'
    && (!!s.dash.url || !!s.dash.segments?.length),
  );
  if (!candidates.length) return null;
  return candidates.find(s =>
    (want?.name && s.name === want.name)
    || (want?.lang && s.lang === want.lang),
  ) || candidates[0];
}
