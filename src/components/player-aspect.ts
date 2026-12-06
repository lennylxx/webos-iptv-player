import { TvAspectRatio, type AspectRatio } from '../services/aspect-ratio';
import type { LunaDisplay } from '../services/luna-media';
import { StorageService } from '../services/storage-service';
import { isWebOS } from '../utils/platform';
import { t } from '../i18n';
import { showToast } from './toast';

// The player's aspect ratio: the per-channel choice, and on webOS the TV's
// picture placement that the ratio is written against.
export class PlayerAspect {
  private mode: AspectRatio = 'auto';
  // The picture as the page last painted it, which is where the TV placed
  // it: the current load reached its metadata, its size, and its box.
  private ready = false;
  private size = [0, 0];
  private display: LunaDisplay = 'full';
  // Where the layout puts the picture next.
  private target: LunaDisplay = 'full';
  private frame = 0;
  private pendingReady = false;
  // Relayouts the CSS emulation; on webOS the TV scales the picture, and a
  // relayout would reach the outgoing Luna pipeline.
  private listener: () => void = () => {};
  // Bumped by stop(): a pick that fails after the player closed stays silent.
  private session = 0;
  // The TV ignores CSS on its video plane; it scales the picture itself.
  private readonly tv = isWebOS() ? new TvAspectRatio(undefined, {
    get: () => StorageService.getAspectDirty(),
    set: dirty => StorageService.setAspectDirty(dirty),
  }, () => {
    // webOS names the element's media; a Luna element names its pipeline's.
    const video = this.getVideo() as (HTMLVideoElement & { mediaId?: unknown }) | null;
    const mediaId = this.ready ? video?.mediaId : undefined;
    return video && typeof mediaId === 'string' && mediaId
      ? { mediaId, width: this.size[0], height: this.size[1], display: this.display }
      : null;
  }) : null;

  constructor(
    private readonly getVideo: () => HTMLVideoElement | null,
    private readonly preferenceKey: () => string,
  ) {}

  get(): AspectRatio {
    return this.mode;
  }

  // Remembered per channel, movie, or series.
  set(mode: AspectRatio): void {
    const key = this.preferenceKey();
    if (key) StorageService.setAspectRatio(key, mode);
    this.show(mode);
    const session = this.session;
    void this.tv?.pick(mode).then(result => {
      // A failure that settles after a zap or exit belongs to what was left.
      if (result === 'failed' && session === this.session && this.preferenceKey() === key) {
        showToast(t('player.aspectRatioFailed'));
      }
    });
  }

  onChange(listener: () => void): void {
    this.listener = listener;
  }

  // Only the live preview keeps its slot; any other load starts full screen.
  beginLoad(keepSlot: boolean): void {
    this.reset();
    if (!keepSlot) {
      this.target = 'full';
      this.display = 'full';
    }
  }

  // A new stream's remembered ratio; a reload of the same stream keeps it.
  loadPreference(): void {
    const mode = StorageService.getAspectRatio(this.preferenceKey());
    this.show(mode);
    this.tv?.enter(mode);
  }

  stop(): void {
    this.session++;
    this.reset();
  }

  // A fresh video element lacks the emulated aspect ratio's styles.
  videoReplaced(): void {
    if (!this.tv && this.mode !== 'auto') this.listener();
  }

  reapply(): boolean {
    return this.tv?.reapply() ?? false;
  }

  // At its metadata, or once it plays, the media has an id the TV can crop;
  // a write missed before then goes out again.
  mediaReady(): void {
    this.schedule(true);
  }

  resized(): void {
    this.schedule(false);
  }

  place(display: LunaDisplay): void {
    if (JSON.stringify(display) === JSON.stringify(this.target)) {
      this.tv?.reapply();
      return;
    }
    this.target = display;
    this.schedule(false);
  }

  private show(mode: AspectRatio): void {
    const changed = mode !== this.mode;
    this.mode = mode;
    if (changed && !this.tv) this.listener();
  }

  // The TV moves the picture to the video's new box or size, dropping any
  // crop, once the page paints it: a crop waits until that frame is past.
  // Each change restarts the wait, and the latest picture is what is written.
  private schedule(ready: boolean): void {
    if (!this.tv) return;
    if (ready) this.pendingReady = true;
    this.cancelFrame();
    this.frame = requestAnimationFrame(() => {
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        const video = this.getVideo();
        const resend = this.pendingReady;
        this.pendingReady = false;
        if (resend) this.ready = true;
        this.size = video ? [video.videoWidth, video.videoHeight] : [0, 0];
        this.display = this.target;
        this.tv?.reapply(resend);
      });
    });
  }

  private cancelFrame(): void {
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private reset(): void {
    this.ready = false;
    this.pendingReady = false;
    this.cancelFrame();
    this.tv?.reset();
  }
}
