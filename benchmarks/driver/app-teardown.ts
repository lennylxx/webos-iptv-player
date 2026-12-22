import type { CDPSession } from '@playwright/test';

declare const send: CDPSession['send'];
type Command = Parameters<typeof send>[0];
type Params = Record<string, unknown>;
type Evaluate = <T>(fn: () => T) => Promise<T>;
type Log = (message: string) => void;
type Timeouts = { timeoutMs?: number; commandTimeoutMs?: number };

interface TargetEvent {
  sessionId?: string;
  targetId?: string;
  targetInfo?: { type: string; targetId: string };
}

declare global {
  interface Window {
    __benchmarkTeardown?: boolean;
  }
}

export interface TeardownClient {
  call(method: string, params?: Params): Promise<unknown>;
  on(method: string, listener: (event: TargetEvent) => void): () => void;
}

export interface StoppedAppPage {
  appUrl: string;
  identifier: string;
}

// Stops the app's page before the benchmark restores the device's data, so
// nothing the app still had running (a Search index write, an idle prewarm)
// can land after the restore. The page loads the app's own URL with a query
// that a script registered to run before any of the document's own stops,
// leaving a same-origin document without the app, whose storage the restore
// then uses. Chromium ends a document's dedicated workers with it; where the
// debugger can list workers, none may remain.

export const TEARDOWN_QUERY = 'benchmark-teardown';

function hasErrorFields(error: unknown): error is {
  message?: unknown;
  timedOut?: unknown;
  outcomeUnknown?: unknown;
  phase?: unknown;
  reason?: unknown;
} {
  return error !== null && (typeof error === 'object' || typeof error === 'function');
}

// A rejection's message, whatever was rejected: IndexedDB can fail with a
// null error, and a CDP or page failure may reject with a string.
export function errorMessage(error: unknown): string {
  if (hasErrorFields(error) && typeof error.message === 'string' && error.message) return error.message;
  if (error === null || error === undefined) return 'unknown error';
  return String(error);
}

const TEARDOWN_SOURCE = `if (location.search === '?${TEARDOWN_QUERY}') {
  window.stop();
  window.__benchmarkTeardown = true;
}`;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// How long a single CDP command or page evaluation may take in the stop and
// relaunch paths; the debugger connection has no timeout of its own.
export const COMMAND_TIMEOUT_MS = 10_000;

// `promise`, failing once `timeoutMs` passes without it settling, with an
// error naming `what` did not answer.
export function bounded<T>(promise: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${what} did not answer within ${String(timeoutMs)} ms`);
      reject(Object.assign(error, { timedOut: true }));
    }, timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

// Whether work failed without its outcome known: it ran out of time, or the
// debugger connection lost its answer after the command went out.
export function outcomeUnknown(error: unknown): boolean {
  if (!error) return false;
  return (hasErrorFields(error) && !!(error.timedOut || error.outcomeUnknown))
    || errorMessage(error).indexOf('CDP connection closed') >= 0;
}

// A CDP command bounded like `bounded`.
export function boundedCall<M extends Command>(
  client: TeardownClient, method: M, params: Params = {}, timeoutMs = COMMAND_TIMEOUT_MS,
) {
  const reply = Promise.resolve().then(() => client.call(method, params));
  return bounded(reply, timeoutMs, `CDP ${method}`) as ReturnType<typeof send<M>>;
}

// `client` sends CDP commands (`call`) and subscribes to events (`on`, which
// returns its unsubscribe); `evaluate(fn)` runs `fn` in the page. Every
// command and evaluation is bounded (`commandTimeoutMs`). A failure that
// recovering the app page fails too is reported with both.
export async function stopAppPage(
  client: TeardownClient, evaluate: Evaluate, options: Timeouts & { log?: Log } = {},
): Promise<StoppedAppPage> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const commandMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  const log = options.log ?? console.warn;
  const call = <M extends Command>(method: M, params?: Params) => boundedCall(client, method, params, commandMs);
  const run = <T>(fn: () => T, what: string) => bounded(Promise.resolve().then(() => evaluate(fn)), commandMs, what);
  await call('Page.enable');
  const { identifier } = await call('Page.addScriptToEvaluateOnNewDocument', { source: TEARDOWN_SOURCE });
  const workers = await trackWorkers(call, client, log);
  let appUrl = null;
  try {
    appUrl = await run(() => location.href.split(/[?#]/)[0], 'Reading the app page URL');
    await call('Page.navigate', { url: `${appUrl}?${TEARDOWN_QUERY}` });
    const started = Date.now();
    for (;;) {
      const stopped = await run(() => window.__benchmarkTeardown === true
        && !document.getElementById('view-channels'), 'Checking the stopped page').catch(() => false);
      if (stopped) break;
      if (Date.now() - started > timeoutMs) {
        const state = await run(() => JSON.stringify({
          url: location.href,
          marked: window.__benchmarkTeardown === true,
          app: !!document.getElementById('view-channels'),
        }), 'Reading the page state').catch(() => 'unknown');
        throw new Error(`The app page did not stop: ${String(state)}`);
      }
      await sleep(50);
    }
    while (workers.live.size) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`${String(workers.live.size)} app worker(s) still running after the page stopped`);
      }
      await sleep(50);
    }
    return { appUrl, identifier };
  } catch (error) {
    const recovery: string[] = [];
    await call('Page.removeScriptToEvaluateOnNewDocument', { identifier })
      .catch((failure) => recovery.push(errorMessage(failure)));
    if (appUrl) {
      await call('Page.navigate', { url: appUrl }).catch((failure) => recovery.push(errorMessage(failure)));
    }
    if (!recovery.length) throw error;
    throw new Error(`${errorMessage(error)} (recovering the app page also failed: ${recovery.join('; ')})`);
  } finally {
    await workers.stop();
  }
}

// Drops the teardown script; the caller loads `appUrl` again.
export async function releaseAppPage(client: TeardownClient, stopped: StoppedAppPage, commandTimeoutMs = COMMAND_TIMEOUT_MS) {
  await boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: stopped.identifier }, commandTimeoutMs);
}

// The page's workers, as the debugger attaches to each, from now until
// `stop`. Where it cannot list them, the set stays empty.
async function trackWorkers(
  call: (method: 'Target.setAutoAttach', params: Params) => Promise<unknown>, client: TeardownClient, log: Log,
) {
  const live = new Set<string | undefined>();
  const offAttached = client.on('Target.attachedToTarget', (event) => {
    if (event.targetInfo?.type === 'worker') live.add(event.sessionId ?? event.targetInfo.targetId);
  });
  const offDetached = client.on('Target.detachedFromTarget', (event) => {
    live.delete(event.sessionId ?? event.targetId);
  });
  let attached = true;
  try {
    await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false });
    // The workers already running are attached right after.
    await sleep(200);
  } catch (error) {
    attached = false;
    log(`The debugger cannot list workers (${errorMessage(error)}); the stopped document ends its own`);
  }
  return {
    live,
    async stop() {
      offAttached();
      offDetached();
      if (attached) {
        await call('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false }).catch(() => {});
      }
    },
  };
}

// Stops the app, runs `work` on its data in the stopped document, and loads
// the app again (`reload(appUrl)`) only once the work succeeded, so nothing
// the app had running or deferred can write over it. Work that fails leaves
// the page stopped and the backup in place: loading the app could let the
// user add data that the retry, replaying the backup, would erase. With
// `retry`, the error says to run it again; without, the work's own error
// goes to the caller, which cleans up.
export async function withAppStopped<T>(
  client: TeardownClient, evaluate: Evaluate, work: () => Promise<T>,
  options: {
    action?: string;
    retry?: string;
    reload?: (appUrl: string) => Promise<void>;
    log?: Log;
    commandTimeoutMs?: number;
  } = {},
): Promise<T> {
  const stopped = await stopAppPage(client, evaluate, { log: options.log, commandTimeoutMs: options.commandTimeoutMs });
  let result;
  try {
    result = await work();
  } catch (error) {
    if (!options.retry) throw error;
    const action = options.action || 'restore';
    // A work that timed out, or whose answer the connection lost, may still
    // be writing: nothing cancels it.
    if (outcomeUnknown(error)) {
      throw new Error(`The ${action} did not finish (${errorMessage(error)}); its outcome is unknown, as a write `
        + `already in flight is not cancelled. The app stays stopped. Run ${options.retry} again, which `
        + 'restores from the backup if it is still there.');
    }
    throw new Error(`The ${action} failed (${errorMessage(error)}); `
      + `the app stays stopped and the backup is kept. Run ${options.retry} again to finish it.`);
  }
  try {
    await releaseAppPage(client, stopped, options.commandTimeoutMs);
    if (options.reload) await options.reload(stopped.appUrl);
  } catch (error) {
    // The work is done; only loading the app again failed.
    const relaunch = new Error(`The app could not be loaded again after the ${options.action || 'restore'} (${errorMessage(error)})`);
    throw Object.assign(relaunch, { phase: 'relaunch', reason: errorMessage(error) });
  }
  return result;
}

// Cleans up after a run: skipped when no fixture work started and no backup
// is left; otherwise reports the run's failure, if any, then the outcome.
// A failed stop or restore keeps the backup (cleanup deletes it last), so
// only then does it say to rerun `retry`; a failed relaunch after a restore
// says the data is back and the app needs launching. `describe` adds a
// best-effort note on what is restored, which only warns when it fails.
export async function automaticCleanup({
  fixtureStarted, backupExists, cleanup, describe, failure, retry, log = console.log, warn = console.error,
}: {
  fixtureStarted: boolean;
  backupExists: () => Promise<boolean>;
  cleanup: () => Promise<unknown>;
  describe?: () => Promise<string>;
  failure?: unknown;
  retry: string;
  log?: Log;
  warn?: Log;
}): Promise<'skipped' | 'cleaned' | 'failed' | 'relaunch-failed'> {
  if (!fixtureStarted && !(await backupExists().catch(() => true))) return 'skipped';
  if (failure) warn(`The benchmark failed (${errorMessage(failure)}); cleaning up automatically.`);
  try {
    await cleanup();
  } catch (error) {
    if (hasErrorFields(error) && error.phase === 'relaunch') {
      warn(`Automatic cleanup restored the TV's data and removed the backup, but the app could not be loaded again (${error.reason}); launch the app on the TV again.`);
      return 'relaunch-failed';
    }
    const message = errorMessage(error);
    const hint = message.indexOf(retry) >= 0 ? '' : ` (the backup is kept; run ${retry} to retry)`;
    warn(`Automatic cleanup failed: ${message}${hint}`);
    return 'failed';
  }
  let note = '';
  if (describe) {
    try {
      note = `; ${await describe()}`;
    } catch (error) {
      warn(`Automatic cleanup finished, but what it restored could not be read: ${errorMessage(error)}`);
      return 'cleaned';
    }
  }
  log(`Automatic cleanup finished${note}`);
  return 'cleaned';
}

// Runs `action` (a navigation or reload) and waits for the page's load
// event, both within one deadline: a load event with the command still
// pending, or the command with no load, fails the wait once it passes. The
// timer and listener always go, and no promise is left to reject later.
export async function waitForLoad(client: TeardownClient, action: () => Promise<unknown>, options: Timeouts = {}) {
  const timeoutMs = options.timeoutMs ?? 30_000;
  await boundedCall(client, 'Page.enable', {}, options.commandTimeoutMs);
  let timer: NodeJS.Timeout | undefined;
  let removeListener = () => {};
  const loaded = new Promise<void>((resolve) => {
    removeListener = client.on('Page.loadEventFired', () => resolve());
  });
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out waiting for the TV app to reload')), timeoutMs);
  });
  try {
    await Promise.race([Promise.all([action(), loaded]), deadline]);
  } finally {
    clearTimeout(timer);
    removeListener();
  }
}

// Loads `url` with the browser cache off, as a reload ignoring the cache
// does, and turns it back on; every command is bounded.
export async function navigateWithoutCache(client: TeardownClient, url: string, options: Timeouts = {}) {
  const commandMs = options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS;
  await boundedCall(client, 'Network.enable', {}, commandMs);
  await boundedCall(client, 'Network.setCacheDisabled', { cacheDisabled: true }, commandMs);
  let failure = null;
  try {
    await waitForLoad(client, () => client.call('Page.navigate', { url }), options);
  } catch (error) {
    failure = error;
  }
  try {
    await boundedCall(client, 'Network.setCacheDisabled', { cacheDisabled: false }, commandMs);
    await boundedCall(client, 'Network.disable', {}, commandMs);
  } catch (error) {
    if (!failure) throw error;
    throw new Error(`${errorMessage(failure)} (turning the cache back on also failed: ${errorMessage(error)})`);
  }
  if (failure) throw failure;
}

// What the debugger must support before any data is touched: scripts that
// run before a page's own, and evaluation that awaits a promise, which stop
// and restore need; with `minChromium`, at least that engine.
export async function checkDebuggerSupport(client: TeardownClient, options: { minChromium?: number } = {}) {
  const evaluated = await boundedCall(client, 'Runtime.evaluate', {
    expression: 'Promise.resolve(navigator.userAgent)',
    awaitPromise: true,
    returnByValue: true,
  }).catch(() => undefined);
  const userAgent = evaluated && evaluated.result ? evaluated.result.value : undefined;
  if (typeof userAgent !== 'string') {
    throw new Error('The debugger cannot await a promise, which the restore needs');
  }
  const match = /Chrome\/(\d+)/.exec(userAgent);
  const version = match ? Number(match[1]) : 0;
  if (options.minChromium && version < options.minChromium) {
    throw new Error(
      `The TV benchmark needs Chromium ${String(options.minChromium)} or later (webOS 22 or later); `
        + `this TV runs ${match ? `Chromium ${String(version)}` : 'an unknown engine'}`,
    );
  }
  try {
    await boundedCall(client, 'Page.enable');
    const { identifier } = await boundedCall(client, 'Page.addScriptToEvaluateOnNewDocument', { source: '' });
    await boundedCall(client, 'Page.removeScriptToEvaluateOnNewDocument', { identifier });
  } catch (error) {
    throw new Error(`The debugger cannot run a script before a page's own, which stopping the app needs: ${errorMessage(error)}`);
  }
  return version;
}
