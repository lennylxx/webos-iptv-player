import { playbackMemory } from '../services/playback-memory';
import { html, type Safe } from '../utils/dom';
import { CONFIG } from '../config';

type LogoFallback = (row: HTMLElement, failed: ReadonlySet<string>) => string;

export class ChannelLogoLoader {
  private readonly pending = new Map<string, Promise<boolean>>();
  private readonly decoded = new Set<string>();
  private readonly failed = new Set<string>();
  private generation = 0;
  private waiting: Array<() => void> = [];
  private loading = 0;
  private readonly aborts = new Map<string, () => void>();
  private readonly active = new Map<HTMLElement, string>();
  private fallback?: LogoFallback;
  private queue: HTMLElement[] = [];
  private frame: number | null = null;
  private position: number | null = null;
  private lastMove = -Infinity;
  private resume: ReturnType<typeof setTimeout> | null = null;
  private deferred: HTMLElement[] = [];

  constructor(private readonly perFrame = 1) {}

  slot(src: string, name: string): Safe {
    if (!src) {
      return html`<div class="channel-logo-wrap channel-logo-placeholder" aria-hidden="true">${name.charAt(0)}</div>`;
    }
    return html`<div class="channel-logo-wrap" data-morph-preserve data-logo-src="${src}"></div>`;
  }

  update(list: HTMLElement, visible: (row: HTMLElement) => boolean, fallback?: LogoFallback): void {
    const targets: HTMLElement[] = [];
    list.querySelectorAll<HTMLElement>('[data-logo-src]').forEach(slot => {
      // morph preserves the old initial when a row gains a logo.
      if (slot.firstChild?.nodeType === Node.TEXT_NODE) slot.firstChild.remove();
      if (visible(slot.parentElement!)) targets.push(slot);
    });
    this.load(targets, list.scrollTop, fallback);
  }

  load(targets: HTMLElement[], position: number, fallback?: LogoFallback): void {
    const now = performance.now();
    if (this.position !== null && this.position !== position) {
      if (this.resume !== null) clearTimeout(this.resume);
      this.resume = now - this.lastMove < CONFIG.CHANNEL_LOGO_SETTLE_MS
        ? setTimeout(() => {
          this.resume = null;
          const slots = this.deferred;
          this.deferred = [];
          this.schedule(slots);
        }, CONFIG.CHANNEL_LOGO_SETTLE_MS)
        : null;
      this.lastMove = now;
    }
    this.position = position;
    this.deferred = [];
    this.waiting = [];
    this.generation++;
    this.active.clear();
    this.fallback = fallback;
    this.queue = [];
    this.schedule(targets);
  }

  private schedule(targets: HTMLElement[]): void {
    const generation = this.generation;
    const sources = new Map<string, HTMLElement[]>();
    for (const slot of targets) {
      const primary = slot.dataset.logoSrc;
      const src = primary && !this.failed.has(primary) ? primary : this.fallback?.(slot.parentElement!, this.failed);
      const image = slot.firstElementChild;
      if (image && image.getAttribute('src') !== src) image.remove();
      if (!src || this.failed.has(src)) continue;
      if (this.resume !== null && !slot.firstElementChild && !this.decoded.has(src) && !this.pending.has(src)) {
        this.deferred.push(slot);
        continue;
      }
      this.active.set(slot, src);
      if (slot.firstElementChild) continue;
      const group = sources.get(src);
      if (group) group.push(slot);
      else sources.set(src, [slot]);
    }
    sources.forEach((slots, src) => {
      const done = (ok: boolean) => {
        if (generation !== this.generation) return;
        if (!ok) {
          this.fail(src);
          return;
        }
        this.remember(this.decoded, src);
        this.queue.push(...slots);
        this.reveal();
      };
      if (this.decoded.has(src)) done(true);
      else if (this.pending.has(src)) void this.pending.get(src)!.then(done);
      else this.waiting.push(() => {
        this.loading++;
        void this.preload(src).then(ok => {
          this.loading--;
          done(ok);
          this.pump();
        });
      });
    });
    this.pump();
  }

  private pump(): void {
    const limit = playbackMemory.compact() ? 1 : 2;
    while (this.loading < limit && this.waiting.length) this.waiting.shift()!();
  }

  private remember(set: Set<string>, src: string): void {
    if (set.size >= 512) set.delete(set.values().next().value!);
    set.add(src);
  }

  private fail(src: string): void {
    if (this.failed.has(src)) return;
    this.remember(this.failed, src);
    const retry: HTMLElement[] = [];
    this.active.forEach((current, slot) => {
      if (current !== src) return;
      this.active.delete(slot);
      slot.firstElementChild?.remove();
      if (this.fallback) retry.push(slot);
    });
    if (retry.length) {
      this.queue = this.queue.filter(slot => this.active.has(slot));
      this.schedule(retry);
    }
  }

  private reveal(): void {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      for (let i = 0; i < this.perFrame && this.queue.length; i++) {
        const slot = this.queue.shift()!;
        const src = this.active.get(slot);
        if (!src || this.failed.has(src) || slot.firstElementChild) continue;
        const image = document.createElement('img');
        image.className = 'channel-logo';
        image.alt = '';
        image.onerror = () => {
          if (image.parentElement !== slot) return;
          image.remove();
          if (this.active.get(slot) === src && document.contains(slot)) this.fail(src);
        };
        image.src = src;
        slot.appendChild(image);
      }
      if (this.queue.length) this.reveal();
    });
  }

  cancel(): void {
    if (this.resume !== null) clearTimeout(this.resume);
    this.resume = null;
    this.deferred = [];
    this.position = null;
    this.lastMove = -Infinity;
    this.waiting = [];
    this.generation++;
    this.active.clear();
    this.fallback = undefined;
    this.aborts.forEach(abort => abort());
    this.pending.clear();
    this.decoded.clear();
    this.queue = [];
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.frame = null;
  }

  preload(src: string): Promise<boolean> {
    const existing = this.pending.get(src);
    if (existing) return existing;

    const promise = new Promise<boolean>((resolve) => {
      const image = new Image();
      let settled = false;
      const finish = (decoded: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.aborts.delete(src);
        image.onload = null;
        image.onerror = null;
        resolve(decoded);
      };
      const abort = () => {
        finish(false);
        image.removeAttribute?.('src');
      };
      const timer = setTimeout(abort, CONFIG.CHANNEL_LOGO_TIMEOUT_MS);
      this.aborts.set(src, abort);
      image.decoding = 'async';
      image.onload = () => {
        const decoded = typeof image.decode === 'function' ? image.decode() : Promise.resolve();
        decoded.then(() => finish(true), () => finish(false));
      };
      image.onerror = () => finish(false);
      image.src = src;
    });
    this.pending.set(src, promise);
    void promise.then(() => {
      if (this.pending.get(src) === promise) this.pending.delete(src);
    });
    return promise;
  }
}
