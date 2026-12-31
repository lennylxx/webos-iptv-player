import { bufferFromBytes, isSafeInteger } from '../compat';
import type { InspectionCue, InspectionTrack, InspectionUpdate } from '../shared/inspection';
import { eachBox, emptyMp4Info, parseMdhd, readMp4Track, u16at, u32at, u64at, type Mp4TextTrack } from '../shared/mp4-info';
import { MAX_TEXT_BYTES, subtitleText, trackName } from './inspection-text';

const MAX_SAMPLES = 16384;
const MAX_TRACKS = 16;
const MAX_PARTIAL = 4;
const MAX_PENDING = 512;
const MAX_PENDING_BYTES = 128 * 1024;

interface Sample {
  offset: number;
  size: number;
  start: number;
  end: number;
}

interface TextTrack {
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
  private info = emptyMp4Info();
  private tracks: TextTrack[] = [];

  fork(): Mp4Movie {
    const copy = new Mp4Movie();
    copy.scale = this.scale;
    copy.remaining = this.remaining;
    copy.info = { ...this.info };
    copy.tracks = this.tracks.slice();
    return copy;
  }

  add(type: string, bytes: Uint8Array, prefix: boolean): boolean {
    if (type === 'mvhd') {
      this.scale = parseMdhd(bytes, 0, bytes.length).timescale;
      return true;
    }
    const track = readMp4Track(this.info, bytes, 0, bytes.length, prefix);
    if (track === 'incomplete') return false;
    if (track && this.remaining && this.tracks.length < MAX_TRACKS) this.addText(bytes, track);
    return true;
  }

  private addText(bytes: Uint8Array, track: Mp4TextTrack): void {
    const { number, language, codec, table, timescale } = track;
    if (this.tracks.some(t => t.description.number === number) || child(table, 'ctts').length) return;
    const edit = mediaEdit(bytes, this.scale, timescale);
    if (!edit) return;
    const samples = indexSamples(table, timescale, edit, this.remaining);
    if (!samples) return;
    const label = trackName(track.label, 0, track.label.length).trim();
    const name = /^(?:SubtitleHandler|TextHandler)$/i.test(label) ? '' : label;
    this.remaining -= samples.length;
    this.tracks.push({ samples, description: { number, language, name, mp4Codec: codec, isDefault: false, isForced: false } });
  }

  finish(emit: (update: InspectionUpdate) => void): Mp4Samples | null {
    if (!this.info.videoCodec) return null;
    emit({ info: this.info, tracks: this.tracks.map(track => track.description) });
    return new Mp4Samples(this.tracks);
  }
}

function decodeText(bytes: Uint8Array): string {
  const data = bufferFromBytes(bytes);
  const bom = data.length >= 2 ? u16at(data, 0) : 0;
  const utf16 = bom === 0xfeff || bom === 0xfffe;
  if (utf16) {
    if (data.length % 2) return '';
    if (bom === 0xfeff) {
      for (let i = 0; i < data.length; i += 2) {
        const high = data[i];
        data[i] = data[i + 1];
        data[i + 1] = high;
      }
    }
  }
  return subtitleText(data, data.length, utf16 ? 'utf16le' : 'utf8').replace(/\r\n?/g, '\n');
}

function sampleText(codec: string, bytes: Uint8Array): string {
  if (codec === 'tx3g') {
    const size = u16at(bytes, 0);
    return size && size + 2 <= bytes.length ? decodeText(bytes.subarray(2, 2 + size)) : '';
  }
  const lines: string[] = [];
  eachBox(bytes, 0, bytes.length, (type, start, end, complete) => {
    if (complete && type === 'vttc') {
      const payload = child(bytes.subarray(start, end), 'payl');
      if (payload.length) lines.push(decodeText(payload));
    }
  });
  return lines.join('\n');
}

interface PartialSample {
  sample: Sample;
  data: Uint8Array;
  received: Uint8Array;
  missing: number;
}

export class Mp4Samples {
  private partial: PartialSample[] = [];
  private waiting: { track: InspectionTrack; sample: Sample; data: Uint8Array }[] = [];
  private waitingBytes = 0;

  constructor(private tracks: TextTrack[]) {}

  get empty(): boolean { return !this.tracks.length; }
  get pending(): boolean { return this.waiting.length > 0; }

  private decode(track: InspectionTrack, sample: Sample, data: Uint8Array, emit: (cue: InspectionCue) => void): void {
    const text = sampleText(track.mp4Codec!, data);
    if (text.trim()) emit({ track: track.number, offset: sample.offset, start: sample.start, end: sample.end, text });
  }

  drain(budget: { cues: number }, emit: (cue: InspectionCue) => void): void {
    while (this.waiting.length && budget.cues > 0) {
      const item = this.waiting.shift()!;
      this.waitingBytes -= item.data.length;
      budget.cues--;
      this.decode(item.track, item.sample, item.data, emit);
    }
  }

  push(bytes: Uint8Array, offset: number, budget: { cues: number }, emit: (cue: InspectionCue) => void): void {
    const end = offset + bytes.length;
    for (const track of this.tracks) {
      const samples = track.samples;
      let low = 0;
      let high = samples.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (samples[mid].offset + samples[mid].size <= offset) low = mid + 1;
        else high = mid;
      }
      for (let i = low; i < samples.length && samples[i].offset < end; i++) {
        const sample = samples[i];
        if (!sample.size || sample.size > MAX_TEXT_BYTES || sample.end <= sample.start) continue;
        if (this.waiting.length >= MAX_PENDING || this.waitingBytes + sample.size > MAX_PENDING_BYTES) return;
        const data = this.collect(sample, bytes, offset);
        if (!data) continue;
        if (budget.cues > 0) {
          budget.cues--;
          this.decode(track.description, sample, data, emit);
        } else {
          this.waiting.push({ track: track.description, sample, data: new Uint8Array(data) });
          this.waitingBytes += data.length;
        }
      }
    }
  }

  private collect(sample: Sample, bytes: Uint8Array, offset: number): Uint8Array | null {
    const from = sample.offset - offset;
    let index = 0;
    while (index < this.partial.length && this.partial[index].sample !== sample) index++;
    if (from >= 0 && from + sample.size <= bytes.length) {
      if (index < this.partial.length) this.partial.splice(index, 1);
      if (typeof bytes.subarray === 'function') return bytes.subarray(from, from + sample.size);
      // Node 0.12 Buffers predate Uint8Array inheritance.
      const data = new Uint8Array(sample.size);
      for (let i = 0; i < sample.size; i++) data[i] = bytes[from + i];
      return data;
    }
    let part = this.partial[index];
    if (!part) {
      if (this.partial.length === MAX_PARTIAL) this.partial.shift();
      part = { sample, data: new Uint8Array(sample.size), received: new Uint8Array(sample.size), missing: sample.size };
      this.partial.push(part);
    }
    const stop = Math.min(sample.size, bytes.length - from);
    for (let i = Math.max(0, -from); i < stop; i++) {
      if (part.received[i]) continue;
      part.received[i] = 1;
      part.data[i] = bytes[from + i];
      part.missing--;
    }
    if (part.missing) return null;
    this.partial.splice(this.partial.indexOf(part), 1);
    return part.data;
  }
}
