import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PlaylistEntry } from '../types';

const { storageMock, fetchWithTimeoutMock } = vi.hoisted(() => ({
  storageMock: {
    playlists: [] as Array<Omit<PlaylistEntry, 'id'> & { id?: string }>,
    manualEpgSources: [] as Array<{ url: string; playlistIds: string[] }>,
    onlineSubtitles: {
      preferredLanguage: '',
      subdl: { apiKey: '' },
      assrt: { apiKey: '' },
      opensubtitles: {
        apiKey: '',
        username: '',
        password: '',
        token: '',
        tokenTs: 0,
      },
    },
    getPlaylists: vi.fn(),
    setPlaylists: vi.fn(),
    getManualEpgSources: vi.fn(),
    setManualEpgSources: vi.fn(),
    getOnlineSubtitleConfig: vi.fn(),
    setOnlineSubtitleConfig: vi.fn(),
    getTrackLanguageConfig: vi.fn(() => ({ audioLanguage: '', hideSameLanguageSubtitles: true, tmdbApiKey: '' })),
    setTrackLanguageConfig: vi.fn(() => true),
    llm: null as unknown,
    getLlmConfig: vi.fn(),
    setLlmConfig: vi.fn(),
    remove: vi.fn(),
  },
  fetchWithTimeoutMock: vi.fn(),
}));
storageMock.getPlaylists.mockImplementation(() => storageMock.playlists);
storageMock.setPlaylists.mockImplementation((next: typeof storageMock.playlists) => {
  storageMock.playlists = next;
  return true;
});
storageMock.getManualEpgSources.mockImplementation(() => storageMock.manualEpgSources);
storageMock.setManualEpgSources.mockImplementation(
  (sources: typeof storageMock.manualEpgSources) => {
    storageMock.manualEpgSources = sources;
  return true;
  },
);
storageMock.getOnlineSubtitleConfig.mockImplementation(() => storageMock.onlineSubtitles);
storageMock.setOnlineSubtitleConfig.mockImplementation(
  (config: typeof storageMock.onlineSubtitles) => {
    storageMock.onlineSubtitles = config;
    return true;
  },
);

storageMock.getLlmConfig.mockImplementation(() => storageMock.llm);
storageMock.setLlmConfig.mockImplementation((config: unknown) => {
  storageMock.llm = config;
  return true;
});

vi.mock('../services/storage-service', () => ({ StorageService: storageMock }));
vi.mock('../utils/fetch-helper', () => ({ fetchWithTimeout: fetchWithTimeoutMock }));
const guardedSourceIds = vi.hoisted(() => new Set<string>());
vi.mock('../services/parental-control', () => ({
  ParentalControlService: {
    guardsSourceRemoval: (id: string) => guardedSourceIds.has(id),
  },
}));

import { defaultLlmConfig } from './llm/config';
import { setServicePort } from './service-http';
import { SetupClient } from './setup-client';
import { UploadClient, uploadIdFromUrl } from './upload-client';

function jsonResponse(data: unknown, status = 200): { ok: boolean; status: number; json: () => Promise<unknown> } {
  return { ok: status >= 200 && status < 300, status, json: async () => data };
}

beforeEach(() => {
  storageMock.playlists = [];
  storageMock.manualEpgSources = [];
  storageMock.onlineSubtitles = {
    preferredLanguage: '',
    subdl: { apiKey: '' },
    assrt: { apiKey: '' },
    opensubtitles: {
      apiKey: '',
      username: '',
      password: '',
      token: '',
      tokenTs: 0,
    },
  };
  storageMock.getPlaylists.mockClear();
  storageMock.setPlaylists.mockClear();
  storageMock.getManualEpgSources.mockClear();
  storageMock.setManualEpgSources.mockClear();
  storageMock.getOnlineSubtitleConfig.mockClear();
  storageMock.setOnlineSubtitleConfig.mockClear();
  storageMock.llm = defaultLlmConfig();
  storageMock.setLlmConfig.mockClear();
  storageMock.remove.mockClear();
  fetchWithTimeoutMock.mockReset();
  // Simulate the Luna `start` response that the app applies before any
  // LAN client call. Without this, serviceBase() returns null and all methods
  // no-op (which is the no-port path covered by its own describe block).
  setServicePort(8890);
});

describe('uploadIdFromUrl', () => {
  it('extracts the id from a standard upload URL', () => {
    expect(uploadIdFromUrl('http://127.0.0.1:8890/uploads/my-list.m3u')).toBe('my-list');
  });

  it('strips the .m3u extension and percent-decodes', () => {
    expect(uploadIdFromUrl('http://x/uploads/some%20list.m3u')).toBe('some list');
  });

  it('tolerates a URL without the .m3u suffix', () => {
    expect(uploadIdFromUrl('http://x/uploads/raw')).toBe('raw');
  });

  it('returns "" for URLs that do not match the /uploads/ pattern', () => {
    expect(uploadIdFromUrl('http://example.com/feeds/list.m3u')).toBe('');
    expect(uploadIdFromUrl('')).toBe('');
  });
});

describe('LAN clients when the service port is not yet known', () => {
  beforeEach(() => setServicePort(null));

  it('getInfo no-ops to null without calling fetch', async () => {
    expect(await SetupClient.getInfo()).toBeNull();
    expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
  });

  it('list no-ops to null without calling fetch', async () => {
    expect(await UploadClient.list()).toBeNull();
    expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
  });

  it('remove no-ops to false without calling fetch', async () => {
    expect(await UploadClient.remove('any-id')).toBe(false);
    expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
  });

  it('reconcile no-ops without touching storage', async () => {
    storageMock.playlists = [
      { name: 'Old upload', url: 'http://127.0.0.1:8890/uploads/old.m3u', source: 'upload' },
    ];
    await UploadClient.reconcile();
    expect(fetchWithTimeoutMock).not.toHaveBeenCalled();
    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
    expect(storageMock.remove).not.toHaveBeenCalled();
  });
});

describe('UploadClient.reconcile', () => {
  it('is a no-op when the LAN service is unreachable (does not delete existing uploads)', async () => {
    storageMock.playlists = [
      { name: 'Manual', url: 'http://m', source: 'url' },
      { name: 'Old upload', url: 'http://127.0.0.1:8890/uploads/old.m3u', source: 'upload' },
    ];
    fetchWithTimeoutMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
    expect(storageMock.remove).not.toHaveBeenCalled();
  });

  it('adds the uploaded list to storage, preserving manual entries', async () => {
    storageMock.playlists = [{ name: 'Manual', url: 'http://m', source: 'url' }];
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([
      { id: 'p1', name: 'Phone One', count: 5, createdAt: 1, url: 'http://127.0.0.1:8890/uploads/p1.m3u' },
    ]));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { name: 'Manual', url: 'http://m', source: 'url' },
      { id: expect.any(String), name: 'Phone One', url: 'http://127.0.0.1:8890/uploads/p1.m3u', source: 'upload', count: 5, revision: 1 },
    ]);
  });

  it('removes uploaded entries that no longer exist on the service', async () => {
    storageMock.playlists = [
      { name: 'Manual', url: 'http://m', source: 'url' },
      { name: 'Stale', url: 'http://127.0.0.1:8890/uploads/stale.m3u', source: 'upload' },
    ];
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([]));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { name: 'Manual', url: 'http://m', source: 'url' },
    ]);
  });

  it('skips writing storage when the uploaded list is already in sync', async () => {
    storageMock.playlists = [
      { name: 'Manual', url: 'http://m', source: 'url' },
      { name: 'P1', url: 'http://127.0.0.1:8890/uploads/p1.m3u', source: 'upload', count: 5, revision: 1 },
    ];
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([
      { id: 'p1', name: 'P1', count: 5, createdAt: 1, url: 'http://127.0.0.1:8890/uploads/p1.m3u' },
    ]));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
    expect(storageMock.remove).not.toHaveBeenCalled();
  });

  it('records a re-upload under the same name as a new revision', async () => {
    storageMock.playlists = [
      { id: 'stable', name: 'P1', url: 'http://127.0.0.1:8890/uploads/p1.m3u', source: 'upload', count: 5, revision: 1 },
    ];
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([
      { id: 'p1', name: 'P1', count: 5, createdAt: 2, url: 'http://127.0.0.1:8890/uploads/p1.m3u' },
    ]));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'stable', revision: 2 }),
    ]);
  });

  it('preserves the playlist id when the service port changes', async () => {
    storageMock.playlists = [
      { id: 'stable', name: 'P1', url: 'http://127.0.0.1:8890/uploads/p1.m3u',
        source: 'upload', count: 5 },
    ];
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([
      { id: 'p1', name: 'P1', count: 5, createdAt: 1,
        url: 'http://127.0.0.1:8891/uploads/p1.m3u' },
    ]));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: 'stable', name: 'P1', url: 'http://127.0.0.1:8891/uploads/p1.m3u',
        source: 'upload', count: 5, revision: 1 },
    ]);
  });

  it('preserves a disabled upload when reconciling service metadata', async () => {
    storageMock.playlists = [
      { id: 'stable', name: 'P1', url: 'http://127.0.0.1:8890/uploads/p1.m3u',
        source: 'upload', count: 5, enabled: false },
    ];
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([
      { id: 'p1', name: 'P1', count: 6, createdAt: 2,
        url: 'http://127.0.0.1:8890/uploads/p1.m3u' },
    ]));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: 'stable', name: 'P1', url: 'http://127.0.0.1:8890/uploads/p1.m3u',
        source: 'upload', count: 6, revision: 2, enabled: false },
    ]);
  });

  it('rewrites storage when only the channel count changed (re-upload of same name)', async () => {
    storageMock.playlists = [
      { name: 'P1', url: 'http://127.0.0.1:8890/uploads/p1.m3u', source: 'upload', count: 5 },
    ];
    // Same id/name/url but different channel count → user re-uploaded p1.m3u
    // with new contents. Storage must update so Settings shows the fresh count.
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([
      { id: 'p1', name: 'P1', count: 9, createdAt: 2, url: 'http://127.0.0.1:8890/uploads/p1.m3u' },
    ]));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: expect.any(String), name: 'P1', url: 'http://127.0.0.1:8890/uploads/p1.m3u', source: 'upload', count: 9, revision: 2 },
    ]);
  });

  it('synthesizes a serve URL when the service item omits it', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([
      { id: 'no url', name: 'No URL', count: 1, createdAt: 1 },
    ]));

    await UploadClient.reconcile();

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: expect.any(String), name: 'No URL', url: 'http://127.0.0.1:8890/uploads/no%20url.m3u', source: 'upload', count: 1, revision: 1 },
    ]);
  });
});

describe('UploadClient.remove', () => {
  it('returns true when the server responds 200 (deleted)', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse({ deleted: true, id: 'x' }, 200));
    await expect(UploadClient.remove('x')).resolves.toBe(true);
  });

  it('returns false when the server responds 404 (not deleted) — does not lie to the caller', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse({ deleted: false, id: 'missing' }, 404));
    await expect(UploadClient.remove('missing')).resolves.toBe(false);
  });

  it('returns false on network failure', async () => {
    fetchWithTimeoutMock.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    await expect(UploadClient.remove('x')).resolves.toBe(false);
  });
});

describe('SetupClient.applyPendingActions', () => {
  it('publishes a sanitized snapshot without Xtream passwords', async () => {
    storageMock.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u', source: 'url' },
      {
        id: 'x1',
        name: 'host',
        url: 'http://host',
        source: 'xtream',
        xtream: { username: 'u1', password: 'secret', liveOutput: 'ts' },
      },
      {
        id: 'u1',
        name: 'Uploaded',
        url: 'http://host/uploads/u1.m3u',
        source: 'upload',
      },
    ];
    storageMock.manualEpgSources = [
      { url: 'http://host/epg.xml', playlistIds: ['p1'] },
      { url: 'http://host/epg-2.xml', playlistIds: [] },
    ];
    storageMock.onlineSubtitles = {
      preferredLanguage: '',
      subdl: { apiKey: 'k1' },
      assrt: { apiKey: '' },
      opensubtitles: {
        apiKey: 'k2',
        username: 'u2',
        password: 'secret',
        token: 'session',
        tokenTs: 1,
      },
    };
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse({ updated: true }));

    await expect(SetupClient.publishState()).resolves.toBe(true);

    const request = fetchWithTimeoutMock.mock.calls[0];
    expect(request[0]).toBe('http://127.0.0.1:8890/setup-state');
    expect(JSON.parse(String(request[1].body))).toEqual({
      playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a.m3u' }],
      xtreamAccounts: [{
        id: 'x1',
        name: 'host',
        serverUrl: 'http://host',
        username: 'u1',
      }],
      uploadedPlaylists: [{ id: 'u1', uploadId: 'u1' }],
      manualEpgSources: [
        { url: 'http://host/epg.xml', playlistIds: ['p1'] },
        { url: 'http://host/epg-2.xml', playlistIds: [] },
      ],
      onlineSubtitles: {
        preferredLanguage: '',
        audioLanguage: '',
        hideSameLanguageSubtitles: true,
        tmdbConfigured: false,
        subdlConfigured: true,
        assrtConfigured: false,
        opensubtitlesConfigured: true,
        opensubtitlesApiKeyConfigured: true,
        opensubtitlesPasswordConfigured: true,
        opensubtitlesUsername: 'u2',
      },
      ai: {
        baseUrl: '',
        model: '',
        apiKeyConfigured: false,
        extraHeadersConfigured: false,
      },
    });
  });

  it('keeps an omitted AI key on the same server and never publishes it', async () => {
    storageMock.llm = {
      ...defaultLlmConfig(),
      enabled: true,
      baseUrl: 'http://host:8080/v1',
      apiKey: 'old-key',
      capabilities: { signature: 'http://host:8080/v1|m0', structured: 'json_schema', effort: '', thinkingFields: false, maxCompletionTokens: false, maxOutputTokens: 0, checkedAt: 1 },
    };
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        // A pasted full endpoint keeps only its base.
        { id: 12, type: 'ai', baseUrl: 'http://host:8080/v1/chat/completions', model: 'm1' },
      ]))
      .mockResolvedValue(jsonResponse({ updated: true }));

    // Settings-only changes update Settings instead of reloading data, before
    // the slower publish, so a TV Save in between can't write old values.
    let publishedFirst: boolean | null = null;
    const settingsChanged = vi.fn(() => {
      publishedFirst = fetchWithTimeoutMock.mock.calls.some(call => call[0] === 'http://127.0.0.1:8890/setup-state');
    });
    await expect(SetupClient.applyPendingActions(settingsChanged)).resolves.toBe(false);
    expect(settingsChanged).toHaveBeenCalledTimes(1);
    expect(publishedFirst).toBe(false);

    expect(storageMock.llm).toMatchObject({
      enabled: true,
      baseUrl: 'http://host:8080/v1',
      model: 'm1',
      apiKey: 'old-key',
      capabilities: null,
    });
    const stateRequest = fetchWithTimeoutMock.mock.calls.find(call =>
      call[0] === 'http://127.0.0.1:8890/setup-state');
    const published = JSON.parse(String(stateRequest![1].body));
    expect(published.ai).toEqual({
      baseUrl: 'http://host:8080/v1',
      model: 'm1',
      apiKeyConfigured: true,
      extraHeadersConfigured: false,
    });
    expect(JSON.stringify(published)).not.toContain('old-key');
    expect(fetchWithTimeoutMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/12',
      { method: 'DELETE' },
      4000,
    );
  });

  it('drops a Context size learned from the old server when the phone points to another, keeping one the user picked', async () => {
    storageMock.llm = { ...defaultLlmConfig(), baseUrl: 'http://ai.test/v1', model: 'm1', contextTokens: 8192, detectedContextTokens: 8192 };
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([{ id: 16, type: 'ai', baseUrl: 'http://other.lan:8080/v1', model: 'm1' }]))
      .mockResolvedValue(jsonResponse({ updated: true }));
    await SetupClient.applyPendingActions();
    expect(storageMock.llm).toMatchObject({ baseUrl: 'http://other.lan:8080/v1', contextTokens: 0, detectedContextTokens: 0 });

    storageMock.llm = { ...defaultLlmConfig(), baseUrl: 'http://ai.test/v1', model: 'm1', contextTokens: 4096, detectedContextTokens: 8192 };
    fetchWithTimeoutMock.mockReset();
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([{ id: 17, type: 'ai', baseUrl: 'http://other.lan:8080/v1', model: 'm1' }]))
      .mockResolvedValue(jsonResponse({ updated: true }));
    await SetupClient.applyPendingActions();
    expect(storageMock.llm).toMatchObject({ baseUrl: 'http://other.lan:8080/v1', contextTokens: 4096 });
  });

  it('drops a masked AI key and headers when the phone points to another server', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    storageMock.llm = { ...defaultLlmConfig(), baseUrl: 'http://ai.test/v1', apiKey: 'old-key', extraHeaders: 'api-key: k2' };
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 14, type: 'ai', baseUrl: 'http://other.lan:8080/v1', model: 'm1' },
      ]))
      .mockResolvedValue(jsonResponse({ updated: true }));

    await SetupClient.applyPendingActions();

    expect(storageMock.llm).toMatchObject({ baseUrl: 'http://other.lan:8080/v1', apiKey: '', extraHeaders: '' });
    expect(warn).toHaveBeenCalledWith('[Setup]', expect.any(String), 'event=llm.setup.key_dropped',
      'key=true', 'headers=true', 'action=14');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('old-key');
    warn.mockRestore();
  });

  it('clears the AI key when the phone sends an empty one, and an empty address leaves AI unconfigured', async () => {
    storageMock.llm = { ...defaultLlmConfig(), baseUrl: 'http://ai.test/v1', model: 'm1', apiKey: 'old-key' };
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 13, type: 'ai', baseUrl: '', model: '', apiKey: '' },
      ]))
      .mockResolvedValue(jsonResponse({ updated: true }));

    await SetupClient.applyPendingActions();

    expect(storageMock.llm).toMatchObject({
      apiKey: '',
      baseUrl: '',
      model: '',
    });
  });

  it('adds phone-submitted playlist, Xtream, and EPG settings and acknowledges them', async () => {
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 1, type: 'playlist', name: 'Alpha', url: 'http://host/a.m3u' },
        {
          id: 2,
          type: 'xtream',
          serverUrl: 'http://host/',
          username: 'u1',
          password: 'p1',
        },
        {
          id: 3,
          type: 'manual-epg-sources',
          sources: [
            { url: 'http://host/epg.xml', playlistIds: ['p1'] },
            { url: 'http://host/epg-2.xml', playlistIds: [] },
          ],
        },
      ]))
      .mockResolvedValue(jsonResponse({ deleted: true }));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(true);

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      {
        id: expect.any(String),
        name: 'Alpha',
        url: 'http://host/a.m3u',
        source: 'url',
      },
      {
        id: expect.any(String),
        name: 'host',
        url: 'http://host',
        source: 'xtream',
        xtream: { username: 'u1', password: 'p1', liveOutput: 'ts' },
      },
    ]);
    expect(storageMock.setManualEpgSources).toHaveBeenCalledWith([
      { url: 'http://host/epg.xml', playlistIds: ['p1'] },
      { url: 'http://host/epg-2.xml', playlistIds: [] },
    ]);
    expect(fetchWithTimeoutMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/1',
      { method: 'DELETE' },
      4000,
    );
    expect(fetchWithTimeoutMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/3',
      { method: 'DELETE' },
      4000,
    );
  });

  it('updates matching sources idempotently after an acknowledgement retry', async () => {
    storageMock.playlists = [
      { id: 'p1', name: 'Old', url: 'http://host/a.m3u', source: 'url' },
      {
        id: 'x1',
        name: 'host',
        url: 'http://host',
        source: 'xtream',
        xtream: { username: 'u1', password: 'old', liveOutput: 'm3u8' },
      },
    ];
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 4, type: 'playlist', name: 'Alpha', url: 'http://host/a.m3u' },
        {
          id: 5,
          type: 'xtream',
          serverUrl: 'http://host',
          username: 'u1',
          password: 'new',
        },
      ]))
      .mockResolvedValue(jsonResponse({ deleted: true }));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(true);

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u', source: 'url' },
      {
        id: 'x1',
        name: 'host',
        url: 'http://host',
        source: 'xtream',
        xtream: { username: 'u1', password: 'new', liveOutput: 'm3u8' },
      },
    ]);
  });

  it('keeps the Live category filter only for the same server and username', async () => {
    const liveCategories = { mode: 'include' as const, ids: ['c1'] };
    storageMock.playlists = [{
      id: 'x1',
      name: 'host',
      url: 'http://host',
      source: 'xtream',
      xtream: { username: 'u1', password: 'old', liveOutput: 'ts', liveCategories },
    }];
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 6, type: 'xtream', serverUrl: 'http://host/', username: 'u1', password: 'new' },
        { id: 7, type: 'xtream', serverUrl: 'http://host', username: 'u2', password: 'p2' },
      ]))
      .mockResolvedValue(jsonResponse({ deleted: true }));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(true);

    const saved = storageMock.setPlaylists.mock.calls[0][0] as typeof storageMock.playlists;
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({
      id: 'x1',
      xtream: { username: 'u1', password: 'new', liveCategories },
    });
    expect(saved[1].id).not.toBe('x1');
    expect(saved[1].xtream).toEqual({ username: 'u2', password: 'p2', liveOutput: 'ts' });
  });

  it('removes an Xtream account and publishes the updated state', async () => {
    storageMock.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u', source: 'url' },
      {
        id: 'x1',
        name: 'host',
        url: 'http://host',
        source: 'xtream',
        xtream: { username: 'u1', password: 'p1', liveOutput: 'ts' },
      },
    ];
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 8, type: 'remove-source', sourceId: 'x1' },
      ]))
      .mockResolvedValue(jsonResponse({ updated: true }));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(true);

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u', source: 'url' },
    ]);
    expect(fetchWithTimeoutMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/8',
      { method: 'DELETE' },
      4000,
    );
  });

  it('enables and disables URL, Xtream, and uploaded sources by id', async () => {
    storageMock.playlists = [
      { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u', source: 'url' },
      {
        id: 'x1',
        name: 'host',
        url: 'http://host',
        source: 'xtream',
        enabled: false,
        xtream: { username: 'u1', password: 'p1', liveOutput: 'ts' },
      },
      {
        id: 'u1',
        name: 'Uploaded',
        url: 'http://host/uploads/upload-1.m3u',
        source: 'upload',
      },
    ];
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 20, type: 'set-source-enabled', sourceId: 'p1', enabled: false },
        { id: 21, type: 'set-source-enabled', sourceId: 'x1', enabled: true },
        { id: 22, type: 'set-source-enabled', sourceId: 'u1', enabled: false },
      ]))
      .mockResolvedValue(jsonResponse({ updated: true }));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(true);

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u', source: 'url', enabled: false },
      {
        id: 'x1',
        name: 'host',
        url: 'http://host',
        source: 'xtream',
        xtream: { username: 'u1', password: 'p1', liveOutput: 'ts' },
      },
      {
        id: 'u1',
        name: 'Uploaded',
        url: 'http://host/uploads/upload-1.m3u',
        source: 'upload',
        enabled: false,
      },
    ]);
  });

  it('leaves a parental-locked source in place when the phone removes or turns it off', async () => {
    const locked = { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u', source: 'url' as const };
    const other = { id: 'p2', name: 'Bravo', url: 'http://host/b.m3u', source: 'url' as const };
    storageMock.playlists = [locked, other];
    guardedSourceIds.add('p1');
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 30, type: 'remove-source', sourceId: 'p1' },
        { id: 31, type: 'set-source-enabled', sourceId: 'p1', enabled: false },
        { id: 32, type: 'set-source-enabled', sourceId: 'p2', enabled: false },
      ]))
      .mockResolvedValue(jsonResponse({ updated: true }));

    try {
      await expect(SetupClient.applyPendingActions()).resolves.toBe(true);
    } finally {
      guardedSourceIds.clear();
    }

    expect(storageMock.setPlaylists).toHaveBeenCalledWith([
      locked,
      { ...other, enabled: false },
    ]);
    const acknowledged = fetchWithTimeoutMock.mock.calls
      .map(call => String(call[0]))
      .filter(url => url.indexOf('/setup-actions/') >= 0);
    expect(acknowledged.length).toBe(3);
  });

  it('updates and clears online subtitle credentials without returning secrets', async () => {
    storageMock.onlineSubtitles = {
      preferredLanguage: '',
      subdl: { apiKey: 'old-subdl' },
      assrt: { apiKey: 'old-assrt' },
      opensubtitles: {
        apiKey: 'old-key',
        username: 'old-user',
        password: 'old-password',
        token: 'old-token',
        tokenTs: 1,
      },
    };
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        {
          id: 10,
          type: 'online-subtitles',
          preferredLanguage: '',
          subdlApiKey: '',
          assrtApiKey: '',
          opensubtitles: {
            password: '',
          },
        },
      ]))
      .mockResolvedValue(jsonResponse({ updated: true }));

    // Settings-only changes update Settings instead of reloading data, before
    // the slower publish, so a TV Save in between can't write old values.
    let publishedFirst: boolean | null = null;
    const settingsChanged = vi.fn(() => {
      publishedFirst = fetchWithTimeoutMock.mock.calls.some(call => call[0] === 'http://127.0.0.1:8890/setup-state');
    });
    await expect(SetupClient.applyPendingActions(settingsChanged)).resolves.toBe(false);
    expect(settingsChanged).toHaveBeenCalledTimes(1);
    expect(publishedFirst).toBe(false);

    expect(storageMock.setOnlineSubtitleConfig).toHaveBeenCalledWith({
      preferredLanguage: '',
      subdl: { apiKey: '' },
      assrt: { apiKey: '' },
      opensubtitles: {
        apiKey: 'old-key',
        username: 'old-user',
        password: '',
        token: '',
        tokenTs: 0,
      },
    });
    const stateRequest = fetchWithTimeoutMock.mock.calls.find(call =>
      call[0] === 'http://127.0.0.1:8890/setup-state');
    const published = JSON.parse(String(stateRequest![1].body));
    expect(published.onlineSubtitles).toEqual({
      preferredLanguage: '',
      audioLanguage: '',
      hideSameLanguageSubtitles: true,
      tmdbConfigured: false,
      subdlConfigured: false,
      assrtConfigured: false,
      opensubtitlesConfigured: false,
      opensubtitlesApiKeyConfigured: true,
      opensubtitlesPasswordConfigured: false,
      opensubtitlesUsername: 'old-user',
    });
    expect(JSON.stringify(published)).not.toContain('old-password');
    expect(fetchWithTimeoutMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/10',
      { method: 'DELETE' },
      4000,
    );
  });

  it('keeps an online subtitle action pending when storage fails', async () => {
    storageMock.setOnlineSubtitleConfig.mockReturnValueOnce(false);
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([
      {
        id: 11,
        type: 'online-subtitles',
        preferredLanguage: '',
        subdlApiKey: 'k1',
      },
    ]));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(false);

    expect(fetchWithTimeoutMock).not.toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/11',
      { method: 'DELETE' },
      4000,
    );
  });

  it('acknowledges only actions whose storage write succeeded', async () => {
    storageMock.setPlaylists.mockReturnValueOnce(false);
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 6, type: 'playlist', name: 'Alpha', url: 'http://host/a.m3u' },
        {
          id: 7,
          type: 'manual-epg-sources',
          sources: [{ url: 'http://host/epg.xml', playlistIds: [] }],
        },
      ]))
      .mockResolvedValue(jsonResponse({ deleted: true }));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(true);

    expect(fetchWithTimeoutMock).not.toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/6',
      { method: 'DELETE' },
      4000,
    );
    expect(fetchWithTimeoutMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/7',
      { method: 'DELETE' },
      4000,
    );
  });

  it('keeps persisted actions pending when state publication fails', async () => {
    fetchWithTimeoutMock
      .mockResolvedValueOnce(jsonResponse([
        { id: 9, type: 'playlist', name: 'Alpha', url: 'http://host/a.m3u' },
      ]))
      .mockResolvedValueOnce(jsonResponse({ error: 'unavailable' }, 503));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(true);

    expect(storageMock.setPlaylists).toHaveBeenCalled();
    expect(fetchWithTimeoutMock).not.toHaveBeenCalledWith(
      'http://127.0.0.1:8890/setup-actions/9',
      { method: 'DELETE' },
      4000,
    );
  });

  it('does nothing when there are no pending setup actions', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse([]));

    await expect(SetupClient.applyPendingActions()).resolves.toBe(false);

    expect(storageMock.setPlaylists).not.toHaveBeenCalled();
    expect(storageMock.setManualEpgSources).not.toHaveBeenCalled();
  });
});

describe('LAN clients non-2xx handling', () => {
  it('getInfo returns null on a 5xx response (rather than parsing garbage as ServiceInfo)', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse({ error: 'oops' }, 500));
    await expect(SetupClient.getInfo()).resolves.toBeNull();
  });

  it('list returns null on a 5xx response', async () => {
    fetchWithTimeoutMock.mockResolvedValueOnce(jsonResponse({ error: 'oops' }, 500));
    await expect(UploadClient.list()).resolves.toBeNull();
  });
});
