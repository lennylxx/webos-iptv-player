import type { MediaInfo } from './media-info';

export type InspectionMode = 'mkv' | 'webm' | 'mp4';

export interface VodProxyOptions {
  inspection: InspectionMode | null;
  connectionLimit: number;
  adaptive: boolean;
}

export interface ProxyOpenPayload {
  url?: unknown;
  headers?: unknown;
  vod?: unknown;
}

export interface Tx3gStyle {
  face: number;
  size: number;
  rgba: number;
}

export interface Tx3gRun extends Tx3gStyle {
  from: number;
  to: number;
}

export type WebVttLayout = 'matroska' | 'webm';

export interface InspectionTrack {
  mp4Codec?: 'tx3g' | 'wvtt';
  webVtt?: WebVttLayout;
  tx3gStyle?: Tx3gStyle;
  // Languages of same-group forc sources, normalized by the app's ISO tables.
  forcedBy?: string[];
  assHeader?: string;
  number: number;
  name: string;
  language: string;
  isDefault: boolean;
  isForced: boolean;
}

export interface InspectionCue {
  fallback?: boolean;
  sttg?: string;
  styles?: Tx3gRun[];
  track: number;
  offset: number;
  start: number;
  end: number;
  text: string;
}

export interface EmbeddedAudioTrack {
  language: string;
  isDefault: boolean;
}

export interface InspectionUpdate {
  info?: MediaInfo;
  tracks?: InspectionTrack[];
  audioTracks?: EmbeddedAudioTrack[];
  cues?: InspectionCue[];
}

export const INSPECTION_METHOD = 'inspectProxy';
export const INSPECTION_PATH = '/inspect';
export const MAX_INSPECTION_CUES = 512;
export const MAX_INSPECTION_TEXT = 128 * 1024;

export interface InspectionEvent {
  returnValue: true;
  token: string;
  update: InspectionUpdate;
}
