import { CueTranslationDoc } from './cue-translation';
import { AssPacketTranslations } from './mkv-ass';
import { SubtitleTranslation } from './subtitle-translation';
import type { LlmError } from './llm/client';
import type { VttCue } from '../utils/webvtt';
import type { CueListener, ProgressiveCueSource } from './vod-subtitles';
import { createLogger } from '../utils/logger';

const log = createLogger('StreamingTranslation');
const LOOKAHEAD_S = 60;
const MAX_LINES = 16;
const COALESCE_MS = 250;

// One active translation shares the embedded track's single subscription.
// Never write translated text back into the source's cue cache.
export class StreamingTranslation implements ProgressiveCueSource {
  readonly done = null;
  private copies = new Map<VttCue, VttCue>();
  private translated = new WeakSet<VttCue>();
  private skipped = new WeakSet<VttCue>();
  private ass?: AssPacketTranslations;
  private replies = { unusable: 0 };
  private listener?: CueListener;
  private job?: SubtitleTranslation;
  private timer?: ReturnType<typeof setTimeout>;
  private position = 0;
  private nextAt = Infinity;
  private stopped = true;
  private reported = false;
  failed = false;

  constructor(
    readonly source: ProgressiveCueSource,
    private target: string,
    private allowed: () => boolean,
    private onFailure: (error: LlmError) => void,
    private playbackLabel = () => '',
  ) {}

  get loaded(): VttCue[] {
    return this.source.loaded.map(cue => this.copy(cue));
  }

  get assHeader(): string | undefined { return this.source.assHeader; }

  private copy(cue: VttCue): VttCue {
    let copy = this.copies.get(cue);
    if (!copy) {
      copy = { ...cue };
      this.copies.set(cue, copy);
    } else copy.end = cue.end;
    return copy;
  }

  subscribe(listener: CueListener): () => void {
    this.listener = listener;
    const off = this.source.subscribe((added, removed) => {
      const old = removed && this.copies.get(removed);
      if (removed) this.copies.delete(removed);
      listener(added.map(cue => this.copy(cue)), old);
      if (added.length) this.schedule();
    });
    return () => {
      this.stop();
      off();
      this.listener = undefined;
      this.copies.clear();
      this.ass = undefined;
      this.translated = new WeakSet();
    };
  }

  focus(time: number): void {
    this.position = time;
    this.source.focus(time);
    // A sent request may finish into the AI cache, but a seek need not wait for it.
    this.job?.stop();
    this.job = undefined;
    this.schedule();
  }

  advance(time: number): void {
    const backwards = time < this.position;
    this.position = time;
    this.source.advance(time);
    if (backwards || time >= this.nextAt) this.schedule();
  }

  pause(): void { this.source.pause(); }

  retrySkipped(): void {
    if (this.stopped) return;
    this.skipped = new WeakSet();
    this.replies.unusable = 0;
    this.schedule();
  }

  start(): void {
    if (!this.listener || !this.stopped) return;
    this.skipped = new WeakSet();
    this.replies = { unusable: 0 };
    this.failed = this.stopped = false;
    this.reported = false;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.job?.stop();
    this.job = undefined;
  }

  private schedule(): void {
    if (this.stopped || this.job || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.pump();
    }, COALESCE_MS);
  }

  private pump(): void {
    if (this.stopped || !this.allowed()) return;
    const batch: VttCue[] = [];
    this.nextAt = Infinity;
    this.copies.forEach((_, cue) => {
      if (this.translated.has(cue) || this.skipped.has(cue) || cue.end <= this.position) return;
      if (cue.start > this.position + LOOKAHEAD_S) {
        this.nextAt = Math.min(this.nextAt, cue.start - LOOKAHEAD_S);
        return;
      }
      if (batch.length === MAX_LINES && cue.start >= batch[MAX_LINES - 1].start) return;
      let i = batch.length;
      while (i && batch[i - 1].start > cue.start) i--;
      batch.splice(i, 0, cue);
      if (batch.length > MAX_LINES) batch.pop();
    });
    if (!batch.length) return;
    const changed: VttCue[] = [];
    const write = (index: number, text: string) => {
      const copy = this.copies.get(batch[index]);
      if (!copy) return;
      this.translated.add(batch[index]);
      copy.text = text;
      changed.push(copy);
    };
    const flush = () => {
      if (!changed.length) return;
      if (!this.reported) {
        this.reported = true;
        log.info('First translated cues', 'event=subtitle.translate.stream', this.playbackLabel(),
          `format=${this.assHeader ? 'ass' : 'text'}`, `applied=${changed.length}`, `window=${batch.length}`);
      }
      this.listener?.(changed.splice(0));
    };
    const doc = this.assHeader
      ? (this.ass ??= new AssPacketTranslations()).prepare(batch, write)
      : new CueTranslationDoc(batch);
    flush();
    if (!doc.units.length) {
      for (const cue of batch) this.translated.add(cue);
      this.schedule();
      return;
    }
    const job = new SubtitleTranslation(doc.units, this.target, () => this.position, (indices, texts) => {
      if (this.job !== job || !this.allowed()) return;
      if (doc instanceof CueTranslationDoc) {
        doc.texts(indices, texts).forEach((text, i) => write(indices[i], text));
      } else doc.apply(indices, texts);
      flush();
    }, undefined, { streaming: this.replies, finish: () => ['streaming=1', this.playbackLabel()] });
    this.job = job;
    void job.start().then(({ error }) => {
      if (this.job !== job) return;
      this.job = undefined;
      if (error) {
        this.stopped = this.failed = true;
        if (error.reason !== 'cancelled') this.onFailure(error);
        return;
      }
      const handled = job.complete ? this.translated : this.skipped;
      for (const cue of batch) handled.add(cue);
      this.schedule();
    });
  }
}
