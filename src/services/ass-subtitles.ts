import type { SidecarSubtitle } from '../types';
import { fetchText, MAX_ASS_BYTES } from '../utils/fetch-helper';
import { createLogger } from '../utils/logger';

const log = createLogger('AssSubs');

const OVERLAY_ID = 'ass-overlay';

// A sidecar we render with assjs rather than a native <track>: the .ass/.ssa
// files, matched by URL extension (query string / hash tolerated, case-insensitive).
export function isAssSidecar(url: string): boolean {
  const ext = (url.split('?')[0].split('#')[0].match(/\.([a-z0-9]+)$/i)?.[1] ?? '').toLowerCase();
  return ext === 'ass' || ext === 'ssa';
}

// The subset of the assjs instance we drive.
interface AssInstance {
  destroy(): unknown;
  hide(): unknown;
  show(): unknown;
  delay?: number;
}

type AssConstructor = new (content: string, video: HTMLVideoElement, options: { container: HTMLElement }) => unknown;

/**
 * Renders `.ass` / `.ssa` sidecar subtitles for VOD with `assjs` — a DOM/CSS ASS
 * renderer, so the browser does font fallback (no bundled fonts) and it degrades
 * gracefully at the compatibility floor. assjs is loaded with a lazy dynamic
 * `import('assjs')`, so a TV that never plays ASS never loads it. One track draws
 * at a time, into an `#ass-overlay` positioned over the video plane.
 */
export class AssSubtitles {
  constructor(private playbackLabel = () => '') {}

  private embeddedState: 'ready' | 'failed' | null = null;
  private video: HTMLVideoElement | null = null;
  private container: HTMLElement | null = null;
  private overlay: HTMLElement | null = null;
  private sidecars: SidecarSubtitle[] = [];
  private ass: AssInstance | null = null;
  private gen = 0; // bumped on attach/show/hide/destroy; in-flight shows bail when it changes
  private shown = -1;
  private loads = new Map<number, Promise<string>>();
  private Ass: AssConstructor | null = null;
  private delay = 0; // per-stream subtitle timing offset (seconds; + = later)

  // Record the video, the DOM host for the overlay, and the ASS sidecars. No
  // assjs instance is created yet — that waits for the first `show`.
  attach(video: HTMLVideoElement, container: HTMLElement, sidecars: SidecarSubtitle[]): void {
    this.embeddedState = null;
    this.gen++;
    this.destroyInstance();
    this.video = video;
    this.container = container;
    this.sidecars = sidecars;
    this.loads.clear();
    if (sidecars.length) log.info('recorded', sidecars.length, 'ASS sidecar(s)');
  }

  // Show the i-th recorded ASS sidecar: lazily load assjs, fetch the body, and
  // render it into the overlay. Any prior instance is torn down first (one track
  // at a time).
  async show(index: number): Promise<void> {
    this.destroyInstance();
    const sidecar = this.sidecars[index];
    const video = this.video;
    if (!sidecar || !video) return;
    const gen = ++this.gen;
    try {
      const [{ default: ASS }, content] = await Promise.all([import('assjs'), this.contentOf(index)]);
      if (gen !== this.gen) return; // a newer selection/stop landed mid-fetch
      this.Ass = ASS as unknown as AssConstructor;
      if (!this.render(content)) return;
      this.shown = index;
      log.info('showing ASS sidecar', sidecar.name || sidecar.lang || sidecar.url);
    } catch (e) {
      log.warn('ASS load failed:', e);
    }
  }

  isShowing(index: number): boolean {
    return this.shown === index && !!this.ass;
  }

  async showEmbedded(content: string): Promise<void> {
    const gen = ++this.gen;
    try {
      if (!this.Ass) this.Ass = (await import('assjs')).default as unknown as AssConstructor;
      if (gen !== this.gen) return;
      this.destroyInstance();
      const outcome = this.render(content) ? 'ready' : 'failed';
      this.reportEmbedded(outcome);
    } catch {
      if (gen === this.gen) this.reportEmbedded('failed');
    }
  }

  private reportEmbedded(outcome: 'ready' | 'failed'): void {
    if (this.embeddedState === outcome) return;
    this.embeddedState = outcome;
    const write = outcome === 'ready' ? log.info : log.warn;
    write('Embedded ASS renderer', 'event=vod.subtitle.render', this.playbackLabel(),
      `renderer=ass outcome=${outcome}`, `offsetMs=${Math.round(this.delay * 1000)}`);
  }

  /** The text of the i-th sidecar, fetched once. */
  contentOf(index: number): Promise<string> {
    const sidecar = this.sidecars[index];
    if (!sidecar) return Promise.reject(new Error('No such ASS sidecar'));
    if (sidecar.text != null) return Promise.resolve(sidecar.text);
    let load = this.loads.get(index);
    if (!load) {
      load = fetchText(sidecar.url, undefined, MAX_ASS_BYTES);
      load.catch(() => this.loads.delete(index));
      this.loads.set(index, load);
    }
    return load;
  }

  /** Replaces the i-th sidecar's text, redrawing it at once if it is shown. */
  setText(index: number, text: string): void {
    const sidecar = this.sidecars[index];
    if (!sidecar) return;
    sidecar.text = text;
    if (this.shown !== index || !this.ass) return;
    const started = Date.now();
    this.destroyInstance();
    if (this.render(text)) this.shown = index;
    log.debug('ASS redrawn in', Date.now() - started, 'ms');
  }

  private render(content: string): boolean {
    const overlay = this.ensureOverlay();
    const video = this.video;
    if (!overlay || !video || !this.Ass) return false;
    // assjs starts drawing frames only on a later play/playing event, so an
    // instance made mid-playback or while paused would stay blank; keep its
    // seeking/playing handlers to draw the current frame and start the loop.
    // On webOS hardware video planes, video.requestVideoFrameCallback exists
    // on Chromium 87+ but never fires, so hide it during construction to force
    // requestAnimationFrame.
    let start: EventListener | null = null;
    let seek: EventListener | null = null;
    const target = video as unknown as { requestVideoFrameCallback?: unknown };
    const ownAdd = Object.prototype.hasOwnProperty.call(video, 'addEventListener');
    const add = video.addEventListener;
    const ownVfc = Object.prototype.hasOwnProperty.call(target, 'requestVideoFrameCallback');
    const vfcDesc = ownVfc ? Object.getOwnPropertyDescriptor(target, 'requestVideoFrameCallback') : undefined;
    video.addEventListener = function (this: HTMLVideoElement, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) {
      if (typeof listener === 'function') {
        if (type === 'playing') start = listener;
        else if (type === 'seeking') seek = listener;
      }
      return add.call(this, type, listener, options);
    } as typeof video.addEventListener;
    Object.defineProperty(target, 'requestVideoFrameCallback', { configurable: true, writable: true, value: undefined });
    try {
      this.ass = new this.Ass(content, video, { container: overlay }) as AssInstance;
    } finally {
      if (ownAdd) video.addEventListener = add;
      else delete (video as Partial<HTMLVideoElement>).addEventListener;
      if (ownVfc && vfcDesc) Object.defineProperty(target, 'requestVideoFrameCallback', vfcDesc);
      else delete target.requestVideoFrameCallback;
    }
    if (this.delay) { try { this.ass.delay = this.delay; } catch { /* older assjs */ } }
    const onSeek = seek as EventListener | null;
    if (onSeek && !this.delay) onSeek.call(video, new Event('seeking'));
    const playing = start as EventListener | null;
    if (playing && !video.paused) playing.call(video, new Event('playing'));
    return true;
  }

  // Stop drawing (destroys the instance) while keeping the overlay for reuse.
  /** Shift ASS cues by `seconds` via assjs's `delay`. Remembered so a later `show`
   *  re-applies it. Positive = subtitles appear later. */
  setOffset(seconds: number): void {
    this.delay = seconds;
    if (this.ass) { try { this.ass.delay = seconds; } catch { /* older assjs */ } }
  }

  hide(): void {
    this.gen++; // cancel any in-flight show
    this.destroyInstance();
  }

  // Full teardown: destroy the instance, drop the overlay and forget state.
  destroy(): void {
    this.gen++;
    this.destroyInstance();
    if (this.overlay) { this.overlay.remove(); this.overlay = null; }
    this.video = null;
    this.container = null;
    this.sidecars = [];
    this.loads.clear();
  }

  private destroyInstance(): void {
    this.shown = -1;
    if (!this.ass) return;
    try { this.ass.destroy(); } catch (e) { log.warn('ASS destroy failed:', e); }
    this.ass = null;
  }

  private ensureOverlay(): HTMLElement | null {
    if (this.overlay) return this.overlay;
    if (!this.container) return null;
    const el = document.createElement('div');
    el.id = OVERLAY_ID;
    this.container.appendChild(el);
    this.overlay = el;
    return el;
  }
}
