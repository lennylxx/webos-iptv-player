// The app's Stalker portal requests to the bundled service. The service
// sends the `Cookie: mac=...` and User-Agent a portal expects, which the
// page cannot.

import type { StalkerChannel, StalkerGenre, StalkerProgram } from './stalker-protocol';

export const STALKER_METHOD = 'stalkerRequest';

export type StalkerOpName = 'catalog' | 'link' | 'epg';

export interface StalkerRequestPayload {
  /** Portal address as the user typed it, e.g. `http://host/c/`. */
  portalUrl: string;
  mac: string;
  op: StalkerOpName;
  /** `link`: the channel's raw `cmd`. */
  cmd?: string;
  /** `epg`: the channel id. */
  channelId?: string;
  /** `epg`: how many programmes, 1 to 20. */
  size?: number;
}

// Every errorCode a failed request answers with.
export type StalkerFailure =
  | 'denied'
  | 'bad_request'
  | 'bad_portal'
  | 'bad_mac'
  | 'https_unsupported'
  | 'handshake_failed'
  | 'auth'
  | 'timeout'
  | 'network'
  | 'too_large'
  | 'bad_response'
  | 'no_link';

export interface StalkerCatalogReply {
  returnValue: true;
  genres: StalkerGenre[];
  channels: StalkerChannel[];
}

export interface StalkerLinkReply {
  returnValue: true;
  /** A playable URL, short-lived on most portals. */
  url: string;
}

export interface StalkerEpgReply {
  returnValue: true;
  programs: StalkerProgram[];
}
