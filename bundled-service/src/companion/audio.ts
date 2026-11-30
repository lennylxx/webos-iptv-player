/**
 * TV volume and mute for the phone remote, through com.webos.audio on the
 * service's anonymous palmbus handle. A TV that refuses it reports the
 * control unavailable, and the server hands the press to the app instead.
 */

import type { LunaCall, LunaReply } from '../palmbus';
import { afterChange, parseVolume, VOLUME_UNAVAILABLE, volumeRequest, type VolumeAction, type VolumeStatus } from '../shared/volume';

const AUDIO_URI = 'luna://com.webos.audio/';
const TIMEOUT_MS = 3000;

export interface VolumeControl {
  status(done: (status: VolumeStatus) => void): void;
  apply(action: VolumeAction, done: (status: VolumeStatus) => void): void;
}

export function createVolumeControl(call: LunaCall | null): VolumeControl {
  const request = (method: string, payload: Record<string, unknown>, done: (reply: LunaReply | null) => void): void => {
    if (!call) {
      done(null);
      return;
    }
    let settled = false;
    const finish = (reply: LunaReply | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(reply);
    };
    const timer = setTimeout(() => {
      cancel();
      finish(null);
    }, TIMEOUT_MS);
    const cancel = call(AUDIO_URI + method, payload, finish);
  };
  const status = (done: (status: VolumeStatus) => void): void => {
    request('getVolume', {}, (reply) => done(reply ? parseVolume(reply) : VOLUME_UNAVAILABLE));
  };
  return {
    status: status,
    apply: (action, done) => {
      const press = volumeRequest(action);
      request(press.method, press.payload, (reply) => {
        if (!reply || reply.returnValue === false) {
          done(VOLUME_UNAVAILABLE);
          return;
        }
        status(read => done(afterChange(action, read)));
      });
    },
  };
}
