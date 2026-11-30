/**
 * Aspect ratio feature — webOS service integration. Registers
 * setAspectRatio, which only the app itself may call. The TV keeps a picture
 * aspect ratio per app (settingsservice category aspectRatio, key arcPerApp);
 * the web app's own identity is denied that service, so it asks here. Where
 * settingsservice refuses the key to every identity, the service crops and
 * places the app's own media through videooutput instead.
 */

import { appMethod, lunaFailure, type AppMsg, type LunaFailure, type LunaRegistry, type Respond } from '../luna-reply';
import { createLogger } from '../logger';
import { BUS_ERROR, type LunaCall, type LunaReply } from '../palmbus';
import { ASPECT_METHOD, isTvAspectValue, VIDEO_BACKEND, type AspectFailure } from '../shared/aspect';
import { findAppVideo, videoDisplay, videoWindow, type VideoDisplay } from './videooutput';

const log = createLogger('aspect');

const SETTINGS_URI = 'luna://com.webos.settingsservice/setSystemSettings';
const VIDEO_URI = 'luna://com.webos.service.videooutput/';
const TIMEOUT_MS = 5000;

export type AspectLunaMsg = AppMsg<{ value?: unknown; mediaId?: unknown; display?: unknown }>;

interface Job {
  value: string;
  mediaId: string;
  display: VideoDisplay;
  respond: Respond;
}

// settingsservice refusing the key, as opposed to failing to answer.
const SETTINGS_REFUSED = /denied|not permitted|not allowed|unknown method|not supported|unsupported/i;

function failure(reason: AspectFailure, text: string, extra?: { backend: string }): LunaFailure {
  return extra ? lunaFailure(reason, text, extra) : lunaFailure(reason, text);
}

function replyText(reply: LunaReply, fallback: string): string {
  return typeof reply.errorText === 'string' && reply.errorText ? reply.errorText : fallback;
}

export function registerAspectService(service: LunaRegistry<AspectLunaMsg>, appId: string, call: LunaCall | null): void {
  // One write at a time, and only the newest waits: a slow or timed-out
  // write must not land after a newer one.
  let busy = false;
  let waiting: Job | null = null;
  // Set once settingsservice refuses the key; kept for the service's life.
  let useVideoOutput = false;

  const finish = (): void => {
    busy = false;
    const next = waiting;
    waiting = null;
    if (next) run(next);
  };

  const run = (job: Job): void => {
    busy = true;
    let settled = false;
    let cancel: (() => void) | null = null;
    // Each step's answer counts only while that step is the current one.
    let step = 0;
    const complete = (result: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      job.respond(result);
      finish();
    };
    const fail = (reason: AspectFailure, text: string, video: boolean): void => {
      log.warn(ASPECT_METHOD + ' outcome=failed reason=' + reason);
      complete(failure(reason, text, video ? { backend: VIDEO_BACKEND } : undefined));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      if (cancel) cancel();
      fail('timeout', 'Aspect ratio request did not answer', useVideoOutput);
    }, TIMEOUT_MS);
    const request = (uri: string, parameters: Record<string, unknown>, done: (reply: LunaReply) => void): void => {
      const current = ++step;
      cancel = null;
      const handle = call!(uri, parameters, reply => {
        if (settled || current !== step) return;
        cancel = null;
        done(reply);
      });
      if (!settled && current === step) cancel = handle;
    };
    const videoFailure = (reply: LunaReply, text: string): void => {
      fail(reply.errorCode === BUS_ERROR ? BUS_ERROR : 'video_failed', replyText(reply, text), true);
    };
    // Expected until the app's media is connected; the app retries then.
    const pending = (): void => complete(failure('video_pending', 'The video is not ready', {
      backend: VIDEO_BACKEND,
    }));
    const applyVideo = (): void => {
      if (!job.mediaId) {
        pending();
        return;
      }
      request(VIDEO_URI + 'getStatus', {}, reply => {
        if (reply.returnValue !== true) {
          videoFailure(reply, 'Video status request failed');
          return;
        }
        const video = findAppVideo(reply.video, appId, job.mediaId);
        if (!video) {
          pending();
          return;
        }
        request(VIDEO_URI + 'display/setDisplayWindow', videoWindow(video, job.value, job.display), result => {
          if (result.returnValue === true) complete({ returnValue: true, value: job.value, backend: VIDEO_BACKEND });
          else videoFailure(result, 'Video window request failed');
        });
      });
    };
    if (useVideoOutput) {
      applyVideo();
      return;
    }
    request(SETTINGS_URI,
      { category: 'aspectRatio', app_id: appId, settings: { arcPerApp: job.value } }, reply => {
        if (reply.returnValue === true) {
          complete({ returnValue: true, value: job.value });
          return;
        }
        const text = replyText(reply, '');
        if (reply.errorCode === BUS_ERROR || !SETTINGS_REFUSED.test(text)) {
          fail(reply.errorCode === BUS_ERROR ? BUS_ERROR : 'settings_failed', text || 'setSystemSettings failed', false);
          return;
        }
        useVideoOutput = true;
        log.warn('Aspect ratio fallback', 'event=player.aspect.fallback', 'backend=videooutput',
          'reason=' + (/denied|not permitted|not allowed/i.test(text) ? 'settings_denied' : 'settings_unsupported'));
        applyVideo();
      });
  };

  appMethod(service, appId, ASPECT_METHOD, log, (payload, respond) => {
    const value = payload.value;
    if (!isTvAspectValue(value)) {
      respond(failure('bad_value', 'Unsupported aspect ratio'));
      return;
    }
    if (!call) {
      log.warn(ASPECT_METHOD + ' outcome=failed reason=no_bus');
      respond(failure('no_bus', 'Luna bus unavailable'));
      return;
    }
    const mediaId = payload.mediaId;
    const display = videoDisplay(payload.display);
    if ((mediaId !== undefined && (typeof mediaId !== 'string' || !mediaId || mediaId.length > 128)) || !display) {
      respond(failure('bad_display', 'Invalid video or display'));
      return;
    }
    const job: Job = { value: value, mediaId: typeof mediaId === 'string' ? mediaId : '', display: display, respond: respond };
    if (!busy) {
      run(job);
      return;
    }
    if (waiting) waiting.respond(failure('superseded', 'A newer value was requested'));
    waiting = job;
  });
}
