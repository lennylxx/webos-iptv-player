import { CONFIG } from '../config';
import { createLogger } from '../utils/logger';
import {
  STALKER_METHOD,
  type StalkerCatalogPage,
  type StalkerCatalogReply,
  type StalkerEpgReply,
  type StalkerLinkReply,
  type StalkerRequestPayload,
} from '../../shared/stalker';
import type { StalkerChannel, StalkerCredentials, StalkerGenre } from '../../shared/stalker-protocol';
import { lunaRequest, type LunaRequestHandle, type LunaRequestOptions, type LunaResponse } from './luna';

const log = createLogger('StalkerClient');

// The service renews a refused token and tries up to three endpoints, each
// with its own timeout, so one request can legitimately take a while.
export const STALKER_REQUEST_TIMEOUT_MS = 330000;

const REASON = /^[a-z0-9_]{1,32}$/;

type RequestLuna = (uri: string, options?: LunaRequestOptions) => LunaRequestHandle;

/**
 * `reason` is the service's errorCode (see StalkerFailure in shared/stalker),
 * `timeout` when the service never answered, or `unavailable` when the Luna
 * bus itself failed (no service on this device, for instance).
 */
export type StalkerResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: string; text: string };

export interface StalkerClient {
  catalog(credentials: StalkerCredentials): Promise<StalkerResult<StalkerCatalogReply>>;
  link(credentials: StalkerCredentials, cmd: string): Promise<StalkerResult<StalkerLinkReply>>;
  epg(credentials: StalkerCredentials, channelId: string, size?: number): Promise<StalkerResult<StalkerEpgReply>>;
}

function failureReason(response: LunaResponse): string {
  const code: unknown = response.errorCode;
  // A string code is the service's own; a numeric one is the Luna bus's.
  return typeof code === 'string' && REASON.test(code) ? code : 'unavailable';
}

export function createStalkerClient(requestLuna: RequestLuna = lunaRequest): StalkerClient {
  function call<T>(payload: StalkerRequestPayload): Promise<StalkerResult<T>> {
    return new Promise((resolve) => {
      let settled = false;
      let handle: LunaRequestHandle | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (result: StalkerResult<T>): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      timer = setTimeout(() => {
        if (handle) handle.cancel();
        log.warn('stalker ' + payload.op + ' timed out');
        finish({ ok: false, reason: 'timeout', text: 'The Stalker service did not answer' });
      }, STALKER_REQUEST_TIMEOUT_MS);
      handle = requestLuna(`luna://${CONFIG.SERVICE_ID}`, {
        method: STALKER_METHOD,
        parameters: payload as unknown as Record<string, unknown>,
        onSuccess: (response) => { finish({ ok: true, value: response as unknown as T }); },
        onFailure: (response) => {
          const reason = failureReason(response);
          // Never the portal, MAC, or channel: only the operation and the reason.
          log.warn('stalker ' + payload.op + ' failed: ' + reason);
          finish({ ok: false, reason: reason, text: typeof response.errorText === 'string' ? response.errorText : '' });
        },
      });
    });
  }

  // The service answers a long channel list in pages; this joins them.
  async function catalog(c: StalkerCredentials): Promise<StalkerResult<StalkerCatalogReply>> {
    let genres: StalkerGenre[] = [];
    const channels: StalkerChannel[] = [];
    let offset = 0;
    for (;;) {
      const page = await call<StalkerCatalogPage>({
        portalUrl: c.portalUrl, mac: c.mac, op: 'catalog', ...(offset > 0 ? { offset: offset } : {}),
      });
      if (!page.ok) return { ok: false, reason: page.reason, text: page.text };
      if (offset === 0) genres = page.value.genres;
      for (const channel of page.value.channels) channels.push(channel);
      const next = page.value.nextOffset;
      if (typeof next !== 'number' || next <= offset) break;
      offset = next;
    }
    return { ok: true, value: { returnValue: true, genres: genres, channels: channels } };
  }

  return {
    catalog: catalog,
    link: (c, cmd) => call<StalkerLinkReply>({ portalUrl: c.portalUrl, mac: c.mac, op: 'link', cmd: cmd }),
    epg: (c, channelId, size) => call<StalkerEpgReply>({
      portalUrl: c.portalUrl, mac: c.mac, op: 'epg', channelId: channelId, size: size,
    }),
  };
}

export const stalkerClient: StalkerClient = createStalkerClient();
