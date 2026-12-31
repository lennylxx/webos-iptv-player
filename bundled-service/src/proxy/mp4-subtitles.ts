import { bufferFromBytes } from '../compat';
import type { InspectionCue, InspectionTrack } from '../shared/inspection';
import { u16at } from '../shared/mp4-info';
import { MAX_MP4_SAMPLE_BYTES, sampleText, type Sample, type Mp4SubtitleIndex } from '../shared/mp4-subtitles';
import { subtitleText } from './inspection-text';

const MAX_PARTIAL = 4;
const MAX_PENDING = 512;
const MAX_PENDING_BYTES = 128 * 1024;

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

  constructor(private tracks: Mp4SubtitleIndex[]) {}

  get empty(): boolean { return !this.tracks.length; }
  get pending(): boolean { return this.waiting.length > 0; }

  private decode(track: InspectionTrack, sample: Sample, data: Uint8Array, emit: (cue: InspectionCue) => void): void {
    const text = sampleText(track.mp4Codec!, data, decodeText);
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
        if (!sample.size || sample.size > MAX_MP4_SAMPLE_BYTES || sample.end <= sample.start) continue;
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
