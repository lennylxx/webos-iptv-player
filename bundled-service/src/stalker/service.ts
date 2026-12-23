/**
 * Stalker portal feature — webOS service integration. Registers
 * stalkerRequest, which only the app itself may call; the portal protocol
 * lives in client.ts.
 */

import { stalkerRequest, type StalkerRequestInput } from './client';
import { appMethod, type AppMsg, type LunaRegistry } from '../luna-reply';
import { createLogger } from '../logger';
import { STALKER_METHOD } from '../shared/stalker';

const log = createLogger('stalker');

export type StalkerLunaMsg = AppMsg<StalkerRequestInput>;

const OP_NAME = /^[a-z]{1,16}$/;

export function registerStalkerService(service: LunaRegistry<StalkerLunaMsg>, appId: string): void {
  appMethod(service, appId, STALKER_METHOD, log, (payload, respond) => {
    const op = typeof payload.op === 'string' && OP_NAME.test(payload.op) ? payload.op : 'unknown';
    stalkerRequest(payload, (result) => {
      // No portal, MAC, token, or channel in the log.
      if (result.returnValue) log.info(STALKER_METHOD + ' op=' + op + ' outcome=ok');
      else log.info(STALKER_METHOD + ' op=' + op + ' outcome=failed reason=' + result.errorCode);
      respond(result);
    });
  });
}
