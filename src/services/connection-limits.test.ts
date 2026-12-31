import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlaylistEntry } from '../types';

const xtream = vi.hoisted(() => ({
  getAccountInfo: vi.fn<() => Promise<{ maxConnections: number } | null>>(),
}));

vi.mock('./xtream-client', () => ({
  createXtreamClient: () => ({ getAccountInfo: xtream.getAccountInfo }),
}));

import {
  autoAccountInfo,
  connectionLimit,
  noteConnectionLimit,
  requestXtreamConnectionLimits,
  resetConnectionLimits,
} from './connection-limits';

const ACCOUNT: PlaylistEntry = {
  id: 'x1', name: 'Alpha', url: 'http://host', source: 'xtream',
  xtream: { username: 'u1', password: 'p1' },
};

describe('connection limits', () => {
  beforeEach(() => {
    resetConnectionLimits();
    xtream.getAccountInfo.mockReset();
  });

  it('reports the tightest declared limit of a channel\'s playlists', () => {
    noteConnectionLimit('a', 3);
    noteConnectionLimit('b', 1);
    noteConnectionLimit('c', 0);
    expect(connectionLimit(['a', 'b', 'c'])).toBe(1);
    expect(connectionLimit(['a', 'c'])).toBe(3);
    expect(connectionLimit(['c', 'd'])).toBe(0);
  });

  it('reads each Xtream account\'s limit once per session', async () => {
    xtream.getAccountInfo.mockResolvedValue({ maxConnections: 1 });
    const m3u: PlaylistEntry = { id: 'm1', name: 'Bravo', url: 'http://host/a.m3u' };

    requestXtreamConnectionLimits([ACCOUNT, m3u]);
    requestXtreamConnectionLimits([ACCOUNT]);

    await vi.waitFor(() => expect(connectionLimit(['x1'])).toBe(1));
    expect(xtream.getAccountInfo).toHaveBeenCalledOnce();
  });

  it('only reports changed lookup outcomes, never the account identity', async () => {
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const answer of [null, null, { maxConnections: 0 }, { maxConnections: 1 }]) {
        xtream.getAccountInfo.mockResolvedValueOnce(answer);
        await requestXtreamConnectionLimits([ACCOUNT]).get(ACCOUNT.id);
      }
      const events = info.mock.calls.map(args => args.join(' ')).filter(s => s.includes('event=xtream.connection.limit'));
      expect(events).toEqual(['unavailable', 'undeclared', 'single'].map(outcome =>
        expect.stringContaining(`event=xtream.connection.limit outcome=${outcome} header=0`)));
      expect(events.join(' ')).not.toMatch(/http:|Alpha|x1|u1|p1/);
    } finally {
      info.mockRestore();
    }
  });

  it('reads an account the panel did not answer for again on the next request', async () => {
    xtream.getAccountInfo.mockResolvedValueOnce(null).mockResolvedValueOnce({ maxConnections: 1 });
    requestXtreamConnectionLimits([ACCOUNT]);
    await vi.waitFor(() => expect(xtream.getAccountInfo).toHaveBeenCalledOnce());
    await Promise.resolve();
    expect(connectionLimit(['x1'])).toBe(0);

    requestXtreamConnectionLimits([ACCOUNT]);
    await vi.waitFor(() => expect(connectionLimit(['x1'])).toBe(1));
  });

  it('keeps the header on retry but drops it on an edit even after a failed lookup', async () => {
    xtream.getAccountInfo.mockResolvedValue(null);
    requestXtreamConnectionLimits([ACCOUNT]);
    noteConnectionLimit('x1', 2);
    await Promise.resolve();
    requestXtreamConnectionLimits([ACCOUNT]);
    expect(connectionLimit(['x1'])).toBe(2);
    await Promise.resolve();

    const edited = { ...ACCOUNT, xtream: { username: 'u2', password: 'p1' } };
    requestXtreamConnectionLimits([edited]);
    expect(connectionLimit(['x1'])).toBe(0);
    await Promise.resolve();
    noteConnectionLimit('x1', 2, ACCOUNT);
    expect(connectionLimit(['x1'])).toBe(0);
    noteConnectionLimit('x1', 1, edited);
    expect(connectionLimit(['x1'])).toBe(1);
  });

  it('does not reuse an aborted Auto refresh or apply its late answer', async () => {
    let finish!: (value: { maxConnections: number }) => void;
    xtream.getAccountInfo.mockResolvedValueOnce({ maxConnections: 2 })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ maxConnections: 1 });
    requestXtreamConnectionLimits([ACCOUNT]);
    await Promise.resolve();
    const abort = new AbortController();
    const old = autoAccountInfo(ACCOUNT, requestXtreamConnectionLimits([ACCOUNT]), abort.signal);
    abort.abort();
    const current = autoAccountInfo(ACCOUNT, requestXtreamConnectionLimits([ACCOUNT]));
    finish({ maxConnections: 3 });
    await Promise.all([old, current]);
    expect(connectionLimit(['x1'])).toBe(1);
  });

  it('reads an edited account again', async () => {
    xtream.getAccountInfo.mockResolvedValueOnce({ maxConnections: 1 }).mockResolvedValueOnce({ maxConnections: 2 });
    requestXtreamConnectionLimits([ACCOUNT]);
    await vi.waitFor(() => expect(connectionLimit(['x1'])).toBe(1));

    requestXtreamConnectionLimits([{ ...ACCOUNT, xtream: { username: 'u2', password: 'p1' } }]);
    expect(connectionLimit(['x1'])).toBe(0);
    await vi.waitFor(() => expect(connectionLimit(['x1'])).toBe(2));
  });

  it('retries an unknown limit on the next load, not after a positive answer', async () => {
    xtream.getAccountInfo.mockResolvedValueOnce({ maxConnections: 0 }).mockResolvedValue({ maxConnections: 2 });
    requestXtreamConnectionLimits([ACCOUNT]);
    await Promise.resolve();
    requestXtreamConnectionLimits([ACCOUNT]);
    await Promise.resolve();
    expect(connectionLimit(['x1'])).toBe(2);
    requestXtreamConnectionLimits([ACCOUNT]);
    expect(xtream.getAccountInfo).toHaveBeenCalledTimes(2);
  });

  it('keeps an account\'s limit when its playlist declares none', async () => {
    xtream.getAccountInfo.mockResolvedValue({ maxConnections: 1 });
    requestXtreamConnectionLimits([ACCOUNT]);
    await vi.waitFor(() => expect(connectionLimit(['x1'])).toBe(1));
    noteConnectionLimit('x1', undefined);
    expect(connectionLimit(['x1'])).toBe(1);
  });

  it('ignores an edited account\'s older answer', async () => {
    let answerOld: (info: { maxConnections: number }) => void = () => {};
    xtream.getAccountInfo
      .mockReturnValueOnce(new Promise(resolve => { answerOld = resolve; }))
      .mockResolvedValueOnce({ maxConnections: 2 });
    requestXtreamConnectionLimits([ACCOUNT]);
    requestXtreamConnectionLimits([{ ...ACCOUNT, xtream: { username: 'u2', password: 'p1' } }]);
    await vi.waitFor(() => expect(connectionLimit(['x1'])).toBe(2));
    answerOld({ maxConnections: 1 });
    await Promise.resolve();
    expect(connectionLimit(['x1'])).toBe(2);
  });

  it('drops a limit the playlist no longer declares', () => {
    noteConnectionLimit('a', 1);
    noteConnectionLimit('a', undefined);
    expect(connectionLimit(['a'])).toBe(0);
  });
});
