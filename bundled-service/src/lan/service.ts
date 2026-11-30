/**
 * LAN feature — webOS service integration. Owns the shared HTTP server's
 * lifecycle (bind/rebind/teardown) and the Luna methods the in-app client
 * drives (start/stop/heartbeat) plus the serviceEvents push channel. The pure
 * HTTP routing lives in lan/server.ts; setup and upload state live in their
 * respective modules.
 */

import * as http from 'http';
import { SetupActionStore } from '../setup/actions';
import { SetupStateStore } from '../setup/state';
import { CompanionBridge } from '../companion/bridge';
import { createVolumeControl, type VolumeControl } from '../companion/audio';
import { newSetupCredentials, startServer, type ServiceChangeEvent } from './server';
import { createKeepAlive, type ActivityManagerLike } from '../keep-alive';
import { createLogger } from '../logger';

const log = createLogger('lan');

// Minimal shape of the webos-service Service object this module uses.
interface LunaService {
  register(method: string, handler: (msg: LunaMsg) => void): void;
  activityManager: ActivityManagerLike;
}

type LunaMsg = {
  respond: (r: unknown) => void;
  isSubscription?: boolean;
  // Per webos-service: msg is an EventEmitter; clients dropping their end
  // surface as a 'cancel' event on the msg. We use this for subscription
  // cleanup. (msg.cancel() exists too but is a *server-side* trigger taking
  // no arguments, not a callback-registering API.)
  on?: (event: 'cancel', listener: () => void) => void;
};

// Non-webOS fallback (e.g. local testing): start the HTTP server directly with
// no Luna bus. There are no push subscribers off-device, so onChange is a no-op.
export function startLanStandalone(dataDir: string): void {
  startServer(0, dataDir, () => { /* no serviceEvents subscribers off-device */ })
    .catch((err) => log.error('startServer failed:', err));
}

// Wire the shared LAN feature onto the Luna service.
export function registerLanService(
  service: LunaService,
  dataDir: string,
  volume: VolumeControl = createVolumeControl(null),
): void {
  let server: http.Server | null = null;
  let actualPort: number | null = null;
  // `start` messages that arrive while the HTTP server is binding; each is
  // answered once the bind settles.
  const pendingStarts: Array<{ respond: (r: unknown) => void }> = [];
  // Subscribers to the `serviceEvents` push channel. Each entry is a Luna msg
  // retained from a subscribe request; the service calls msg.respond() to push.
  const subscribers: LunaMsg[] = [];
  const setupActions = new SetupActionStore();
  const setupState = new SetupStateStore();
  const companion = new CompanionBridge();
  // Kept across stop and start, with the last port, so a phone page open on
  // the setup URL reconnects when the app returns to the foreground.
  const credentials = newSetupCredentials();
  let lastPort = 0;
  // The HTTP server binds only on `start`, never at wire-up: other methods
  // (e.g. a dev-mode reminder at air time) spawn this process with the app
  // closed, and must not open a LAN port.
  const keepAlive = createKeepAlive(() => service.activityManager, 'keepAlive', log);
  let bindInProgress = false;

  function broadcastChange(event: ServiceChangeEvent): void {
    if (subscribers.length === 0) return;
    log.info('broadcasting ' + event + ' to ' + subscribers.length + ' subscriber(s)');
    for (let i = 0; i < subscribers.length;) {
      const sub = subscribers[i];
      try {
        sub.respond({ event });
        i++;
      } catch (e) {
        log.warn('subscriber respond failed, dropping:', e);
        subscribers.splice(i, 1);
      }
    }
  }

  function ensureServer(): void {
    if (server || bindInProgress) return;
    bindInProgress = true;
    log.info('(re)binding HTTP server');
    const bind = (port: number): Promise<{ server: http.Server; port: number }> =>
      startServer(port, dataDir, broadcastChange, setupActions, setupState, companion, volume, credentials);
    bind(lastPort).catch((err: NodeJS.ErrnoException) => {
      if (!lastPort || err.code !== 'EADDRINUSE') throw err;
      log.info('previous port ' + lastPort + ' is taken; binding a new one');
      return bind(0);
    }).then((r) => {
      bindInProgress = false;
      server = r.server;
      actualPort = r.port;
      lastPort = r.port;
      log.info('HTTP server ready on port ' + actualPort);
      keepAlive.hold();
      // Drain any `start` calls that arrived before this bind finished.
      for (const m of pendingStarts) m.respond({ running: true, port: actualPort });
      pendingStarts.length = 0;
    }).catch((err) => {
      bindInProgress = false;
      log.error('startServer failed:', err);
      const msg = err instanceof Error ? err.message : String(err);
      for (const m of pendingStarts) m.respond({ running: false, error: msg });
      pendingStarts.length = 0;
    });
  }

  service.register('start', (msg) => {
    log.info('start method invoked');
    if (actualPort !== null) {
      msg.respond({ running: true, port: actualPort });
    } else {
      // Server still binding (or was torn down by stop and needs a fresh
      // bind) — queue this msg and kick a bind if one isn't already in
      // flight. The queue drains as soon as the bind resolves.
      pendingStarts.push(msg);
      ensureServer();
    }
  });

  service.register('heartbeat', (msg) => {
    msg.respond({ running: !!server, port: actualPort });
  });

  // Graceful shutdown. The app calls this when it is backgrounded
  // (visibility → hidden) so the LAN HTTP port is released. The Node
  // process stays alive (Luna connection keeps the event loop running) so
  // a subsequent `start` rebinds via ensureServer() — Luna does NOT need
  // to respawn us.
  service.register('stop', (msg) => {
    log.info('stop method invoked');
    // Drop all push subscribers — their connections are scoped to this
    // service lifetime and would be stale after a restart anyway.
    const droppedSubs = subscribers.length;
    subscribers.length = 0;
    keepAlive.release();
    // Held phone requests would keep the closing server's sockets open.
    companion.reset();
    const wasRunning = !!server;
    if (server) {
      const s = server;
      server = null;
      actualPort = null;
      s.close((err) => {
        if (err) log.warn('server.close error:', err);
        else log.info('HTTP server closed');
      });
    }
    msg.respond({ stopped: wasRunning, droppedSubscribers: droppedSubs });
  });

  // Push channel: clients subscribe once and the service calls
  // msg.respond({event}) whenever uploads mutate or a setup action is queued.
  service.register('serviceEvents', (msg) => {
    if (msg.isSubscription) {
      if (subscribers.indexOf(msg) < 0) subscribers.push(msg);
      log.info('serviceEvents subscriber added, total=' + subscribers.length);
      // Per webos-service API: clients drop themselves by closing their end,
      // which the lib surfaces as a 'cancel' event on the msg. msg.cancel()
      // (no-arg) is a server-side trigger that we never need to call.
      if (typeof msg.on === 'function') {
        msg.on('cancel', () => {
          const index = subscribers.indexOf(msg);
          if (index >= 0) subscribers.splice(index, 1);
          log.info('serviceEvents subscriber cancelled, total=' + subscribers.length);
        });
      }
    }
    msg.respond({ subscribed: !!msg.isSubscription });
  });
}
