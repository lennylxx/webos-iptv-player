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

export interface InspectionTrack {
  mp4Codec?: 'tx3g' | 'wvtt';
  assHeader?: string;
  number: number;
  name: string;
  language: string;
  isDefault: boolean;
  isForced: boolean;
}

export interface InspectionCue {
  fallback?: boolean;
  track: number;
  offset: number;
  start: number;
  end: number;
  text: string;
}

export interface InspectionUpdate {
  info?: MediaInfo;
  tracks?: InspectionTrack[];
  audioTracks?: { language: string; isDefault: boolean }[];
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
