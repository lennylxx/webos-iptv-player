import { createLogger } from '../utils/logger';

const log = createLogger('Mpegts');
const MPEGTS_SCRIPT = 'js/mpegts.js';

type MpegtsNamespace = typeof import('mpegts.js').default;

interface MpegtsWindow extends Window {
  __mpegts?: MpegtsNamespace;
  mpegts?: MpegtsNamespace;
}

let scriptPromise: Promise<MpegtsNamespace> | null = null;

// The preview bundles mpegts.js as a global; the TV loads it on the first TS
// channel, so a session without one never compiles it.
export function loadMpegts(): Promise<MpegtsNamespace> {
  const win = window as MpegtsWindow;
  const ready = win.__mpegts || win.mpegts;
  if (ready) return Promise.resolve(ready);
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<MpegtsNamespace>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = MPEGTS_SCRIPT;
    script.onload = () => {
      if (win.mpegts) resolve(win.mpegts);
      else reject(new Error('mpegts.js loaded without its global'));
    };
    script.onerror = () => reject(new Error(`Failed to load ${MPEGTS_SCRIPT}`));
    document.head.appendChild(script);
  }).catch(error => {
    scriptPromise = null;
    log.warn('mpegts.js load failed', 'event=playback.mpegts.load.failed', error);
    throw error;
  });
  return scriptPromise;
}
