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

export interface InspectionUpdate {
  info?: MediaInfo;
}

export const INSPECTION_METHOD = 'inspectProxy';
export const INSPECTION_PATH = '/inspect';

export interface InspectionEvent {
  returnValue: true;
  token: string;
  update: InspectionUpdate;
}
