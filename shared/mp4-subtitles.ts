import type { EmbeddedAudioTrack, InspectionCue, InspectionTrack } from './inspection';
import { eachBox, emptyMp4Info, parseMdhd, readMp4Track, tx3gStyle, u16at, u32at, u64at,
  type ForcedSource, type Mp4TextTrack, type Mp4AudioTail } from './mp4-info';

const MAX_SAMPLES = 16384;
const MAX_TRACKS = 16;
export const MAX_MP4_SAMPLE_BYTES = 16 * 1024;

// All callers supply unsigned integers from the file's size and offset tables.
function isSafeInteger(value: number): boolean {
  return value >= 0 && value <= 9007199254740991;
}

export interface Sample {
  offset: number;
  size: number;
  start: number;
  end: number;
}

export interface Mp4SubtitleIndex {
  description: InspectionTrack;
  samples: Sample[];
}

function child(bytes: Uint8Array, name: string): Uint8Array {
  let result: Uint8Array | undefined;
  eachBox(bytes, 0, bytes.length, (type, start, end, complete) => {
    if (!result && complete && type === name) result = bytes.subarray(start, end);
  });
  return result || bytes.subarray(0, 0);
}

// A normal edit list has an optional empty lead-in and one media edit.
// Unsupported timelines must not silently display text at the wrong time.
interface Edit { start: number; end: number; shift: number }

function mediaEdit(trak: Uint8Array, movieScale: number, scale: number): Edit | null {
  const edits = child(child(trak, 'edts'), 'elst');
  if (!edits.length) return { start: 0, end: Infinity, shift: 0 };
  const wide = edits[0] === 1;
  const width = wide ? 8 : 4;
  const stride = width * 2 + 4;
  const count = u32at(edits, 4);
  if (!movieScale || edits[0] > 1 || (count !== 1 && count !== 2) || edits.length < 8 + count * stride) return null;
  let start = 0;
  for (let i = 0; i < count; i++) {
    const pos = 8 + stride * i;
    const duration = wide ? u64at(edits, pos) : u32at(edits, pos);
    if (!isSafeInteger(duration) || u32at(edits, pos + width * 2) !== 65536) return null;
    const media = pos + width;
    if (i === 0 && count === 2) {
      if (u32at(edits, media) !== 0xffffffff || (wide && u32at(edits, media + 4) !== 0xffffffff)) return null;
      start = duration / movieScale;
    } else {
      const time = wide ? u64at(edits, media) : u32at(edits, media);
      if (edits[media] >= 128 || !isSafeInteger(time)) return null;
      return { start, end: start + duration / movieScale, shift: start - time / scale };
    }
  }
  return null;
}

function tableCount(b: Uint8Array, stride: number): number {
  const count = u32at(b, 4);
  return count && 8 + count * stride <= b.length ? count : 0;
}

// Walk the time runs and chunk runs together. Never expand a video/audio
// sample table or trust a count without checking its enclosing box.
function indexSamples(stbl: Uint8Array, scale: number, edit: Edit, limit: number): Sample[] | null {
  const sizes = child(stbl, 'stsz');
  const fixed = u32at(sizes, 4);
  const count = u32at(sizes, 8);
  if (!count || count > limit || (!fixed && 12 + count * 4 > sizes.length)) return null;
  const times = child(stbl, 'stts');
  const runs = child(stbl, 'stsc');
  const wide = child(stbl, 'co64');
  const offsets = wide.length ? wide : child(stbl, 'stco');
  const chunks = tableCount(offsets, wide.length ? 8 : 4);
  const runCount = tableCount(runs, 12);
  const timeCount = tableCount(times, 8);
  if (!chunks || chunks > count || !runCount || !timeCount || u32at(runs, 8) !== 1) return null;
  const samples: Sample[] = [];
  let time = 0;
  let remaining = 0;
  let delta = 0;
  let timeRun = 0;
  let run = 0;
  for (let chunk = 1; chunk <= chunks; chunk++) {
    if (run + 1 < runCount && u32at(runs, 20 + run * 12) === chunk) run++;
    const perChunk = u32at(runs, 12 + run * 12);
    if (!perChunk || perChunk > count - samples.length || u32at(runs, 16 + run * 12) !== 1) return null;
    let offset = wide.length ? u64at(offsets, chunk * 8) : u32at(offsets, 4 + chunk * 4);
    for (let i = 0; i < perChunk; i++) {
      if (!remaining) {
        if (timeRun >= timeCount) return null;
        remaining = u32at(times, 8 + timeRun * 8);
        delta = u32at(times, 12 + timeRun * 8);
        if (!remaining) return null;
        timeRun++;
      }
      const size = fixed || u32at(sizes, 12 + samples.length * 4);
      if (!isSafeInteger(offset + size)) return null;
      samples.push({ offset, size,
        start: Math.max(edit.start, time / scale + edit.shift),
        end: Math.min(edit.end, (time + delta) / scale + edit.shift) });
      time += delta;
      remaining--;
      offset += size;
    }
  }
  if (samples.length !== count || remaining || timeRun !== timeCount || run + 1 !== runCount) return null;
  samples.sort((a, b) => a.offset - b.offset);
  for (let i = 1; i < samples.length; i++) {
    if (samples[i].offset < samples[i - 1].offset + samples[i - 1].size) return null;
  }
  return samples;
}

export class Mp4Movie {
  private scale = 0;
  private remaining = MAX_SAMPLES;
  info = emptyMp4Info();
  audioTracks: EmbeddedAudioTrack[] = [];
  private indexed: Array<Mp4SubtitleIndex & { group: number }> = [];
  private sources: ForcedSource[] = [];

  constructor(private trackName: (bytes: Uint8Array, start: number, end: number) => string) {}

  fork(): Mp4Movie {
    const copy = new Mp4Movie(this.trackName);
    copy.scale = this.scale;
    copy.remaining = this.remaining;
    copy.info = { ...this.info };
    copy.audioTracks = this.audioTracks.slice();
    copy.indexed = this.indexed.slice();
    copy.sources = this.sources.slice();
    return copy;
  }

  // Resolve references only after all tracks have arrived, in either order.
  get tracks(): Mp4SubtitleIndex[] {
    return this.indexed.map(({ description, samples, group }) => {
      const forcedBy = this.sources.filter(source => source.group === group && source.number !== description.number
        && source.forcedRefs.indexOf(description.number) >= 0).map(source => source.language);
      if (!description.language || !forcedBy.length) return { description, samples };
      const exact = forcedBy.some(lang => lang.toLowerCase() === description.language.toLowerCase());
      return { description: { ...description, ...(exact ? { isForced: true } : { forcedBy }) }, samples };
    });
  }

  add(type: string, bytes: Uint8Array, prefix: boolean): boolean | Mp4AudioTail {
    if (type === 'mvhd') {
      this.scale = parseMdhd(bytes, 0, bytes.length).timescale;
      return true;
    }
    const track = readMp4Track(this.info, bytes, 0, bytes.length, prefix, this.audioTracks, this.sources);
    if (track === 'incomplete') return false;
    if (track && 'audioIndex' in track) return track;
    if (track && this.remaining && this.indexed.length < MAX_TRACKS) this.addText(bytes, track);
    return true;
  }

  private addText(bytes: Uint8Array, track: Mp4TextTrack): void {
    const { number, language, codec, table, timescale } = track;
    if (this.indexed.some(t => t.description.number === number) || child(table, 'ctts').length) return;
    const edit = mediaEdit(bytes, this.scale, timescale);
    if (!edit) return;
    const samples = indexSamples(table, timescale, edit, this.remaining);
    if (!samples) return;
    const label = this.trackName(track.label, 0, track.label.length).trim();
    const name = /^(?:SubtitleHandler|TextHandler)$/i.test(label) ? '' : label;
    this.remaining -= samples.length;
    const description: InspectionTrack = { number, language, name, mp4Codec: codec, isDefault: false, isForced: track.isForced };
    if (track.tx3gStyle) description.tx3gStyle = track.tx3gStyle;
    this.indexed.push({ samples, group: track.group, description });
  }
}

export function sampleCues(
  track: InspectionTrack, sample: Sample, bytes: Uint8Array, decodeText: (data: Uint8Array) => string,
): InspectionCue[] {
  const { offset, start, end } = sample;
  if (track.mp4Codec === 'tx3g') {
    const size = u16at(bytes, 0);
    if (!size || size + 2 > bytes.length) return [];
    const text = decodeText(bytes.subarray(2, 2 + size));
    if (!text.trim()) return [];
    const cue: InspectionCue = { track: track.number, offset, start, end, text };
    eachBox(bytes, size + 2, bytes.length, (type, from, to, complete) => {
      if (type !== 'styl' || !complete || cue.styles || from + 2 > to) return;
      const count = u16at(bytes, from);
      if (!count || count > 64 || from + 2 + count * 12 > to) return;
      const runs = [];
      for (let i = 0; i < count; i++) {
        const pos = from + 2 + i * 12;
        runs.push({ from: u16at(bytes, pos), to: u16at(bytes, pos + 2), ...tx3gStyle(bytes, pos) });
      }
      cue.styles = runs;
    });
    return [cue];
  }
  const cues: InspectionCue[] = [];
  eachBox(bytes, 0, bytes.length, (type, from, to, complete) => {
    if (!complete || type !== 'vttc' || cues.length >= 32) return;
    const box = bytes.subarray(from, to);
    const payload = child(box, 'payl');
    if (!payload.length) return;
    const text = decodeText(payload);
    if (!text.trim()) return;
    // The payload position identifies simultaneous cues across overlapping reads.
    const cue: InspectionCue = { track: track.number, offset: offset + from, start, end, text };
    const settings = child(box, 'sttg');
    if (settings.length && settings.length <= 512) cue.sttg = decodeText(settings);
    cues.push(cue);
  });
  return cues;
}
