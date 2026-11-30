/**
 * Luna calls on an anonymous palmbus handle, for services that refuse the
 * service's own identity.
 */

// The bus itself failed, not the service called; a fresh handle may work.
export const BUS_ERROR = 'bus_error';

export interface LunaReply {
  returnValue?: boolean;
  errorCode?: unknown;
  errorText?: unknown;
  [field: string]: unknown;
}

// Sends one Luna request and answers once with its parsed payload; the
// returned function cancels it.
export type LunaCall = (
  uri: string,
  payload: Record<string, unknown>,
  done: (reply: LunaReply) => void,
) => () => void;

interface PalmbusRequest {
  addListener(event: 'response', listener: (message: { payload(): string }) => void): void;
  cancel(): void;
}

interface PalmbusHandle {
  call(uri: string, payload: string): PalmbusRequest;
}

type PalmbusModule = { Handle: new (name: string, publicBus?: boolean) => PalmbusHandle };

// Some services deny the service's own identity but answer an anonymous
// handle (settingsservice's per-app aspect ratio, for one).
export function anonymousLunaCall(palmbus?: PalmbusModule): LunaCall | null {
  let bus = palmbus;
  if (!bus) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      bus = require('palmbus') as PalmbusModule;
    } catch {
      return null;
    }
  }
  const Handle = bus.Handle;
  let handle: PalmbusHandle | null = null;
  return (uri, payload, done) => {
    let request: PalmbusRequest | null = null;
    let used: PalmbusHandle | null = null;
    const cancel = (): void => {
      if (!request) return;
      try {
        request.cancel();
      } catch {
        // Already complete.
      }
      request = null;
    };
    // A handle that threw, garbled a reply, or never answered may be dead;
    // the next write builds a new one.
    const drop = (): void => {
      cancel();
      if (handle === used) handle = null;
    };
    try {
      if (!handle) {
        try {
          handle = new Handle('');
        } catch {
          handle = new Handle('', true);
        }
      }
      used = handle;
      request = handle.call(uri, JSON.stringify(payload));
      request.addListener('response', (message) => {
        let reply: unknown;
        try {
          reply = JSON.parse(message.payload());
        } catch {
          reply = null;
        }
        if (reply === null || typeof reply !== 'object' || Array.isArray(reply)) {
          drop();
          done({ returnValue: false, errorCode: BUS_ERROR, errorText: 'Invalid Luna response' });
          return;
        }
        cancel();
        done(reply as LunaReply);
      });
    } catch (e) {
      drop();
      done({ returnValue: false, errorCode: BUS_ERROR, errorText: e instanceof Error ? e.message : String(e) });
    }
    // A caller cancels a request still open only when it gave up waiting.
    return () => {
      if (request) drop();
    };
  };
}
