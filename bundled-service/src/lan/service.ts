/**
 * LAN feature — webOS service integration. Owns the shared HTTP server's
 * lifecycle (bind/rebind/teardown) and the Luna methods the in-app client
 * drives (start/stop/heartbeat) plus the serviceEvents push channel. The pure
 * HTTP routing lives in lan/server.ts; setup and upload state live in their
 * respective modules.
 */

import * as http from 'http';
import * as fs from 'fs';
import * as path from 'path';
import { SetupActionStore } from '../setup/actions';
import { SetupStateStore } from '../setup/state';
import { CompanionBridge } from '../companion/bridge';
import { createVolumeControl, type VolumeControl } from '../companion/audio';
import { startServer, type ServiceChangeEvent } from './server';
import { loadSetupCredentials } from './credentials';
import { createKeepAlive, type ActivityManagerLike } from '../keep-alive';
import { createLogger } from '../logger';

const log = createLogger('lan');

// Easy-to-type ports for the phone page, tried in order; the OS picks one
// when all are taken. All sit below Linux's ephemeral range (32768+), so
// the TV's own outgoing connections never hold them.
export const LAN_PORTS: readonly number[] = [16888, 13579, 19999];

// The bound port outlives the process too: a phone keeps its token per
// origin, port included, so a new port would mean pairing again.
const PORT_FILE = '.lan-port';

function loadPort(dataDir: string): number {
  try {
    const port = parseInt(String(fs.readFileSync(path.join(dataDir, PORT_FILE), 'utf-8')), 10);
    return port > 0 && port < 65536 ? port : 0;
  } catch {
    return 0;
  }
}

function savePort(dataDir: string, port: number): void {
  try {
    fs.writeFileSync(path.join(dataDir, PORT_FILE), String(port));
  } catch (e) {
    log.warn('event=lan.port_save_failed reason=' + String((e as NodeJS.ErrnoException).code || 'unknown'));
  }
}

// How long the server outlives the app's last subscription: a page reload
// ends one and opens the next.
const IDLE_STOP_MS = 10 * 1000;

// Minimal shape of the webos-service Service object this module uses.
interface LunaService {
  // webos-service tracks a method's subscriptions only when it has an
  // onCancel, and reports there, not on the msg, that a client dropped one.
  register(method: string, handler: (msg: LunaMsg) => void, onCancel?: (msg: LunaMsg) => void): void;
  activityManager: ActivityManagerLike;
}

type LunaMsg = {
  respond: (r: unknown) => void;
  isSubscription?: boolean;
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
  preferredPorts: readonly number[] = LAN_PORTS,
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
  // The token outlives the process, so a bookmarked phone page stays paired.
  const credentials = loadSetupCredentials(dataDir);
  // The bound port is tried first again, so a phone page open on it keeps
  // its saved token (stored per origin, port included) and reconnects when
  // the app returns to the foreground.
  let lastPort = loadPort(dataDir);
  // Whether the app wants the server: a stop that lands while a bind is in
  // flight closes what that bind opens.
  let wanted = false;
  // The HTTP server binds only on `start`, never at wire-up: other methods
  // (e.g. a dev-mode reminder at air time) spawn this process with the app
  // closed, and must not open a LAN port.
  const keepAlive = createKeepAlive(() => service.activityManager, 'keepAlive', log);
  let bindInProgress = false;
  let idleStop: ReturnType<typeof setTimeout> | null = null;

  function cancelIdleStop(): void {
    if (idleStop !== null) clearTimeout(idleStop);
    idleStop = null;
  }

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
    const candidates = lastPort ? [lastPort] : [];
    for (const port of preferredPorts) if (port !== lastPort) candidates.push(port);
    candidates.push(0);
    // Any refusal moves on, since firmware may deny a port with more than EADDRINUSE.
    const bindFrom = (i: number): Promise<{ server: http.Server; port: number }> =>
      bind(candidates[i]).catch((err: NodeJS.ErrnoException) => {
        if (i + 1 >= candidates.length) throw err;
        log.info('event=lan.port_taken port=' + candidates[i] + ' code=' + String(err.code || 'unknown'));
        return bindFrom(i + 1);
      });
    bindFrom(0).then((r) => {
      bindInProgress = false;
      if (!wanted) {
        r.server.close();
        for (const m of pendingStarts) m.respond({ running: false, error: 'stopped' });
        pendingStarts.length = 0;
        return;
      }
      server = r.server;
      actualPort = r.port;
      if (r.port !== lastPort) savePort(dataDir, r.port);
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
    cancelIdleStop();
    wanted = true;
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

  // Graceful shutdown. The app calls `stop` when it is backgrounded
  // (visibility → hidden) so the LAN HTTP port is released. The Node
  // process stays alive (Luna connection keeps the event loop running) so
  // a subsequent `start` rebinds via ensureServer() — Luna does NOT need
  // to respawn us.
  function stop(): { stopped: boolean; droppedSubscribers: number } {
    cancelIdleStop();
    wanted = false;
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
    return { stopped: wasRunning, droppedSubscribers: droppedSubs };
  }

  service.register('stop', (msg) => {
    log.info('stop method invoked');
    msg.respond(stop());
  });

  // Push channel: clients subscribe once and the service calls
  // msg.respond({event}) whenever uploads mutate or a setup action is queued.
  service.register('serviceEvents', (msg) => {
    if (msg.isSubscription) {
      cancelIdleStop();
      if (subscribers.indexOf(msg) < 0) subscribers.push(msg);
      log.info('serviceEvents subscriber added, total=' + subscribers.length);
    }
    msg.respond({ subscribed: !!msg.isSubscription });
  }, (msg) => {
    const index = subscribers.indexOf(msg);
    if (index < 0) return;
    subscribers.splice(index, 1);
    log.info('serviceEvents subscriber cancelled, total=' + subscribers.length);
    if (subscribers.length > 0 || !wanted) return;
    // An app closed from outside is never hidden first, so it sends no `stop`.
    cancelIdleStop();
    idleStop = setTimeout(() => {
      log.info('event=lan.idle_stop');
      stop();
    }, IDLE_STOP_MS);
  });
}
