// The live channel's mute and volume, kept across zaps, the live preview,
// and anything else played in between.
export class LiveAudio {
  private muted = false;
  private volume = 1;
  // The live preview's own mute choice, for as long as the preview lasts.
  private previewOverride: boolean | null = null;
  // The user's mute while a paused restore plays silently, until it pauses.
  private restoreMute: boolean | null = null;

  // A channel's tune-in, live or catch-up. Luna plays a moment before it
  // can pause again, so a paused restore keeps that silent.
  apply(el: HTMLVideoElement, preview: boolean, silentUntilPaused: boolean): void {
    el.muted = preview && this.previewOverride !== null ? this.previewOverride : this.muted;
    this.restoreMute = null;
    if (silentUntilPaused) {
      this.restoreMute = el.muted;
      el.muted = true;
    }
    el.volume = this.volume;
  }

  // Once a paused restore has paused, the user's mute takes over again.
  endRestoreMute(el: HTMLVideoElement): void {
    const muted = this.restoreMute;
    if (muted === null) return;
    this.restoreMute = null;
    el.muted = muted;
  }

  isMuted(el: HTMLVideoElement): boolean {
    return this.restoreMute ?? el.muted;
  }

  togglePreview(el: HTMLVideoElement): void {
    this.previewOverride = !(this.restoreMute ?? el.muted);
    // A restore still silenced until its pause takes the choice when it ends.
    if (this.restoreMute !== null) this.restoreMute = this.previewOverride;
    else el.muted = this.previewOverride;
  }

  remember(el: HTMLVideoElement, preview: boolean): void {
    const muted = this.restoreMute ?? !!el.muted;
    if (preview) this.previewOverride = muted;
    else this.muted = muted;
    this.volume = Number.isFinite(el.volume) ? el.volume : 1;
  }

  enterPreview(): void {
    this.previewOverride = null;
  }

  // Ending live playback or its preview drops the preview's choice and any
  // pending restore mute, and puts the element back at the live mute.
  restore(el: HTMLVideoElement | null): void {
    this.restoreMute = null;
    this.previewOverride = null;
    if (el) el.muted = this.muted;
  }
}
