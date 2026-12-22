// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import '../probes/parser-entry.ts';
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { channelKey } from '../../src/utils/channel-identity.ts';
import {
  automaticCleanup, bounded, checkDebuggerSupport, navigateWithoutCache, stopAppPage, TEARDOWN_QUERY, waitForLoad,
  withAppStopped, type TeardownClient,
} from './app-teardown.ts';
import { cleanupBenchmarkFixture, installBenchmarkFixture, measureFixtureSetup } from '../fixtures/storage.ts';
import { FIXTURE_FORMATS } from '../shared/types.ts';

const APP_URL = 'http://host/app/index.html';
const FIXTURE = {
  scale: 60, accountId: 'acct1', epgUrl: 'http://host/benchmark-epg', backupKey: '__backup__',
  ...FIXTURE_FORMATS,
};

function openDb() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('iptv', 1);
    request.onupgradeneeded = () => {
      for (const [name, keyPath] of [
        ['epg-cache', 'url'], ['catalog-cache', 'key'], ['playlist-cache', 'key'], ['playback-progress', 'key'],
        ['recently-watched', 'key'], ['user-meta', 'key'], ['search-index-cache', 'key'], ['cache-meta', 'category'],
      ]) request.result.createObjectStore(name, { keyPath });
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function storeKeys(name: string) {
  const db = await openDb();
  const keys = await new Promise<IDBValidKey[]>((resolve) => {
    const request = db.transaction(name).objectStore(name).getAllKeys();
    request.onsuccess = () => resolve(request.result);
  });
  db.close();
  return keys;
}

type Listener = Parameters<TeardownClient['on']>[1];
type Call = [string, Record<string, unknown>];

// A page whose app document holds timers and one worker until it navigates
// to the teardown URL, and whose debugger lists workers unless `targets` is off.
function fakePage({ workerExits = true, targets = true, hangs = () => false, evaluateHangs = () => false }: {
  workerExits?: boolean;
  targets?: boolean;
  hangs?: (method: string, params: Call[1], calls: Call[]) => boolean;
  evaluateHangs?: (source: string) => boolean;
} = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const calls: Call[] = [];
  const appTimers: NodeJS.Timeout[] = [];
  let teardown = false;
  const emit = (method: string, event: Parameters<Listener>[0]) => listeners.get(method)?.forEach(listener => listener(event));
  const client: TeardownClient = {
    on(method, listener) {
      const handlers = listeners.get(method) ?? new Set<Listener>();
      listeners.set(method, handlers);
      handlers.add(listener);
      return () => handlers.delete(listener);
    },
    async call(method, params = {}) {
      calls.push([method, params]);
      if (hangs(method, params, calls)) return new Promise(() => {});
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 's1' };
      if (method === 'Target.setAutoAttach') {
        if (!targets) throw new Error('unsupported');
        if (params.autoAttach) emit('Target.attachedToTarget', { sessionId: 'w1', targetInfo: { type: 'worker', targetId: 't1' } });
      }
      if (method === 'Page.navigate' && params.url === `${APP_URL}?${TEARDOWN_QUERY}`) {
        appTimers.forEach(clearTimeout);
        teardown = true;
        if (workerExits) setTimeout(() => emit('Target.detachedFromTarget', { sessionId: 'w1' }), 20);
      }
      return {};
    },
  };
  const evaluate = async <T>(fn: () => T): Promise<T> => {
    if (evaluateHangs(fn.toString())) return new Promise<never>(() => {});
    return (fn.toString().indexOf('location.href') !== -1 ? APP_URL : teardown) as T;
  };
  return { client, evaluate, calls, appTimers };
}

beforeEach(async () => {
  globalThis.indexedDB = new IDBFactory();
  localStorage.clear();
  (await openDb()).close();
});

describe('stopAppPage', () => {
  it('stops the app before the restore, so a write it had scheduled never lands', async () => {
    await installBenchmarkFixture(FIXTURE);
    const page = fakePage();
    // Due after the page stops, and so after the restore if it kept running.
    page.appTimers.push(setTimeout(async () => {
      const db = await openDb();
      db.transaction('playlist-cache', 'readwrite').objectStore('playlist-cache').put({ key: FIXTURE.playlistKey, stale: true });
    }, 400));
    await stopAppPage(page.client, page.evaluate, { log: () => {} });
    await cleanupBenchmarkFixture(FIXTURE);
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(await storeKeys('playlist-cache')).toEqual([]);
  });

  it('fails, and leaves the app loaded again, while an app worker keeps running', async () => {
    const page = fakePage({ workerExits: false });
    await expect(stopAppPage(page.client, page.evaluate, { timeoutMs: 200, log: () => {} }))
      .rejects.toThrow('app worker(s) still running');
    expect(page.calls.map(([method]) => method)).toContain('Page.removeScriptToEvaluateOnNewDocument');
    expect(page.calls[page.calls.length - 2]).toEqual(['Page.navigate', { url: APP_URL }]);
  });

  it('relies on the stopped document where the debugger cannot list workers', async () => {
    const page = fakePage({ targets: false });
    const log = vi.fn();
    await expect(stopAppPage(page.client, page.evaluate, { log })).resolves.toEqual({ appUrl: APP_URL, identifier: 's1' });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('cannot list workers'));
  });
});

describe('withAppStopped', () => {
  it('keeps a write the app had deferred from landing over a fixture install', async () => {
    const page = fakePage();
    page.appTimers.push(setTimeout(async () => {
      const db = await openDb();
      db.transaction('playlist-cache', 'readwrite').objectStore('playlist-cache').put({ key: FIXTURE.playlistKey, stale: true });
    }, 400));
    await withAppStopped(page.client, page.evaluate, () => installBenchmarkFixture(FIXTURE), {
      action: 'fixture install',
      log: () => {},
    });
    await new Promise(resolve => setTimeout(resolve, 500));
    const db = await openDb();
    const head = await new Promise<{ stale?: boolean; data: { channelCount: number } }>((resolve) => {
      const request = db.transaction('playlist-cache').objectStore('playlist-cache').get(FIXTURE.playlistKey);
      request.onsuccess = () => resolve(request.result);
    });
    db.close();
    expect(head.stale).toBeUndefined();
    expect(head.data.channelCount).toBe(FIXTURE.scale);
  });

  it('loads the app again only after the restore succeeded', async () => {
    const page = fakePage();
    const reload = vi.fn(async () => {});
    await expect(withAppStopped(page.client, page.evaluate, async () => 'restored', { reload, log: () => {} }))
      .resolves.toBe('restored');
    expect(page.calls.map(([method]) => method)).toContain('Page.removeScriptToEvaluateOnNewDocument');
    expect(reload).toHaveBeenCalledWith(APP_URL);
  });

  it('leaves the app stopped, and says to retry, when the restore fails', async () => {
    const page = fakePage();
    const reload = vi.fn(async () => {});
    await expect(withAppStopped(page.client, page.evaluate, async () => {
      throw new Error('setItem failed');
    }, { reload, retry: 'npm run bench -- cleanup --tv', log: () => {} }))
      .rejects.toThrow('the app stays stopped and the backup is kept. Run npm run bench -- cleanup --tv again');
    expect(reload).not.toHaveBeenCalled();
    expect(page.calls.map(([method]) => method)).not.toContain('Page.removeScriptToEvaluateOnNewDocument');
    expect(page.calls.filter(([method]) => method === 'Page.navigate'))
      .toEqual([['Page.navigate', { url: `${APP_URL}?${TEARDOWN_QUERY}` }]]);
  });
});

describe('checkDebuggerSupport', () => {
  const debuggerClient = ({ userAgent = 'Mozilla/5.0 Chrome/79.0', awaits = true, scripts = true } = {}) => ({
    on: () => () => {},
    async call(method: string) {
      if (method === 'Runtime.evaluate') return { result: awaits ? { type: 'string', value: userAgent } : { type: 'object' } };
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        if (!scripts) throw new Error('not found');
        return { identifier: 's1' };
      }
      return {};
    },
  });

  it('lets cleanup run on an engine older than a benchmark run needs', async () => {
    await expect(checkDebuggerSupport(debuggerClient())).resolves.toBe(79);
    await expect(checkDebuggerSupport(debuggerClient(), { minChromium: 80 })).rejects.toThrow('needs Chromium 80');
  });

  it('refuses a debugger that cannot await promises or run a script first', async () => {
    await expect(checkDebuggerSupport(debuggerClient({ awaits: false }))).rejects.toThrow('cannot await a promise');
    await expect(checkDebuggerSupport(debuggerClient({ scripts: false }))).rejects.toThrow('cannot run a script');
  });
});

describe('fixture setup', () => {
  it('times the fixture installation without charging for the parser bundle', async () => {
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const elapsed = await measureFixtureSetup(FIXTURE, {
        installParserBundle: async () => { now += 500; },
        evaluate: async () => { now += 30; },
      });
      expect(elapsed).toBe(30);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('automatic cleanup after a run', () => {
  it('reloads without deleting matching device records when bundle injection fails before backup', async () => {
    const key = channelKey({
      id: '', name: '', logo: '', group: '', extras: null, url: 'http://host/1',
      playlistIds: [], catchup: '', catchupSource: '', catchupDays: 0,
    });
    const records = {
      'catalog-cache': { key: `${FIXTURE.accountId}|vod_all` },
      'recently-watched': { key: `live:${key}` },
      'playback-progress': { key: `catchup:${key}:1`, value: { channelKey: key } },
    };
    const db = await openDb();
    const tx = db.transaction(Object.keys(records), 'readwrite');
    for (const [store, record] of Object.entries(records)) tx.objectStore(store).put(record);
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();

    const page = fakePage();
    const reload = vi.fn<(url: string) => Promise<void>>();
    const failure = new Error('bundle injection failed');
    await expect(withAppStopped(page.client, page.evaluate, () => measureFixtureSetup(FIXTURE, {
      installParserBundle: async () => { throw failure; },
      evaluate: (fn, options) => fn(options),
    }))).rejects.toBe(failure);
    await automaticCleanup({
      fixtureStarted: true, failure, backupExists: async () => false, retry: 'npm run bench -- cleanup --tv',
      cleanup: () => withAppStopped(page.client, page.evaluate, () => cleanupBenchmarkFixture(FIXTURE), { reload }),
      log: () => {}, warn: () => {},
    });
    expect(reload).toHaveBeenCalledWith(APP_URL);
    for (const [store, record] of Object.entries(records)) expect(await storeKeys(store)).toEqual([record.key]);
  });

  it('passes a failed install on unchanged, for the runner to clean up', async () => {
    const page = fakePage();
    const reload = vi.fn(async () => {});
    await expect(withAppStopped(page.client, page.evaluate, async () => {
      throw new Error('quota exceeded');
    }, { action: 'fixture install', reload, log: () => {} })).rejects.toThrow(/^quota exceeded$/);
    expect(reload).not.toHaveBeenCalled();
  });

  it('skips cleanup when no fixture work started and no backup is left', async () => {
    const cleanup = vi.fn(async () => 'done');
    await expect(automaticCleanup({
      fixtureStarted: false, backupExists: async () => false, cleanup, retry: 'npm run bench -- cleanup --tv', log: () => {}, warn: () => {},
    })).resolves.toBe('skipped');
    expect(cleanup).not.toHaveBeenCalled();
    await expect(automaticCleanup({
      fixtureStarted: false, backupExists: async () => true, cleanup, retry: 'npm run bench -- cleanup --tv', log: () => {}, warn: () => {},
    })).resolves.toBe('cleaned');
  });

  it('reports the run failure and the cleanup outcome, and says to rerun only when cleanup fails', async () => {
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    await automaticCleanup({
      fixtureStarted: true,
      backupExists: async () => true,
      failure: new Error('install failed'),
      cleanup: async () => {},
      describe: async () => 'the TV playlist cache holds 1 channels',
      retry: 'npm run bench -- cleanup --tv',
      log,
      warn: log,
    });
    expect(lines).toEqual([
      'The benchmark failed (install failed); cleaning up automatically.',
      'Automatic cleanup finished; the TV playlist cache holds 1 channels',
    ]);
    lines.length = 0;
    await expect(automaticCleanup({
      fixtureStarted: true,
      backupExists: async () => true,
      cleanup: async () => { throw new Error('app worker(s) still running'); },
      retry: 'npm run bench -- cleanup --tv',
      log,
      warn: log,
    })).resolves.toBe('failed');
    expect(lines).toEqual([
      'Automatic cleanup failed: app worker(s) still running (the backup is kept; run npm run bench -- cleanup --tv to retry)',
    ]);
  });
});

describe('cleanup outcomes', () => {
  const quiet = { log: () => {}, warn: () => {} };

  it('marks a failed relaunch after the work as such', async () => {
    const page = fakePage();
    await expect(withAppStopped(page.client, page.evaluate, async () => 'restored', {
      retry: 'npm run bench -- cleanup --tv',
      reload: async () => { throw new Error('load timed out'); },
      log: () => {},
    })).rejects.toMatchObject({
      phase: 'relaunch', message: 'The app could not be loaded again after the restore (load timed out)',
    });
  });

  it('says the data is back when only the relaunch failed, without a backup to retry from', async () => {
    const lines: string[] = [];
    const relaunch = Object.assign(new Error('The app could not be loaded again after the restore (load timed out)'), {
      phase: 'relaunch', reason: 'load timed out',
    });
    await expect(automaticCleanup({
      ...quiet,
      warn: line => lines.push(line),
      fixtureStarted: true,
      backupExists: async () => true,
      cleanup: async () => { throw relaunch; },
      retry: 'npm run bench -- cleanup --tv',
    })).resolves.toBe('relaunch-failed');
    expect(lines).toEqual([
      "Automatic cleanup restored the TV's data and removed the backup, but the app could not be loaded again (load timed out); launch the app on the TV again.",
    ]);
  });

  it('only warns when what it restored cannot be read', async () => {
    const lines: string[] = [];
    await expect(automaticCleanup({
      log: line => lines.push(line),
      warn: line => lines.push(line),
      fixtureStarted: true,
      backupExists: async () => true,
      cleanup: async () => {},
      describe: async () => { throw new Error('no page'); },
      retry: 'npm run bench -- cleanup --tv',
    })).resolves.toBe('cleaned');
    expect(lines).toEqual(['Automatic cleanup finished, but what it restored could not be read: no page']);
  });
});

describe('waitForLoad', () => {
  it('fails at its deadline when the page loads but the command never answers', async () => {
    vi.useFakeTimers();
    try {
      const listeners = new Set<Listener>();
      const client: TeardownClient = {
        on: (_method, listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        call: (method) => {
          if (method !== 'Page.navigate') return Promise.resolve({});
          setTimeout(() => listeners.forEach(listener => listener({})), 10);
          return new Promise(() => {});
        },
      };
      const waiting = waitForLoad(client, () => client.call('Page.navigate', { url: 'x' }), { timeoutMs: 1000 });
      const outcome = waiting.then(() => 'loaded', (error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await outcome).toBe('Timed out waiting for the TV app to reload');
      expect(listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails with the navigation, leaving nothing to reject later', async () => {
    vi.useFakeTimers();
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on('unhandledRejection', unhandled);
    try {
      const listeners = new Set<Listener>();
      const client: TeardownClient = {
        on: (_method, listener) => { listeners.add(listener); return () => listeners.delete(listener); },
        call: async (method) => {
          if (method === 'Page.navigate') throw new Error('net::ERR_FILE_NOT_FOUND');
          return {};
        },
      };
      await expect(waitForLoad(client, () => client.call('Page.navigate', { url: 'x' }))).rejects.toThrow('ERR_FILE_NOT_FOUND');
      expect(listeners.size).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.resolve();
      expect(unhandled).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off('unhandledRejection', unhandled);
      vi.useRealTimers();
    }
  });
});

describe('failures without an Error', () => {
  it('still says the backup is kept when a restore rejects with null', async () => {
    const page = fakePage();
    const error = await withAppStopped(page.client, page.evaluate, () => Promise.reject(null), {
      retry: 'npm run bench -- cleanup --tv',
      log: () => {},
    }).catch((caught: unknown) => caught);
    const lines: string[] = [];
    await automaticCleanup({
      fixtureStarted: true,
      backupExists: async () => true,
      cleanup: async () => { throw error; },
      retry: 'npm run bench -- cleanup --tv',
      log: line => lines.push(line),
      warn: line => lines.push(line),
    });
    expect(lines).toEqual([
      'Automatic cleanup failed: The restore failed (unknown error); the app stays stopped and the backup is kept. '
        + 'Run npm run bench -- cleanup --tv again to finish it.',
    ]);
  });

  it('reports a restore transaction that fails on a request with that request\'s error', async () => {
    const head = { key: FIXTURE.playlistKey, timestamp: 5, tag: 'dup', data: { chunkCount: 1, channelCount: 1 } };
    const chunk = { key: `${FIXTURE.playlistKey}#00000`, timestamp: 5, tag: 'dup', channels: [{ name: 'ch1' }] };
    const db = await openDb();
    await new Promise((resolve) => {
      const tx = db.transaction('playlist-cache', 'readwrite');
      tx.objectStore('playlist-cache').put(head);
      tx.objectStore('playlist-cache').put(chunk);
      tx.oncomplete = resolve;
    });
    db.close();
    await installBenchmarkFixture(FIXTURE);
    // A unique index makes the restore's second playlist write fail as a
    // request, after the transaction started, as a quota error would.
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('iptv', 2);
      request.onupgradeneeded = () => {
        request.transaction!.objectStore('playlist-cache').createIndex('byTag', 'tag', { unique: true });
      };
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error);
    });
    await expect(cleanupBenchmarkFixture(FIXTURE)).rejects.toMatchObject({ name: 'ConstraintError' });
  });
});

describe('commands the debugger never answers', () => {
  const teardownUrl = `${APP_URL}?${TEARDOWN_QUERY}`;
  const removed = (calls: Call[]) => calls.some(([method]) => method === 'Page.removeScriptToEvaluateOnNewDocument');

  it('fails the stop on a pending navigation, naming it and the stalled recovery', async () => {
    const page = fakePage({ hangs: method => method === 'Page.navigate' });
    const started = Date.now();
    await expect(stopAppPage(page.client, page.evaluate, { commandTimeoutMs: 50, log: () => {} })).rejects.toThrow(
      'CDP Page.navigate did not answer within 50 ms (recovering the app page also failed: '
        + 'CDP Page.navigate did not answer within 50 ms)',
    );
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('fails the stop when the page never answers whether it stopped', async () => {
    const page = fakePage({ evaluateHangs: source => source.indexOf('__benchmarkTeardown') !== -1 });
    await expect(stopAppPage(page.client, page.evaluate, { timeoutMs: 200, commandTimeoutMs: 50, log: () => {} }))
      .rejects.toThrow('The app page did not stop: unknown');
    expect(page.calls.filter(([method, params]) => method === 'Page.navigate' && params.url === teardownUrl)).toHaveLength(1);
  });

  it('reports a pending cache reset or Page.enable while loading the app again as a relaunch failure', async () => {
    for (const stalled of ['Network.setCacheDisabled', 'Page.enable']) {
      const page = fakePage({ hangs: (method, _params, calls) => method === stalled && removed(calls.slice(0, -1)) });
      await expect(withAppStopped(page.client, page.evaluate, async () => 'restored', {
        retry: 'npm run bench -- cleanup --tv',
        reload: url => navigateWithoutCache(page.client, url, { commandTimeoutMs: 50, timeoutMs: 200 }),
        log: () => {},
      })).rejects.toMatchObject({
        phase: 'relaunch', reason: `CDP ${stalled} did not answer within 50 ms`,
      });
    }
  });
});

describe('a restore that never answers', () => {
  it('calls the outcome unknown when the connection loses the answer', async () => {
    const page = fakePage();
    const error = await withAppStopped(page.client, page.evaluate, () => Promise.reject(new Error('CDP connection closed')), {
      retry: 'npm run bench -- cleanup --tv',
      log: () => {},
    }).catch((caught: Error) => caught);
    expect(error.message).toContain('its outcome is unknown');
    expect(error.message).not.toContain('the backup is kept');
  });

  it('leaves the app stopped and calls the outcome unknown', async () => {
    const page = fakePage();
    const reload = vi.fn(async () => {});
    const error = await withAppStopped(page.client, page.evaluate,
      () => bounded(new Promise<never>(() => {}), 50, 'Evaluating cleanupBenchmarkFixture'), {
        retry: 'npm run bench -- cleanup --tv',
        reload,
        log: () => {},
      }).catch((caught: Error) => caught);
    expect(error.message).toBe('The restore did not finish (Evaluating cleanupBenchmarkFixture did not answer within '
      + '50 ms); its outcome is unknown, as a write already in flight is not cancelled. The app stays stopped. Run '
      + 'npm run bench -- cleanup --tv again, which restores from the backup if it is still there.');
    expect(reload).not.toHaveBeenCalled();
    expect(page.calls.map(([method]) => method)).not.toContain('Page.removeScriptToEvaluateOnNewDocument');
  });
});
