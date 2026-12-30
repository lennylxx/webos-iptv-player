import type { InspectionMode, InspectionUpdate } from '../shared/inspection';
import { VodInspector } from './inspection';

export type Subscriber = (update: InspectionUpdate | null) => void;

export class Observation {
  private inspector: VodInspector;
  private snapshot: InspectionUpdate = {};
  private listener: Subscriber | null = null;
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
    this.schedule();
  }

  subscribe(listener: Subscriber): () => void {
    this.disconnect();
    this.listener = listener;
    this.schedule();
    return () => { if (this.listener === listener) this.disconnect(); };
  }

  private schedule(): void {
    if (!this.listener || this.timer || !this.snapshot.info) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.listener) return;
      try { this.listener(this.snapshot); } catch { this.disconnect(); }
    }, 10);
  }

  private disconnect(): void {
    const listener = this.listener;
    this.listener = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (listener) {
      try { listener(null); } catch { /* already disconnected */ }
    }
  }

  stop(): void {
    this.stopped = true;
    this.disconnect();
    this.inspector.stop();
    this.snapshot = {};
  }
}
