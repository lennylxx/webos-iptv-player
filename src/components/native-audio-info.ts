import { CONFIG } from '../config';
import { isLunaAvailable, type LunaRequestHandle } from '../services/luna';
import { audioTrackInfo, subscribeMedia, type LunaAudioTrack } from '../services/luna-media';
import { createLogger } from '../utils/logger';

const log = createLogger('Player');
type NativeVideo = HTMLVideoElement & { mediaId?: string };

// UMS sends sourceInfo once, often before loadedmetadata. The element can
// briefly expose the previous or a provisional mediaId during load.
export class NativeAudioInfo {
  private tracks: LunaAudioTrack[] = [];
  private mediaId = '';
  private cancel?: () => void;

  watch(video: NativeVideo, changed: () => void): void {
    this.reset();
    if (!('mediaId' in video) || !isLunaAvailable()) return;
    const previous = video.mediaId;
    let subscription: LunaRequestHandle | undefined;
    const poll = setInterval(() => {
      const id = video.mediaId || '';
      if (id === this.mediaId) return;
      subscription?.cancel();
      subscription = undefined;
      this.mediaId = id;
      if (this.tracks.length) {
        this.tracks = [];
        changed();
      }
      if (!id || id === previous || this.cancel !== stop) return;
      subscription = subscribeMedia(id, event => {
        if (this.cancel !== stop || id !== video.mediaId || id !== this.mediaId) return;
        const tracks = audioTrackInfo(event.sourceInfo);
        if (!tracks?.length) return;
        this.tracks = tracks;
        // A provisional pipeline can send a full list before the final ID arrives.
        subscription?.cancel();
        subscription = undefined;
        changed();
      }, code => {
        if (this.cancel === stop && id === video.mediaId) log.debug('Native audio metadata unavailable', code);
      });
    }, CONFIG.PLAYER.NATIVE_AUDIO_POLL_MS);
    const stop = (): void => {
      clearInterval(poll);
      clearTimeout(timeout);
      this.cancel = undefined;
      subscription?.cancel();
    };
    const timeout = setTimeout(stop, CONFIG.PLAYER.NATIVE_AUDIO_TIMEOUT_MS);
    this.cancel = stop;
  }

  reset(): void {
    this.cancel?.();
    this.tracks = [];
    this.mediaId = '';
  }

  current(video: NativeVideo | null): LunaAudioTrack | undefined {
    if (!video || !this.tracks.length || video.mediaId !== this.mediaId) return undefined;
    const list = video.audioTracks;
    if (!list) return this.tracks.length === 1 ? this.tracks[0] : undefined;
    // webOS can collapse same-language renditions. Never guess their indices.
    if (list.length !== this.tracks.length) return undefined;
    return this.tracks.find(track => list[track.index].enabled);
  }
}
