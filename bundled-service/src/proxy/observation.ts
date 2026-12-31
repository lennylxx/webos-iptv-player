import {
  MAX_INSPECTION_CUES, MAX_INSPECTION_TEXT,
  type InspectionCue, type InspectionMode, type InspectionUpdate,
} from '../shared/inspection';
import { VodInspector } from './inspection';
import { MAX_TEXT_BYTES } from './inspection-text';

export type Subscriber = (update: InspectionUpdate | null) => void;

function cueCost(cue: InspectionCue): number {
  // Charge style records and positioning against the same replay budget as text.
  return cue.text.length + (cue.sttg?.length ?? 0) + (cue.styles?.length ?? 0) * 32;
}

export class Observation {
  private inspector: VodInspector;
  private snapshot: InspectionUpdate = {};
  private history: InspectionCue[] = [];
  private size = 0;
  private listener: Subscriber | null = null;
  private pending: InspectionCue[] = [];
  private changed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(mode: InspectionMode) {
    this.inspector = new VodInspector(mode, update => this.receive(update));
  }

  tap(status: number, headers: Record<string, string>): ((chunk: Buffer | null) => void) | null {
    let start = 0;
    let remaining = Infinity;
    if (status === 206) {
      const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(headers['content-range'] || '');
      if (!range || /^multipart\//i.test(headers['content-type'])) return null;
      start = Number(range[1]);
      const end = Number(range[2]);
      remaining = end - start + 1;
      if (end >= 9007199254740991 || end < start ||
          (range[3] !== '*' && !(Number(range[3]) > end && Number(range[3]) <= 9007199254740991)) ||
          (headers['content-length'] !== undefined && Number(headers['content-length']) !== remaining)) return null;
    } else if (status !== 200 || headers['content-range']) return null;
    const feed = this.inspector.response(start);
    return chunk => {
      if (chunk === null) return feed(null);
      remaining -= chunk.length;
      if (!this.stopped && remaining >= 0) feed(chunk);
    };
  }

  private receive(update: InspectionUpdate): void {
    if (this.stopped) return;
    if (update.info) this.snapshot.info = update.info;
    if (update.tracks) this.snapshot.tracks = update.tracks;
    if (update.audioTracks) this.snapshot.audioTracks = update.audioTracks;
    if (update.info || update.tracks || update.audioTracks) this.changed = true;
    for (const cue of update.cues || []) {
      if (cue.text.length > MAX_TEXT_BYTES || this.history.some(c => c.track === cue.track && c.offset === cue.offset)) continue;
      this.history.push(cue);
      this.size += cueCost(cue);
      if (this.listener) this.pending.push(cue);
      while (this.history.length > MAX_INSPECTION_CUES || this.size > MAX_INSPECTION_TEXT) {
        const removed = this.history.shift()!;
        this.size -= cueCost(removed);
        if (this.pending[0] === removed) this.pending.shift();
      }
    }
    this.schedule();
  }

  subscribe(listener: Subscriber): () => void {
    this.disconnect();
    this.listener = listener;
    this.pending = this.history.slice();
    this.changed = true;
    this.schedule();
    return () => { if (this.listener === listener) this.disconnect(); };
  }

  private schedule(): void {
    if (!this.listener || this.timer || (!this.changed && !this.pending.length)) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.listener) return;
      const update = this.changed ? { ...this.snapshot } : {} as InspectionUpdate;
      this.changed = false;
      if (this.pending.length) update.cues = this.pending.splice(0, 4);
      try { this.listener(update); } catch { this.disconnect(); }
      this.schedule();
    }, 10);
  }

  private disconnect(): void {
    const listener = this.listener;
    this.listener = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = [];
    if (listener) {
      try { listener(null); } catch { /* already disconnected */ }
    }
  }

  stop(): void {
    this.stopped = true;
    this.disconnect();
    this.inspector.stop();
    this.history = [];
    this.snapshot = {};
  }
}
