// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';

const { state, playlistMock } = vi.hoisted(() => {
  const state = {
    channels: [] as Array<{ url: string; name: string }>,
    concealed: [] as Array<{ url: string; name: string }>,
    complete: true,
    failed: [] as string[],
  };
  return { state, playlistMock: {
    get channels() { return state.channels; },
    get complete() { return state.complete; },
    hasFailedSource: (ids: readonly string[]) => ids.some(id => state.failed.includes(id)),
    mayRecoverLiveKey: (key: string) => state.failed.some(id => key.startsWith('xc:' + id + ':')),
    getUnconcealedChannels: () => [...state.channels, ...state.concealed],
  } };
});
vi.mock('./playlist-service', () => ({ PlaylistService: playlistMock }));
vi.mock('../utils/channel', async importOriginal => {
  const actual = await importOriginal<typeof import('../utils/channel')>();
  return { ...actual, channelKey: vi.fn(actual.channelKey) };
});

import { ReminderService } from './reminder-service';
import { EpgService } from './epg-service';
import { StorageService } from './storage-service';
import { bindChannelKey, channelKey } from '../utils/channel';
import { CONFIG } from '../config';
import { setLocale } from '../i18n';
import { ParentalControlService } from './parental-control';

const chan = (url: string, name: string, playlistIds: string[] = []) => ({
  id: '', name, logo: '', group: '', url, extras: null,
  playlistIds, catchup: '', catchupSource: '', catchupDays: 0,
});

const keyA = channelKey(chan('http://host/a', 'A') as never);

beforeEach(() => {
  localStorage.clear();
  state.channels = [chan('http://host/a', 'A'), chan('http://host/b', 'B')] as never[];
  state.concealed = [];
  state.complete = true;
  state.failed = [];
});

const rem = (over = {}) => ({ channelKey: keyA, channelName: 'A', title: 'Alpha', startMs: 1000, stopMs: 2000, ...over });

describe('ReminderService store', () => {
  it('adds, detects, and removes a reminder idempotently', () => {
    expect(ReminderService.has(keyA, 1000)).toBe(false);
    ReminderService.add(rem());
    ReminderService.add(rem()); // duplicate ignored
    expect(ReminderService.list()).toHaveLength(1);
    expect(ReminderService.has(keyA, 1000)).toBe(true);
    ReminderService.remove(keyA, 1000);
    expect(ReminderService.has(keyA, 1000)).toBe(false);
  });

  it('announces every change to the stored reminders', () => {
    const listener = vi.fn();
    const unsubscribe = ReminderService.onChange(listener);
    const before = ReminderService.revision;
    ReminderService.add(rem());
    ReminderService.remove(keyA, 1000);
    ReminderService.add(rem());
    ReminderService.clearAll();
    unsubscribe();
    ReminderService.add(rem());

    expect(listener).toHaveBeenCalledTimes(4);
    expect(ReminderService.revision).toBe(before + 5);
  });

  it('resolves a channelKey to its playlist index (-1 if gone)', () => {
    expect(ReminderService.resolveChannelIndex(keyA)).toBe(0);
    expect(ReminderService.resolveChannelIndex('nope')).toBe(-1);
  });

  it('indexes a channel list once across lookups', () => {
    const many = Array.from({ length: 50 }, (_, i) => chan(`http://host/${String(i)}`, `C${String(i)}`));
    state.channels = many as never[];
    const target = channelKey(many[49] as never);
    vi.mocked(channelKey).mockClear();

    for (let i = 0; i < 20; i++) expect(ReminderService.resolveChannelIndex(target)).toBe(49);
    expect(vi.mocked(channelKey).mock.calls.length).toBeLessThanOrEqual(many.length);

    state.channels = many.slice(1) as never[];
    expect(ReminderService.resolveChannelIndex(target)).toBe(48);
  });

  it('removes a due reminder even when another source claims its alias', () => {
    const shared = chan('http://host/a?token=1', 'A', ['a', 'x']);
    bindChannelKey(shared, 'xc:x:101');
    state.channels = [shared, chan('http://host/a?token=2', 'B', ['b'])];
    StorageService.setReminders([rem({ playlistIds: ['b'] })]);
    const [due] = ReminderService.dueNow(1500);
    expect(due).toBeDefined();
    ReminderService.remove(due.channelKey, due.startMs);
    expect(ReminderService.list()).toEqual([]);
    expect(ReminderService.dueNow(1500)).toEqual([]);
  });

  it('waits for a unique guide match before prompting for a split stream', () => {
    const first = chan('http://host/a?token=1', 'A', ['a']);
    const second = chan('http://host/a?token=2', 'B', ['b']);
    state.channels = [first, second];
    StorageService.setReminders([rem({ playlistIds: ['a', 'b'], epgSourceUrl: 'http://guide/b' })]);
    const guide = vi.spyOn(EpgService, 'getSourceUrl').mockReturnValue(null);
    try {
      ReminderService.prune(1500);
      expect(ReminderService.dueNow(1500)).toEqual([]);
      expect(ReminderService.list()).toHaveLength(1);
      guide.mockImplementation(ch => 'http://guide/' + ch.playlistIds[0]);
      const [due] = ReminderService.dueNow(1500);
      expect(due).toBeDefined();
      expect(ReminderService.resolveReminder(due)).toBe(second);
      expect(ReminderService.resolveLaunchChannel({ reminderChannelKey: keyA })).toBe(1);
      guide.mockReturnValue('http://guide/b');
      expect(ReminderService.resolveReminder(due)).toBeNull();
      expect(ReminderService.dueNow(1500)).toEqual([]);
      expect(ReminderService.resolveLaunchChannel({ reminderChannelKey: keyA })).toBe(-1);
    } finally {
      guide.mockRestore();
    }
  });

  it('dismisses only the displayed reminder when a shared alias also has an alarm', () => {
    const shared = chan('http://host/a?token=1', 'A', ['a', 'x']);
    bindChannelKey(shared, 'xc:x:101');
    state.channels = [shared, chan('http://host/a?token=2', 'B', ['b'])];
    const other = rem({ channelKey: 'xc:x:101', playlistIds: ['x'] });
    StorageService.setReminders([other, rem({ playlistIds: ['b'] })]);
    const due = ReminderService.dueNow(1500)[1];
    ReminderService.remove(due.channelKey, due.startMs);
    expect(ReminderService.list()).toEqual([other]);
  });

  it('returns a reminder only while its program is on air', () => {
    ReminderService.add(rem({ startMs: 1000, stopMs: 3000 }));
    expect(ReminderService.dueNow(500)).toHaveLength(0);   // before start
    expect(ReminderService.dueNow(4000)).toHaveLength(0);  // after stop
    expect(ReminderService.dueNow(2000)).toHaveLength(1);  // on air
  });

  it('skips on-air reminders marked answered by older versions', () => {
    StorageService.setReminders([rem({ answered: true })]);
    expect(ReminderService.list()).toHaveLength(1);
    expect(ReminderService.dueNow(1500)).toEqual([]);
  });

  it('prune drops ended reminders and vanished channels', () => {
    ReminderService.add(rem({ startMs: 1000, stopMs: 2000 }));
    ReminderService.add({ channelKey: 'gone', channelName: 'X', title: 'T', startMs: 1000, stopMs: 9000 });
    ReminderService.prune(5000); // first ended, second channel gone
    expect(ReminderService.list()).toHaveLength(0);
  });

  it('keeps a reminder whose channel has not loaded yet', () => {
    ReminderService.add(rem({ startMs: 6000, stopMs: 9000 }));
    state.channels = [];
    state.complete = false;

    ReminderService.prune(5000);

    expect(ReminderService.list()).toHaveLength(1);
  });

  it('keeps reminders for channels concealed by parental controls', () => {
    ReminderService.add(rem({ startMs: 6000, stopMs: 9000 }));
    state.concealed = state.channels.filter(ch => ch.name === 'A');
    state.channels = state.channels.filter(ch => ch.name !== 'A');

    ReminderService.prune(5000);

    expect(ReminderService.list()).toHaveLength(1);
    expect(ReminderService.listManageable(5000)).toHaveLength(0);
  });

  it('still prompts for an on-air reminder whose channel is concealed', () => {
    ReminderService.add(rem({ startMs: 1000, stopMs: 3000 }));
    state.concealed = state.channels.filter(ch => ch.name === 'A');
    state.channels = state.channels.filter(ch => ch.name !== 'A');

    const due = ReminderService.dueNow(2000);
    expect(due.map(r => r.channelKey)).toEqual([keyA]);
    const target = ReminderService.resolveReminder(due[0]);
    expect(target).toBe(state.concealed[0]);
    expect(state.channels).not.toContain(target);
  });

  it('lists manageable reminders in start order and excludes dormant ones', () => {
    StorageService.setPlaylists([
      { id: 'p1', name: 'P1', url: 'http://host/p1', enabled: false },
    ]);
    ReminderService.add(rem({ title: 'Bravo', startMs: 6000, stopMs: 9000 }));
    ReminderService.add(rem({ title: 'Alpha', startMs: 5000, stopMs: 8000 }));
    ReminderService.add(rem({
      channelKey: 'gone',
      playlistIds: ['p1'],
      startMs: 4000,
      stopMs: 7000,
    }));

    expect(ReminderService.listManageable(4500).map(r => r.title))
      .toEqual(['Alpha', 'Bravo']);
    expect(ReminderService.list()).toHaveLength(3);
  });

  it('keeps a reminder dormant while all of its sources are disabled', () => {
    StorageService.setPlaylists([
      { id: 'p1', name: 'P1', url: 'http://host/p1', enabled: false },
    ]);
    ReminderService.add(rem({
      channelKey: 'gone',
      playlistIds: ['p1'],
      startMs: 6000,
      stopMs: 9000,
    }));
    state.channels = [];

    ReminderService.prune(5000);
    expect(ReminderService.list()).toHaveLength(1);

    StorageService.setPlaylists([{ id: 'p1', name: 'P1', url: 'http://host/p1' }]);
    ReminderService.prune(5000);
    expect(ReminderService.list()).toHaveLength(0);
  });

  it('keeps a reminder dormant while its Xtream account is not selected', () => {
    const account = (id: string) => ({
      id, name: id, url: `http://host/${id}`, source: 'xtream' as const,
      xtream: { username: 'u', password: 'p' },
    });
    StorageService.setPlaylists([account('a1'), account('a2')]);
    StorageService.setSelectedXtreamAccountId('a1');
    ReminderService.add(rem({
      channelKey: 'gone',
      playlistIds: ['a2'],
      startMs: 6000,
      stopMs: 9000,
    }));
    state.channels = [];
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});

    ReminderService.prune(5000);
    expect(ReminderService.list()).toHaveLength(1);
    expect(info.mock.calls.map(args => args.join(' ')))
      .toContainEqual(expect.stringContaining('event=reminder.dormant count=1'));
    info.mockRestore();

    StorageService.setSelectedXtreamAccountId('a2');
    ReminderService.prune(5000);
    expect(ReminderService.list()).toHaveLength(0);
  });

  it('keeps an old reminder dormant on another account sharing the same URL', () => {
    StorageService.setPlaylists(['a', 'b'].map(id => ({ id, name: id, source: 'xtream' as const,
      url: 'http://host/' + id, xtream: { username: 'u', password: 'p' } })));
    StorageService.setSelectedXtreamAccountId('a');
    state.channels = [chan('http://host/a', 'A', ['a'])];
    StorageService.setReminders([{ ...rem(), playlistIds: ['b'] }]);
    const params = { reminderChannelKey: keyA };
    expect(ReminderService.dueNow(1500)).toEqual([]);
    expect(ReminderService.resolveLaunchChannel(params)).toBe(-1);
    expect(ReminderService.listManageable(500)).toEqual([]);
    expect(ReminderService.has(keyA, 1000)).toBe(false);
    ReminderService.remove(keyA, 1000);
    expect(ReminderService.list()).toHaveLength(1);
    state.concealed = state.channels;
    state.channels = [];
    expect(ReminderService.resolveConcealedLaunchChannel(params)).toBeNull();
    StorageService.setSelectedXtreamAccountId('b');
    state.concealed = [];
    state.channels = [chan('http://host/a', 'B', ['b'])];
    expect(ReminderService.dueNow(1500)).toHaveLength(1);
    expect(ReminderService.resolveLaunchChannel(params)).toBe(0);
  });

  it('keeps a migrated shared reminder while another account is selected', () => {
    const key = 'xc:x:101';
    const account = (id: string) => ({ id, name: id, source: 'xtream' as const, url: 'http://host/' + id,
      xtream: { username: 'u', password: 'p' } });
    StorageService.setPlaylists([{ id: 'm', name: 'Manual', url: 'http://host/list' }, account('x'), account('y')]);
    StorageService.setSelectedXtreamAccountId('y');
    ReminderService.add(rem({ channelKey: key, playlistIds: ['m', 'x'] }));
    ReminderService.prune(500);
    expect(ReminderService.list()).toHaveLength(1);
    StorageService.setSelectedXtreamAccountId('x');
    const shared = chan('http://host/a', 'A', ['m', 'x']);
    bindChannelKey(shared, key);
    state.channels = [shared];
    expect(ReminderService.dueNow(1500)).toHaveLength(1);
    state.channels = [];
    ReminderService.prune(1500);
    expect(ReminderService.list()).toHaveLength(0);
  });

  it('resolves a manual reminder on a shared channel even when concealed', () => {
    const shared = chan('http://host/a', 'A', ['m', 'x']);
    bindChannelKey(shared, 'xc:x:101');
    state.channels = [shared];
    ReminderService.add(rem());
    expect(ReminderService.resolveChannelIndex(keyA)).toBe(0);
    state.channels = [];
    state.concealed = [shared];
    ReminderService.prune(500);
    expect(ReminderService.has(keyA, 1000)).toBe(true);
    const [due] = ReminderService.dueNow(1500);
    expect(ReminderService.resolveReminder(due)).toBe(shared);
  });

  it('keeps a legacy reminder while its account can recover the stream', () => {
    state.channels = [];
    const recover = vi.spyOn(playlistMock, 'mayRecoverLiveKey').mockImplementation(key => key === keyA);
    try {
      ReminderService.add(rem());
      ReminderService.prune(500);
      expect(ReminderService.has(keyA, 1000)).toBe(true);
    } finally {
      recover.mockRestore();
    }
  });

  it('keeps a missing live reminder only while its catalog is unavailable', () => {
    state.failed = ['x1'];
    ReminderService.add(rem({ channelKey: 'xc:x1:101' }));
    ReminderService.prune(500);
    expect(ReminderService.list()).toHaveLength(1);
    state.failed = [];
    ReminderService.prune(500);
    expect(ReminderService.list()).toHaveLength(0);
  });

  it('keeps a reminder naming no source dormant while an account is not selected', () => {
    const account = (id: string) => ({
      id, name: id, url: `http://host/${id}`, source: 'xtream' as const,
      xtream: { username: 'u', password: 'p' },
    });
    StorageService.setPlaylists([account('a1'), account('a2')]);
    StorageService.setSelectedXtreamAccountId('a1');
    ReminderService.add(rem({ channelKey: 'gone', startMs: 6000, stopMs: 9000 }));
    state.channels = [];

    ReminderService.prune(5000);
    expect(ReminderService.list()).toHaveLength(1);

    StorageService.setPlaylists([account('a1')]);
    ReminderService.prune(5000);
    expect(ReminderService.list()).toHaveLength(0);
  });

  it('keeps a reminder while all of its sources failed to load', () => {
    StorageService.setPlaylists([{ id: 'p1', name: 'P1', url: 'http://host/p1' }]);
    ReminderService.add(rem({
      channelKey: 'gone',
      playlistIds: ['p1'],
      startMs: 6000,
      stopMs: 9000,
    }));
    state.channels = [];
    state.failed = ['p1'];

    ReminderService.prune(5000);
    expect(ReminderService.list()).toHaveLength(1);

    state.failed = [];
    ReminderService.prune(5000);
    expect(ReminderService.list()).toHaveLength(0);
  });

  it('migrates reminder times when an EPG offset changes', () => {
    ReminderService.add(rem({
      startMs: 5_000_000,
      stopMs: 6_000_000,
      epgSourceUrl: 'http://host/epg.xml',
    }));

    ReminderService.migrateEpgOffsets(
      {},
      { 'http://host/epg.xml': 30 },
      {},
      1000,
    );

    expect(ReminderService.list()[0]).toMatchObject({
      startMs: 6_800_000,
      stopMs: 7_800_000,
      epgSourceUrl: 'http://host/epg.xml',
    });
  });

  it('migrates legacy reminders using their channel source', () => {
    ReminderService.add(rem({ startMs: 5_000_000, stopMs: 6_000_000 }));

    ReminderService.migrateEpgOffsets(
      { 'http://host/epg.xml': 15 },
      {},
      { [keyA]: 'http://host/epg.xml' },
      1000,
    );

    expect(ReminderService.list()[0].startMs).toBe(4_100_000);
  });

  it('deduplicates reminders that migrate to the same timestamp', () => {
    ReminderService.add(rem({
      title: 'Alpha',
      startMs: 1_000,
      stopMs: 2_000,
      answered: true,
      epgSourceUrl: 'http://host/a.xml',
    }));
    ReminderService.add(rem({
      title: 'Bravo',
      startMs: 3_601_000,
      stopMs: 3_602_000,
      epgSourceUrl: 'http://host/b.xml',
    }));

    ReminderService.migrateEpgOffsets(
      {},
      { 'http://host/a.xml': 60 },
      {},
      0,
    );

    expect(ReminderService.list()).toEqual([
      expect.objectContaining({
        title: 'Bravo',
        startMs: 3_601_000,
      }),
    ]);
    expect(ReminderService.list()[0].answered).toBeUndefined();
  });
});

describe('ReminderService scheduling', () => {
  type LunaCall = (uri: string, options: { method: string; parameters: unknown }) => void;
  function mockLuna(): Mock<LunaCall> & { failLast(): void } {
    const bridges: Array<{
      onservicecallback: ((message: string) => void) | null;
    }> = [];
    const request = Object.assign(vi.fn<LunaCall>(), { failLast: () => {} });
    class FakePalmServiceBridge {
      onservicecallback: ((message: string) => void) | null = null;

      constructor() {
        bridges.push(this);
      }

      call(uri: string, payload: string): void {
        const slash = uri.lastIndexOf('/');
        request(uri.slice(0, slash), {
          method: uri.slice(slash + 1),
          parameters: JSON.parse(payload),
        });
      }

      cancel(): void {
        this.onservicecallback = null;
      }
    }
    request.failLast = () => {
      bridges[bridges.length - 1].onservicecallback?.(JSON.stringify({
        returnValue: false,
        errorCode: -1,
        errorText: 'request failed',
      }));
    };
    Object.defineProperty(window, 'PalmServiceBridge', {
      configurable: true,
      value: FakePalmServiceBridge,
    });
    return request;
  }
  beforeEach(() => {
    Reflect.deleteProperty(window, 'PalmServiceBridge');
    ReminderService.setDevMode(false);
  });

  it('matches both keys of a merged reminder but cancels the original activity', () => {
    const request = mockLuna();
    ReminderService.add(rem());
    const shared = chan('http://host/a', 'A', ['m', 'x']);
    bindChannelKey(shared, 'xc:x:101');
    const variant = { ...chan('http://host/a', 'A', ['x']), httpHeaders: { 'User-Agent': 'Agent' } };
    bindChannelKey(variant, 'xc:x:101');
    state.channels = [variant];
    expect(ReminderService.resolveChannelIndex(keyA)).toBe(-1);
    state.channels.push(shared);
    expect(ReminderService.resolveChannelIndex(keyA)).toBe(1);
    expect(ReminderService.has('xc:x:101', 1000)).toBe(true);
    ReminderService.add(rem({ channelKey: 'xc:x:101' }));
    expect(ReminderService.list()).toHaveLength(1);
    ReminderService.remove('xc:x:101', 1000);
    expect(ReminderService.list()).toHaveLength(0);
    expect(request.mock.calls.map(call => call[1])).toMatchObject([
      { method: 'create' }, { method: 'cancel', parameters: { activityName: `iptvReminder-${keyA}-1000` } },
    ]);
  });

  it('schedules an activity with a createToast callback on add', () => {
    const request = mockLuna();
    const startMs = new Date(2030, 0, 2, 15, 4, 5).getTime();
    ReminderService.add(rem({ startMs, title: 'Alpha' }));
    expect(request).toHaveBeenCalledTimes(1);
    const [uri, opts] = request.mock.calls[0];
    expect(uri).toBe('luna://com.webos.service.activitymanager');
    const a = (opts as { parameters: { activity: Record<string, unknown> } }).parameters.activity;
    expect(a.name).toBe(`iptvReminder-${keyA}-${startMs}`);
    expect(a.schedule as { start: string; local: boolean }).toEqual({ start: '2030-01-02 15:04:05', local: true });
    expect((a.callback as { method: string }).method).toBe('luna://com.webos.notification/createToast');
    expect((a.callback as { params: { message: string } }).params.message)
      .toBe('A - Alpha is now live — open the app to watch');
  });

  it('names no channel or program in notifications that hide mode conceals', () => {
    const request = mockLuna();
    const concealed = vi.spyOn(ParentalControlService, 'concealedWhenLocked').mockReturnValue(true);
    try {
      const startMs = new Date(2030, 0, 2, 15, 4, 5).getTime();
      ReminderService.add(rem({ startMs, stopMs: startMs + 60_000, title: 'Alpha' }));
      const params = () => {
        const [, opts] = request.mock.calls[request.mock.calls.length - 1];
        const activity = (opts as { parameters: { activity: Record<string, unknown> } })
          .parameters.activity;
        return (activity.callback as { params: Record<string, unknown> }).params;
      };
      expect(params().message).toBe('A locked program is now live — open the app to watch');

      ReminderService.setDevMode(true);
      ReminderService.reschedulePending(startMs - 1000);
      expect(params()).toMatchObject({
        title: '',
        channelName: '',
        alertMessage: 'A locked program is now live. Watch now?',
      });

      // Only a change in concealment reschedules, restoring the real names.
      const calls = request.mock.calls.length;
      ReminderService.refreshParentalCopy(startMs - 1000);
      expect(request.mock.calls.length).toBe(calls);
      concealed.mockReturnValue(false);
      ReminderService.refreshParentalCopy(startMs - 1000);
      expect(params().alertMessage).toBe('A — Alpha is now live. Watch now?');
    } finally {
      concealed.mockRestore();
    }
  });

  it('schedules translated retail copy in the active locale', () => {
    setLocale('zh-CN');
    const request = mockLuna();
    const startMs = new Date(2030, 0, 2, 15, 4, 5).getTime();
    ReminderService.add(rem({ startMs, title: 'Alpha' }));
    const [, opts] = request.mock.calls[0];
    const activity = (opts as { parameters: { activity: Record<string, unknown> } }).parameters.activity;
    expect((activity.callback as { params: { message: string } }).params.message)
      .toBe('A - Alpha 已开始播出，打开应用即可观看');
  });

  it('cancels the activity by name on remove', () => {
    const request = mockLuna();
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    ReminderService.add(rem({ startMs: 5000 }));
    request.mockClear();
    ReminderService.remove(keyA, 5000);
    expect(request).toHaveBeenCalledWith('luna://com.webos.service.activitymanager',
      expect.objectContaining({ method: 'cancel', parameters: { activityName: `iptvReminder-${keyA}-5000` } }));
    expect(info).toHaveBeenCalledWith(
      '[Reminder]',
      'Reminder removed',
      'event=reminder.removed',
      'count=1',
    );
  });

  it('reports Activity Manager cancellation failures for diagnostics', () => {
    const request = mockLuna();
    const info = vi.spyOn(console, 'log').mockImplementation(() => {});
    ReminderService.add(rem({ startMs: 5000 }));
    request.mockClear();

    ReminderService.remove(keyA, 5000);
    request.failLast();

    expect(info).toHaveBeenCalledWith(
      '[Reminder]',
      'Reminder activity cancel failed',
      'event=reminder.cancel.failed',
      'reason=request_failed',
    );
  });

  it('updates the schedule even when a change listener throws', () => {
    const request = mockLuna();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const later = vi.fn();
    const unsubscribe = ReminderService.onChange(() => { throw new Error('boom'); });
    const unsubscribeLater = ReminderService.onChange(later);
    try {
      ReminderService.add(rem({ startMs: 5000 }));
      expect(request).toHaveBeenCalledTimes(1);
      ReminderService.remove(keyA, 5000);
      expect(request).toHaveBeenCalledWith('luna://com.webos.service.activitymanager',
        expect.objectContaining({ method: 'cancel', parameters: { activityName: `iptvReminder-${keyA}-5000` } }));
      expect(later).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledWith(
        '[Reminder]',
        'Reminder listener failed',
        'event=reminder.listener.failed',
      );
    } finally {
      unsubscribe();
      unsubscribeLater();
    }
  });

  it('clears all reminders and cancels every activity', () => {
    const request = mockLuna();
    ReminderService.add(rem({ startMs: 5000 }));
    ReminderService.add(rem({ startMs: 6000 }));
    request.mockClear();

    ReminderService.clearAll();

    expect(ReminderService.list()).toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith('luna://com.webos.service.activitymanager',
      expect.objectContaining({ method: 'cancel', parameters: { activityName: `iptvReminder-${keyA}-5000` } }));
    expect(request).toHaveBeenCalledWith('luna://com.webos.service.activitymanager',
      expect.objectContaining({ method: 'cancel', parameters: { activityName: `iptvReminder-${keyA}-6000` } }));
  });

  it('replaces the scheduled activity after an EPG offset change', () => {
    const request = mockLuna();
    const startMs = new Date(2030, 0, 2, 15, 0, 0).getTime();
    ReminderService.add(rem({
      startMs,
      stopMs: startMs + 3_600_000,
      epgSourceUrl: 'http://host/epg.xml',
    }));
    request.mockClear();

    ReminderService.migrateEpgOffsets(
      {},
      { 'http://host/epg.xml': 30 },
      {},
      startMs - 3_600_000,
    );

    expect(request).toHaveBeenNthCalledWith(1,
      'luna://com.webos.service.activitymanager',
      expect.objectContaining({
        method: 'cancel',
        parameters: { activityName: `iptvReminder-${keyA}-${startMs}` },
      }));
    const create = request.mock.calls[1][1] as {
      parameters: { activity: { name: string; schedule: { start: string } } };
    };
    expect(create.parameters.activity.name)
      .toBe(`iptvReminder-${keyA}-${startMs + 30 * 60_000}`);
    expect(create.parameters.activity.schedule.start).toBe('2030-01-02 15:30:00');
  });

  it('does not reschedule an answered reminder after an offset change', () => {
    const request = mockLuna();
    const startMs = new Date(2030, 0, 2, 15, 0, 0).getTime();
    ReminderService.add(rem({
      startMs,
      stopMs: startMs + 3_600_000,
      answered: true,
      epgSourceUrl: 'http://host/epg.xml',
    }));
    request.mockClear();

    ReminderService.migrateEpgOffsets(
      {},
      { 'http://host/epg.xml': 30 },
      {},
      startMs - 3_600_000,
    );

    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([, options]) =>
      (options as { method: string }).method === 'cancel')).toBe(true);
  });

  it('no-ops scheduling when Luna is unavailable', () => {
    ReminderService.add(rem({ startMs: 5000 }));
    expect(ReminderService.has(keyA, 5000)).toBe(true); // still stored
  });

  it('schedules a fireReminderAlert callback in dev mode', () => {
    const request = mockLuna();
    ReminderService.setDevMode(true);
    const startMs = new Date(2030, 0, 2, 15, 4, 5).getTime();
    ReminderService.add(rem({ startMs, title: 'Alpha' }));

    const [, opts] = request.mock.calls[0];
    const a = (opts as { parameters: { activity: Record<string, unknown> } }).parameters.activity;
    expect((a.callback as { method: string }).method)
      .toBe(`luna://${CONFIG.SERVICE_ID}/fireReminderAlert`);
    expect((a.callback as { params: Record<string, unknown> }).params).toEqual({
      copyVersion: 1,
      title: 'Alpha',
      channelName: 'A',
      channelKey: keyA,
      appId: CONFIG.APP_ID,
      alertTitle: 'Program reminder',
      alertMessage: 'A — Alpha is now live. Watch now?',
      watchLabel: 'Watch now',
      cancelLabel: 'Cancel',
    });
    ReminderService.setDevMode(false);
  });

  it('keeps the alarm and tunes its own source when another token appears first', () => {
    const request = mockLuna();
    const target = chan('http://host/a?token=2', 'B', ['b']);
    state.channels = [chan('http://host/a?token=1', 'A', ['a']), target];
    state.failed = ['b'];
    StorageService.setPlaylists(['a', 'b'].map(id => ({ id, name: id, url: 'http://host/' + id })));
    StorageService.setReminders([rem({ playlistIds: ['b'] })]);
    ReminderService.prune(500);
    expect(request).not.toHaveBeenCalled();
    ReminderService.reschedulePending(500);
    expect(request).toHaveBeenCalledOnce();
    const due = ReminderService.dueNow(1500);
    expect(due).toHaveLength(1);
    expect(ReminderService.resolveReminder(due[0])).toBe(target);
    const params = { reminderChannelKey: keyA };
    expect(ReminderService.resolveLaunchChannel(params)).toBe(1);
    expect(ReminderService.resolveChannelIndex(keyA, ['b'])).toBe(1);
    state.channels = state.channels.slice(0, 1);
    state.concealed = [target];
    expect(ReminderService.resolveLaunchChannel(params)).toBe(-1);
    expect(ReminderService.resolveConcealedLaunchChannel(params)?.channel).toBe(target);
    expect(ReminderService.resolveReminder(due[0])).toBe(target);
  });

  it('reschedules only future unanswered reminders', () => {
    const future = rem({ startMs: 5000, stopMs: 6000 });
    ReminderService.add(future);
    ReminderService.add(rem({ startMs: 7000, stopMs: 8000, answered: true }));
    ReminderService.add(rem({ startMs: 1000, stopMs: 2000 }));
    const request = mockLuna();

    ReminderService.reschedulePending(3000);

    expect(request).toHaveBeenCalledTimes(1);
    const [, opts] = request.mock.calls[0];
    expect((opts as { parameters: { activity: { name: string } } }).parameters.activity.name)
      .toBe(`iptvReminder-${keyA}-5000`);
  });

  it('replaces a retail fallback with a dev-mode alert', () => {
    const request = mockLuna();
    const future = rem({ startMs: 5000, stopMs: 6000 });
    ReminderService.add(future);
    request.mockClear();

    ReminderService.reschedulePending(3000);
    ReminderService.setDevMode(true);
    ReminderService.reschedulePending(3000);

    expect(request).toHaveBeenCalledTimes(2);
    const first = request.mock.calls[0][1] as {
      parameters: { activity: { name: string; callback: { method: string } }; replace: boolean };
    };
    const second = request.mock.calls[1][1] as typeof first;
    expect(first.parameters.activity.name).toBe(second.parameters.activity.name);
    expect(first.parameters.replace).toBe(true);
    expect(second.parameters.replace).toBe(true);
    expect(first.parameters.activity.callback.method)
      .toBe('luna://com.webos.notification/createToast');
    expect(second.parameters.activity.callback.method)
      .toBe(`luna://${CONFIG.SERVICE_ID}/fireReminderAlert`);
    ReminderService.setDevMode(false);
  });
});

describe('ReminderService launch params', () => {
  it('does not tune a legacy alarm shared by different token variants', () => {
    const first = chan('http://host/a?token=1', 'A', ['x']);
    const second = chan('http://host/a?token=2', 'B', ['x']);
    state.channels = [first, second];
    expect(ReminderService.resolveLaunchChannel({ reminderChannelKey: keyA })).toBe(-1);
    expect(ReminderService.resolveChannelIndex(keyA, ['x'])).toBe(-1);
  });

  it('resolves reminderChannelKey from a JSON string (cold launch)', () => {
    expect(ReminderService.resolveLaunchChannel(JSON.stringify({ reminderChannelKey: keyA }))).toBe(0);
  });

  it('resolves reminderChannelKey from an object (relaunch detail)', () => {
    expect(ReminderService.resolveLaunchChannel({ reminderChannelKey: keyA })).toBe(0);
  });

  it('returns -1 for missing, unresolvable, or malformed params', () => {
    expect(ReminderService.resolveLaunchChannel(undefined)).toBe(-1);
    expect(ReminderService.resolveLaunchChannel('not json')).toBe(-1);
    expect(ReminderService.resolveLaunchChannel({})).toBe(-1);
    expect(ReminderService.resolveLaunchChannel({ reminderChannelKey: 'gone' })).toBe(-1);
    expect(ReminderService.resolveLaunchChannel({ reminderChannelKey: 42 })).toBe(-1);
  });
});
