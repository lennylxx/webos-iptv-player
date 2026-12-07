import { CONFIG } from '../config';
import { createLogger } from '../utils/logger';
import { isLunaAvailable, lunaRequest, type LunaRequestHandle } from './luna';
import { ReminderService } from './reminder-service';
import { setServicePort } from './service-http';

const log = createLogger('BundledService');

export interface BundledServiceHost {
  // The app went to the background; the service stops right after.
  onBackground(): void;
  onStop(): void;
  // The service started; its events were subscribed (best-effort) and
  // Developer Mode was checked.
  onReady(): Promise<void>;
  onSetupChanged(): void;
  onCompanionRequest(): void;
  onUploadsChanged(): void;
}

// The app's side of the bundled service: starts and stops it with the app's
// foreground state, subscribes to its events, and asks it for Developer Mode.
export class BundledServiceLifecycle {
  private starting = false;
  private restartAfterStart = false;
  private events: LunaRequestHandle | null = null;
  private remindersInitialized = false;

  constructor(private readonly host: BundledServiceHost) {}

  /**
   * Tie the bundled service's lifetime to the app's foreground state. The
   * service holds an open LAN HTTP port and a Luna keepAlive activity, so we
   * stop it when the app is backgrounded (visibility → hidden) so neither
   * the port nor the service process lingers across the rest of webOS. On
   * visibility → visible we restart it and resubscribe.
   *
   * visibilitychange is reliable on this firmware (verified empirically; the
   * Player module's suspend/resume listens to the same event).
   */
  bindVisibility(): void {
    let lastVisibility = document.visibilityState;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === lastVisibility) return;
      lastVisibility = document.visibilityState;
      if (document.visibilityState === 'hidden') {
        this.host.onBackground();
        log.info('App backgrounded — stopping bundled service');
        // The service closes what a start in flight opens: start again once it settles.
        if (this.starting) this.restartAfterStart = true;
        this.stop();
      } else if (document.visibilityState === 'visible') {
        if (this.starting) {
          log.info('App foregrounded while bundled service start is pending');
          return;
        }
        this.restart();
      }
    });
  }

  /**
   * Fire-and-forget Luna call to gracefully shut down the bundled service.
   * The service closes its HTTP listener, releases its keepAlive activity,
   * and lets the Node process exit so neither the port nor the process
   * persists in the background.
   */
  stop(): void {
    this.cancelEvents();
    this.host.onStop();
    if (!isLunaAvailable()) {
      setServicePort(null);
      return;
    }
    try {
      lunaRequest(`luna://${CONFIG.SERVICE_ID}`, {
        method: 'stop',
        parameters: {},
        onSuccess: (resp: unknown) => log.info('Bundled service stop onSuccess:', JSON.stringify(resp)),
        onFailure: (err: unknown) => log.warn('Bundled service stop onFailure:', JSON.stringify(err)),
      });
    } catch (e) {
      log.warn('Bundled service stop threw:', e);
    }
    // Forget the runtime port — next start will set it again via setServicePort.
    setServicePort(null);
  }

  /**
   * Ask the webOS Luna service bus to start the bundled webOS JS service
   * (see bundled-service/). On non-webOS environments (desktop preview, e2e)
   * this is a no-op — the bundled service is only available on device.
   *
   * We log onSuccess/onFailure explicitly so device logs (ares-inspect or
   * ares-monitor-log) show what happened, instead of guessing from silence.
   */
  start(): Promise<boolean> {
    if (this.starting) return Promise.resolve(false);
    this.starting = true;
    if (!isLunaAvailable()) {
      this.starting = false;
      log.debug('webOS Luna service bus not available — skipping bundled service start');
      return Promise.resolve(false);
    }
    log.info('Calling luna://' + CONFIG.SERVICE_ID + '/start ...');
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (started: boolean, why: string): void => {
        if (settled) return;
        settled = true;
        this.starting = false;
        log.info('Bundled service start settled:', why);
        resolve(started);
        if (this.restartAfterStart) {
          this.restartAfterStart = false;
          if (document.visibilityState === 'visible') setTimeout(() => this.restart(), 0);
        }
      };
      const timer = setTimeout(() => finish(false, 'timeout after 3s'), 3000);
      // NOTE: no trailing '/' on the URI — the Luna client appends '/' + method,
      // so a trailing slash here produces 'luna://.../service//start' (double
      // slash) which Luna treats as a missing method and returns onFailure.
      try {
        lunaRequest(`luna://${CONFIG.SERVICE_ID}`, {
          method: 'start',
          parameters: {},
          onSuccess: (resp: unknown) => {
            clearTimeout(timer);
            const lateSuccess = settled;
            if (document.visibilityState === 'hidden') {
              log.info('Bundled service started after app was hidden — stopping it');
              this.stop();
              finish(false, 'stopped after app hidden');
              return;
            }
            const reply = (resp && typeof resp === 'object' ? resp : {}) as { running?: unknown; port?: unknown };
            log.info('Bundled service start onSuccess:', JSON.stringify(resp));
            // A stop that landed mid-bind answers with the server closed.
            if (reply.running !== true || typeof reply.port !== 'number') {
              finish(false, 'not running');
              return;
            }
            setServicePort(reply.port);
            finish(true, 'onSuccess');
            if (lateSuccess) {
              void this.init()
                .catch(err => log.error('Late bundled service initialization failed:', err));
            }
          },
          onFailure: (err: unknown) => {
            clearTimeout(timer);
            log.error('Bundled service start onFailure:', JSON.stringify(err));
            finish(false, 'onFailure');
          },
        });
      } catch (e) {
        clearTimeout(timer);
        log.error('Bundled service start threw:', e);
        finish(false, 'threw');
      }
    });
  }

  // After a start: subscribe, ask for Developer Mode until one query answers,
  // then let the app sync.
  async init(): Promise<void> {
    if (document.visibilityState === 'hidden') return;
    this.subscribe();
    if (!this.remindersInitialized) {
      const initialized = await this.queryDevMode();
      ReminderService.reschedulePending();
      this.remindersInitialized = initialized;
    }
    await this.host.onReady();
  }

  private restart(): void {
    log.info('App foregrounded — restarting bundled service');
    void this.start()
      .then((started) => started ? this.init() : undefined)
      .catch(err => log.error('Bundled service restart failed:', err));
  }

  private cancelEvents(): void {
    if (!this.events) return;
    try {
      this.events.cancel();
    } catch (e) {
      log.warn('serviceEvents cancellation threw:', e);
    }
    this.events = null;
  }

  /**
   * Ask the bundled service whether Developer Mode is on. In dev mode reminders
   * fire an interactive system alert instead of the passive toast + in-app
   * prompt. Guarded: with no Luna bus (desktop/e2e) dev-mode stays false and we
   * keep the retail in-app path.
   */
  private queryDevMode(): Promise<boolean> {
    ReminderService.setDevMode(false);
    if (!isLunaAvailable()) {
      log.debug('Luna unavailable — dev-mode alert disabled, using in-app prompt');
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (initialized: boolean): void => {
        if (!settled) {
          settled = true;
          resolve(initialized);
        }
      };
      const timer = setTimeout(() => finish(false), 3000);
      try {
        lunaRequest(`luna://${CONFIG.SERVICE_ID}`, {
          method: 'getDevMode',
          parameters: {},
          onSuccess: (resp: unknown) => {
            clearTimeout(timer);
            const lateSuccess = settled;
            if (document.visibilityState === 'hidden') {
              finish(false);
              return;
            }
            const dev = !!(resp && typeof resp === 'object' && (resp as { devmode?: unknown }).devmode);
            ReminderService.setDevMode(dev);
            log.info('getDevMode:', dev);
            finish(true);
            if (lateSuccess) {
              this.remindersInitialized = true;
              ReminderService.reschedulePending();
            }
          },
          onFailure: (err: unknown) => {
            clearTimeout(timer);
            log.warn('getDevMode onFailure:', JSON.stringify(err));
            finish(false);
          },
        });
      } catch (e) {
        clearTimeout(timer);
        log.warn('getDevMode threw:', e);
        finish(false);
      }
    });
  }

  /**
   * Subscribe to the bundled service's `serviceEvents` push channel. Upload
   * changes refresh the managed upload list; phone setup changes consume the
   * queued Playlist, Xtream, or EPG action and reload channel data. No polling.
   *
   * Subscription is best-effort: if Luna isn't available (desktop/e2e) or
   * the subscribe call fails, we silently fall back to the explicit
   * refresh calls that bundled-service initialization runs on open.
   */
  private subscribe(): void {
    if (!isLunaAvailable()) {
      log.debug('Luna unavailable — service event subscription skipped');
      return;
    }
    this.cancelEvents();
    log.info('Subscribing to luna://' + CONFIG.SERVICE_ID + '/serviceEvents ...');
    try {
      this.events = lunaRequest(`luna://${CONFIG.SERVICE_ID}`, {
        method: 'serviceEvents',
        subscribe: true,
        parameters: {},
        onSuccess: (resp: unknown) => {
          log.info('serviceEvents push:', JSON.stringify(resp));
          if (resp && typeof resp === 'object' &&
              (resp as { subscribed?: unknown }).subscribed === true) return;
          if (resp && typeof resp === 'object' &&
              (resp as { event?: unknown }).event === 'setup-changed') {
            this.host.onSetupChanged();
            return;
          }
          if (resp && typeof resp === 'object' &&
              (resp as { event?: unknown }).event === 'companion-request') {
            this.host.onCompanionRequest();
            return;
          }
          this.host.onUploadsChanged();
        },
        onFailure: (err: unknown) => {
          log.warn('serviceEvents subscription failed:', JSON.stringify(err));
        },
      });
    } catch (e) {
      log.warn('serviceEvents subscribe threw:', e);
    }
  }
}
