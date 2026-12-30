export interface FileRead {
  range: string | null;
  start: () => void;
  cancel: () => void;
}

// Only the entry file is serialized. HEAD is not a seek, and the
// transport releases a canceled GET only after its upstream closes.
export class FileReads {
  private current: FileRead | null = null;
  private waiting: FileRead[] = [];
  private parallel = false;
  private stopped = false;

  enqueue(read: FileRead): void {
    if (this.stopped) return read.cancel();
    if (this.parallel) return read.start();
    this.waiting.push(read);
    if (read.range !== null) {
      for (const old of this.waiting.slice()) {
        if (old.range !== null && old.range !== read.range) old.cancel();
      }
      const active = this.current;
      if (active && active.range !== null && active.range !== read.range) active.cancel();
    }
    this.drain();
  }

  release(read: FileRead): void {
    if (this.current === read) this.current = null;
    const index = this.waiting.indexOf(read);
    if (index >= 0) this.waiting.splice(index, 1);
    this.drain();
  }

  manifest(): void {
    this.parallel = true;
    this.current = null;
    this.drain();
  }

  stop(): void {
    this.stopped = true;
    this.waiting = [];
    this.current = null;
  }

  private drain(): void {
    while (!this.stopped && !this.current && this.waiting.length) {
      const read = this.waiting.shift()!;
      if (!this.parallel) this.current = read;
      read.start();
    }
  }
}
