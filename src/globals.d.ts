declare const __APP_ID__: string;
declare const __APP_VERSION__: string;
declare const __SERVICE_ID__: string;
declare const __ENABLE_PSEUDO_LOCALE__: boolean;

// TypeScript's DOM lib dropped the multi-track interfaces (they're disabled by
// default in most browsers), but LG's webOS WebView populates them from the
// native media pipeline — so declare the subset we use. See
// docs/audio-track-selection.md.
interface AudioTrack {
  enabled: boolean;
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly language: string;
}

interface AudioTrackList extends EventTarget {
  readonly length: number;
  getTrackById(id: string): AudioTrack | null;
  [index: number]: AudioTrack;
}

interface HTMLMediaElement {
  readonly audioTracks?: AudioTrackList;
}

declare module 'snappyjs/snappy_compressor' {
  export class SnappyCompressor {
    constructor(input: Uint8Array);
    maxCompressedLength(): number;
    compressToBuffer(output: Uint8Array): number;
  }
}

declare module 'snappyjs/snappy_decompressor' {
  export class SnappyDecompressor {
    constructor(input: Uint8Array);
    readUncompressedLength(): number;
    uncompressToBuffer(output: Uint8Array): boolean;
  }
}
