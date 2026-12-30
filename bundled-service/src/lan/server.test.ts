/**
 * Tests for the shared LAN service HTTP routes. Each test gets its own
 * tempdir and a server bound to a random port.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as net from 'net';
import * as http from 'http';
import { isLocalHostName, startServer } from './server';
import { CompanionBridge } from '../companion/bridge';
import { uploadPath } from '../shared/upload';

let server: http.Server;
let baseUrl: string;
let setupUrl: string;
let setupToken: string;
let pairingCode: string;
let dataDir: string;

const VALID_M3U = [
  '#EXTM3U url-tvg="http://epg.example.com/guide.xml"',
  '#EXTINF:-1 tvg-id="chan1" group-title="News",Channel One',
  'http://streams.example.com/one.m3u8',
  '#EXTINF:-1 tvg-id="chan2" group-title="News",Channel Two',
  'http://streams.example.com/two.m3u8',
  '#EXTINF:-1 tvg-id="chan3" group-title="Movies",Channel Three',
  'http://streams.example.com/three.m3u8',
].join('\n');

async function postUpload(name: string, body: string): Promise<Response> {
  return fetch(`${baseUrl}/uploads?name=${encodeURIComponent(name)}&token=${setupToken}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    body,
  });
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-svc-test-'));
  const result = await startServer(0, dataDir);
  server = result.server;
  baseUrl = `http://127.0.0.1:${result.port}`;
  const info = (await (await fetch(`${baseUrl}/info`)).json()) as {
    setupUrl: string;
    pairingCode: string;
  };
  const parsedSetupUrl = new URL(info.setupUrl);
  setupUrl = baseUrl + parsedSetupUrl.pathname + parsedSetupUrl.search;
  setupToken = parsedSetupUrl.searchParams.get('token')!;
  pairingCode = info.pairingCode;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const f of fs.readdirSync(dataDir)) fs.rmSync(path.join(dataDir, f));
  const actions = (await (await fetch(`${baseUrl}/setup-actions`)).json()) as Array<{ id: number }>;
  for (const action of actions) {
    await fetch(`${baseUrl}/setup-actions/${action.id}`, { method: 'DELETE' });
  }
});

describe('GET /info', () => {
  it('returns the service ip/port and the setup page URL', async () => {
    const res = await fetch(`${baseUrl}/info`);
    expect(res.status).toBe(200);
    const info = (await res.json()) as {
      ip: string;
      port: number;
      setupUrl: string;
      manualUrl: string;
      pairingCode: string;
    };
    expect(info.ip).toBeTruthy();
    expect(info.port).toBeGreaterThan(0);
    expect(info.setupUrl).toMatch(/^http:\/\/.+:\d+\/\?token=[a-f0-9]{32}$/);
    expect(info.manualUrl).toMatch(/^http:\/\/.+:\d+$/);
    expect(info.pairingCode).toMatch(/^\d{4}$/);
  });
});

describe('GET /', () => {
  // The page's own content and strings are tested in phone-page/page.test.ts.
  it('serves the phone page HTML', async () => {
    const res = await fetch(setupUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    const body = await res.text();
    expect(body).toMatch(/^<!DOCTYPE html>/);
    expect(body).toContain('id="app-tabs"');
  });

  it('serves the pairing page without a setup token', async () => {
    const res = await fetch(baseUrl);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('id="pair-form"');
  });

  it('does not serve the retired setup and upload page routes', async () => {
    expect((await fetch(`${baseUrl}/setup`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/upload`)).status).toBe(404);
  });
});

describe('POST /pair', () => {
  function pair(code: string): Promise<Response> {
    return fetch(`${baseUrl}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
  }

  it('exchanges the four-digit pairing code for the setup token', async () => {
    expect((await pair('99999')).status).toBe(401);
    const res = await pair(pairingCode);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ token: setupToken });
  });

  it('answers only the setup page, so no other site on the LAN can guess the code', async () => {
    const from = (origin: string) => fetch(`${baseUrl}/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: origin },
      body: JSON.stringify({ code: pairingCode }),
    });
    expect((await from('http://host')).status).toBe(403);
    const res = await from(baseUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const lan = lanAddress();
    if (lan) {
      const lanBase = baseUrl.replace('127.0.0.1', lan);
      const fromLan = await fetch(`${lanBase}/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain', Origin: lanBase },
        body: JSON.stringify({ code: pairingCode }),
      });
      expect(fromLan.status).toBe(200);
      expect(fromLan.headers.get('access-control-allow-origin')).toBeNull();
    }
  });

  it('counts guesses sent together, so firing many at once gains nothing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-burst-test-'));
    const started = await startServer(0, dir);
    try {
      const guesses = Array.from({ length: 30 }, (_, i) => fetch(`http://127.0.0.1:${started.port}/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 'x' + i }),
      }).then(res => res.status));
      const statuses = await Promise.all(guesses);
      expect(statuses.filter(status => status === 401).length).toBeLessThanOrEqual(4);
      expect(statuses.filter(status => status === 429).length).toBeGreaterThanOrEqual(26);
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('forgets wrong codes from a client after a quiet minute, and a clock set back never lengthens its lock', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-quiet-test-'));
    const started = await startServer(0, dir);
    const guess = () => fetch(`http://127.0.0.1:${started.port}/pair`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'x' }),
    }).then(res => res.status);
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      for (let i = 0; i < 4; i++) expect(await guess()).toBe(401);
      clock.mockReturnValue(now + 60_001);
      expect(await guess()).toBe(401);
      for (let i = 0; i < 3; i++) expect(await guess()).toBe(401);
      expect(await guess()).toBe(429);
      clock.mockReturnValue(now - 24 * 60 * 60_000);
      expect(await guess()).toBe(401);
    } finally {
      clock.mockRestore();
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resets failures after an expired lockout', async () => {
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect((await pair('99999')).status).toBe(401);
      }
      expect((await pair('99999')).status).toBe(429);
      nowSpy.mockReturnValue(now + 60_001);
      expect((await pair('99999')).status).toBe(401);
      expect((await pair(pairingCode)).status).toBe(200);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('setup state', () => {
  const state = {
    playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a.m3u' }],
    xtreamAccounts: [{
      id: 'x1',
      name: 'host',
      serverUrl: 'http://host',
      username: 'u1',
    }],
    uploadedPlaylists: [{ id: 'u1', uploadId: 'upload-1', enabled: false }],
    manualEpgSources: [
      { url: 'http://host/epg.xml', playlistIds: ['p1'] },
      { url: 'http://host/epg-2.xml', playlistIds: [] },
    ],
    onlineSubtitles: {
      preferredLanguage: '',
      audioLanguage: 'original',
      hideSameLanguageSubtitles: false,
      tmdbConfigured: true,
      subdlConfigured: true,
      assrtConfigured: false,
      opensubtitlesConfigured: true,
      opensubtitlesApiKeyConfigured: true,
      opensubtitlesPasswordConfigured: true,
      opensubtitlesUsername: 'u2',
    },
    ai: {
      baseUrl: 'http://host:8080/v1',
      model: 'm1',
      apiKeyConfigured: true,
      extraHeadersConfigured: false,
    },
  };

  it('accepts a loopback snapshot and returns it only with the setup token', async () => {
    const put = await fetch(`${baseUrl}/setup-state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(state),
    });
    expect(put.status).toBe(200);
    expect((await fetch(`${baseUrl}/setup-state`)).status).toBe(403);
    const get = await fetch(`${baseUrl}/setup-state?token=${setupToken}`);
    expect(get.status).toBe(200);
    expect(await get.json()).toEqual(state);
  });

  it('strips credential fields from snapshots', async () => {
    const put = await fetch(`${baseUrl}/setup-state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...state,
        xtreamAccounts: [{ ...state.xtreamAccounts[0], password: 'p1' }],
        onlineSubtitles: {
          ...state.onlineSubtitles,
          subdlApiKey: 'k1',
          opensubtitlesPassword: 'p1',
        },
        ai: { ...state.ai, apiKey: 'k3', extraHeaders: 'api-key: k4' },
      }),
    });
    expect(put.status).toBe(200);
    const saved = await (await fetch(`${baseUrl}/setup-state?token=${setupToken}`)).json();
    expect(saved).not.toHaveProperty('xtreamAccounts.0.password');
    expect(saved).not.toHaveProperty('onlineSubtitles.subdlApiKey');
    expect(saved).not.toHaveProperty('onlineSubtitles.opensubtitlesPassword');
    expect(saved).not.toHaveProperty('ai.apiKey');
    expect(saved).not.toHaveProperty('ai.extraHeaders');
  });

  it('keeps the rest of the snapshot when the AI server URL is invalid', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const put = await fetch(`${baseUrl}/setup-state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...state, ai: { ...state.ai, baseUrl: '192.168.1.5:11434/v1' } }),
    });
    expect(put.status).toBe(200);
    const saved = await (await fetch(`${baseUrl}/setup-state?token=${setupToken}`)).json();
    expect(saved.playlists).toEqual(state.playlists);
    expect(saved.ai).toEqual({
      baseUrl: '', model: '', apiKeyConfigured: false, extraHeadersConfigured: false,
    });
    expect(warn).toHaveBeenCalledWith('[setup]', expect.any(String), 'event=setup.ai_state.invalid',
      'reason=Invalid_AI_server_URL');
    warn.mockRestore();
  });

  it('defaults the AI state for an app that publishes none', async () => {
    const { ai: _ai, ...older } = state;
    const put = await fetch(`${baseUrl}/setup-state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(older),
    });
    expect(put.status).toBe(200);
    const saved = await (await fetch(`${baseUrl}/setup-state?token=${setupToken}`)).json();
    expect(saved.ai).toEqual({ baseUrl: '', model: '', apiKeyConfigured: false, extraHeadersConfigured: false,
    });
  });

  it('defaults the audio and subtitle display settings for an app that publishes none', async () => {
    const { audioLanguage: _a, hideSameLanguageSubtitles: _h, tmdbConfigured: _t, ...subtitles } = state.onlineSubtitles;
    const put = await fetch(`${baseUrl}/setup-state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...state, onlineSubtitles: subtitles }),
    });
    expect(put.status).toBe(200);
    const saved = await (await fetch(`${baseUrl}/setup-state?token=${setupToken}`)).json();
    expect(saved.onlineSubtitles).toEqual({
      ...subtitles, audioLanguage: '', hideSameLanguageSubtitles: true, tmdbConfigured: false,
    });
  });

  it('rejects an unknown audio language in setup snapshots', async () => {
    const put = await fetch(`${baseUrl}/setup-state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...state, onlineSubtitles: { ...state.onlineSubtitles, audioLanguage: 'zz-unknown' } }),
    });
    expect(put.status).toBe(400);
  });

  it('rejects duplicate program guide URLs in setup snapshots', async () => {
    const put = await fetch(`${baseUrl}/setup-state`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...state,
        manualEpgSources: [
          { url: 'http://host/epg.xml', playlistIds: ['p1'] },
          { url: 'http://host/epg.xml', playlistIds: ['x1'] },
        ],
      }),
    });
    expect(put.status).toBe(400);
  });
});

describe('setup actions', () => {
  async function postAction(payload: unknown, url = setupUrl): Promise<Response> {
    const token = new URL(url).search;
    return fetch(`${baseUrl}/setup-actions${token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  it('queues source additions and removal for the local TV client', async () => {
    expect((await postAction({
      type: 'playlist', name: 'Alpha', url: 'http://host/a.m3u',
    })).status).toBe(201);
    expect((await postAction({
      type: 'xtream', serverUrl: 'http://host', username: 'u1', password: 'p1',
    })).status).toBe(201);
    expect((await postAction({
      type: 'manual-epg-sources',
      sources: [
        { url: 'http://host/epg.xml', playlistIds: ['p1'] },
        { url: 'http://host/epg-2.xml', playlistIds: [] },
      ],
    })).status).toBe(201);
    expect((await postAction({
      type: 'remove-source', sourceId: 'x1',
    })).status).toBe(201);
    expect((await postAction({
      type: 'set-source-enabled', sourceId: 'u1', enabled: false,
    })).status).toBe(201);
    expect((await postAction({
      type: 'online-subtitles',
      preferredLanguage: '',
      subdlApiKey: 'k1',
      opensubtitles: { apiKey: 'k2', username: 'u2', password: 'p2' },
    })).status).toBe(201);
    expect((await postAction({
      type: 'ai', baseUrl: 'http://host:8080/v1', model: 'm1', apiKey: ' k3 ',
    })).status).toBe(201);

    const actions = await (await fetch(`${baseUrl}/setup-actions`)).json();
    expect(actions).toEqual([
      { id: expect.any(Number), type: 'playlist', name: 'Alpha', url: 'http://host/a.m3u' },
      {
        id: expect.any(Number),
        type: 'xtream',
        serverUrl: 'http://host',
        username: 'u1',
        password: 'p1',
      },
      {
        id: expect.any(Number),
        type: 'manual-epg-sources',
        sources: [
          { url: 'http://host/epg.xml', playlistIds: ['p1'] },
          { url: 'http://host/epg-2.xml', playlistIds: [] },
        ],
      },
      { id: expect.any(Number), type: 'remove-source', sourceId: 'x1' },
      {
        id: expect.any(Number),
        type: 'set-source-enabled',
        sourceId: 'u1',
        enabled: false,
      },
      {
        id: expect.any(Number),
        type: 'online-subtitles',
        preferredLanguage: '',
        subdlApiKey: 'k1',
        opensubtitles: { apiKey: 'k2', username: 'u2', password: 'p2' },
      },
      {
        id: expect.any(Number),
        type: 'ai',
        baseUrl: 'http://host:8080/v1',
        model: 'm1',
        apiKey: 'k3',
      },
    ]);
  });

  it('rejects setup mutations without the QR token', async () => {
    const res = await fetch(`${baseUrl}/setup-actions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'manual-epg-sources',
        sources: [{ url: 'http://host/epg.xml', playlistIds: [] }],
      }),
    });
    expect(res.status).toBe(403);
    expect(await (await fetch(`${baseUrl}/setup-actions`)).json()).toEqual([]);
  });

  it('validates setup action fields and URL protocols', async () => {
    expect((await postAction({
      type: 'xtream', serverUrl: 'file:///tmp/a', username: 'u1', password: 'p1',
    })).status).toBe(400);
    expect((await postAction({
      type: 'playlist', name: 'Alpha', url: '',
    })).status).toBe(400);
    expect((await postAction({
      type: 'online-subtitles',
      preferredLanguage: 'invalid',
    })).status).toBe(400);
    expect((await postAction({
      type: 'online-subtitles',
      preferredLanguage: '',
      opensubtitles: {},
    })).status).toBe(400);
    expect((await postAction({
      type: 'online-subtitles',
      preferredLanguage: '',
      audioLanguage: 'invalid',
    })).status).toBe(400);
    expect((await postAction({
      type: 'online-subtitles',
      preferredLanguage: '',
      audioLanguage: 'zh-CN',
    })).status).toBe(400);
    expect((await postAction({
      type: 'online-subtitles',
      preferredLanguage: '',
      hideSameLanguageSubtitles: 'false',
    })).status).toBe(400);
    expect((await postAction({
      type: 'set-source-enabled',
      sourceId: 'u1',
      enabled: 'false',
    })).status).toBe(400);
    expect((await postAction({
      type: 'ai', baseUrl: '', model: 'm'.repeat(201),
    })).status).toBe(400);
    expect((await postAction({
      type: 'ai', baseUrl: 'file:///tmp/a', model: 'm1',
    })).status).toBe(400);
  });

  it('completes a scheme-less AI server address like the TV does', async () => {
    expect((await postAction({
      type: 'ai', baseUrl: 'localhost:11434/v1', model: 'm1',
    })).status).toBe(201);
    const actions = await (await fetch(`${baseUrl}/setup-actions`)).json();
    expect(actions[actions.length - 1]).toMatchObject({ type: 'ai', baseUrl: 'http://localhost:11434/v1' });
    expect((await postAction({
      type: 'manual-epg-sources',
      sources: [
        { url: 'http://host/epg.xml', playlistIds: ['p1'] },
        { url: 'http://host/epg.xml', playlistIds: ['x1'] },
      ],
    })).status).toBe(400);
  });

  it('acknowledges and removes a consumed action', async () => {
    const created = await postAction({
      type: 'manual-epg-sources',
      sources: [{ url: 'http://host/epg.xml', playlistIds: [] }],
    });
    const { id } = (await created.json()) as { id: number };
    const token = new URL(setupUrl).search;
    expect(await (await fetch(`${baseUrl}/setup-actions/${id}${token}`)).json())
      .toEqual({ id, pending: true });
    const removed = await fetch(`${baseUrl}/setup-actions/${id}`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect(await (await fetch(`${baseUrl}/setup-actions/${id}${token}`)).json())
      .toEqual({ id, pending: false });
    expect(await (await fetch(`${baseUrl}/setup-actions`)).json()).toEqual([]);
  });
});

describe('GET /uploads (empty)', () => {
  it('returns an empty JSON array when no uploads exist', async () => {
    const res = await fetch(`${baseUrl}/uploads`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });
});

describe('POST /uploads', () => {
  it('rejects an upload without the setup token', async () => {
    const res = await fetch(`${baseUrl}/uploads?name=list.m3u`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: VALID_M3U,
    });
    expect(res.status).toBe(403);
    expect(fs.readdirSync(dataDir)).toHaveLength(0);
  });

  it('saves a valid M3U and returns metadata + counted channels', async () => {
    const res = await postUpload('my-list.m3u', VALID_M3U);
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { id: string; name: string; count: number };
    expect(meta.id).toBe('my-list');
    expect(meta.name).toBe('my-list');
    expect(meta.count).toBe(3);
    expect(fs.existsSync(path.join(dataDir, 'my-list.m3u'))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, 'my-list.json'))).toBe(true);
  });

  it('rejects content that is not an M3U with HTTP 400', async () => {
    const res = await postUpload('garbage.m3u', 'plain text, no EXTM3U or EXTINF here');
    expect(res.status).toBe(400);
    const err = (await res.json()) as { error: string };
    expect(err.error).toMatch(/M3U/i);
    expect(fs.readdirSync(dataDir)).toHaveLength(0);
  });

  it('re-uploading with the same name overwrites the previous file', async () => {
    await postUpload('list.m3u', VALID_M3U);
    const shorter = '#EXTM3U\n#EXTINF:-1,Only\nhttp://x/y.m3u8';
    const res = await postUpload('list.m3u', shorter);
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { count: number };
    expect(meta.count).toBe(1);
    expect(fs.readdirSync(dataDir).filter((f) => f.endsWith('.m3u'))).toEqual(['list.m3u']);
  });

  it('sanitizes filenames containing spaces and uppercase characters', async () => {
    const res = await postUpload('My Phone List.m3u', VALID_M3U);
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { id: string; name: string };
    expect(meta.id).toBe('my-phone-list');
    expect(meta.name).toBe('My Phone List');
  });

  it('keeps path-traversal attempts confined to DATA_DIR (id is slugified)', async () => {
    const res = await postUpload('../../etc/evil.m3u', VALID_M3U);
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { id: string };
    expect(meta.id).not.toContain('/');
    const files = fs.readdirSync(dataDir);
    expect(files.every((f) => path.resolve(dataDir, f).startsWith(dataDir))).toBe(true);
    expect(fs.existsSync('/etc/evil.m3u')).toBe(false);
  });
});

describe('GET /uploads (populated)', () => {
  it('lists every saved upload with a serve-back URL', async () => {
    await postUpload('one.m3u', VALID_M3U);
    await postUpload('two.m3u', '#EXTM3U\n#EXTINF:-1,A\nhttp://x/a.m3u8');
    const res = await fetch(`${baseUrl}/uploads`);
    const items = (await res.json()) as Array<{ id: string; url: string; count: number }>;
    expect(items.map((i) => i.id).sort()).toEqual(['one', 'two']);
    for (const it of items) {
      expect(it.url).toMatch(new RegExp(`^${baseUrl}/uploads/${it.id}\\.m3u$`));
    }
  });
});

describe('GET /uploads/:id.m3u', () => {
  it('serves the original M3U bytes with the audio/mpegurl content type', async () => {
    await postUpload('mine.m3u', VALID_M3U);
    const res = await fetch(`${baseUrl}/uploads/mine.m3u`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/audio\/mpegurl/);
    expect(await res.text()).toBe(VALID_M3U);
  });

  it('returns 404 when the upload does not exist', async () => {
    const res = await fetch(`${baseUrl}/uploads/missing.m3u`);
    expect(res.status).toBe(404);
  });

  it('rejects encoded path traversal outside the upload directory', async () => {
    const outside = path.join(path.dirname(dataDir), 'outside.m3u');
    fs.writeFileSync(outside, VALID_M3U);
    try {
      const res = await fetch(`${baseUrl}/uploads/..%2Foutside.m3u`);
      expect(res.status).toBe(400);
      expect(fs.readFileSync(outside, 'utf-8')).toBe(VALID_M3U);
    } finally {
      fs.unlinkSync(outside);
    }
  });
});

// The test machine's own LAN address: a request to it arrives from it, not loopback.
function lanAddress(): string | null {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address;
    }
  }
  return null;
}

describe.skipIf(!lanAddress())('uploads read from the LAN', () => {
  it('needs the setup token, since a playlist can carry account credentials', async () => {
    await postUpload('mine.m3u', VALID_M3U);
    const lanBase = baseUrl.replace('127.0.0.1', lanAddress()!);
    for (const route of ['/uploads', '/uploads/mine.m3u']) {
      expect((await fetch(`${lanBase}${route}`)).status).toBe(403);
      expect((await fetch(`${lanBase}${route}?token=${setupToken}`)).status).toBe(200);
    }
  });
});

describe('Host check', () => {
  it('accepts the TV by address or local name and refuses a public name pointed at it', () => {
    for (const host of ['192.0.2.10:16888', 'localhost:16888', 'tv:16888', 'tv.local', 'tv.lan:16888',
      'tv.home.arpa', 'tv.internal', 'TV.LOCAL.', 'tv.localdomain']) {
      expect(isLocalHostName(host), host).toBe(true);
    }
    for (const host of ['example.com:16888', 'tv.example.net', '.local', 'a b', 'tv.local.example.com']) {
      expect(isLocalHostName(host), host).toBe(false);
    }
  });

  it('refuses a request whose Host is a public name', async () => {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: Number(new URL(baseUrl).port), path: '/', headers: { Host: 'example.com' },
      }, (res) => { res.resume(); resolve(res.statusCode || 0); });
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);
  });
});

describe('POST /pair/reset', () => {
  it('replaces the token and pairing code for loopback callers only', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pair-reset-test-'));
    const started = await startServer(0, dir);
    const base = `http://127.0.0.1:${started.port}`;
    const info = async () => (await (await fetch(`${base}/info`)).json()) as { setupUrl: string };
    const tokenOf = (url: string) => new URL(url).searchParams.get('token')!;
    try {
      const before = tokenOf((await info()).setupUrl);
      const lan = lanAddress();
      if (lan) {
        const res = await fetch(`http://${lan}:${started.port}/pair/reset`, { method: 'POST' });
        expect(res.status).toBe(403);
        expect(tokenOf((await info()).setupUrl)).toBe(before);
      }

      const first = (await (await fetch(`${base}/companion/state?token=${before}`)).json()) as { version: number };
      const held = fetch(`${base}/companion/state?token=${before}&since=${first.version}`);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect((await fetch(`${base}/pair/reset`, { method: 'POST' })).status).toBe(200);
      expect((await held).status).toBe(403);
      const after = tokenOf((await info()).setupUrl);
      expect(after).not.toBe(before);
      expect((await fetch(`${base}/setup-state?token=${before}`)).status).toBe(403);
      expect((await fetch(`${base}/setup-state?token=${after}`)).status).toBe(200);
      expect(fs.readFileSync(path.join(dir, '.setup-token'), 'utf-8')).toBe(after);
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('DELETE /uploads/:id', () => {
  it('removes both the .m3u and .json files', async () => {
    await postUpload('gone.m3u', VALID_M3U);
    expect(fs.existsSync(path.join(dataDir, 'gone.m3u'))).toBe(true);
    const res = await fetch(`${baseUrl}/uploads/gone`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true, id: 'gone' });
    expect(fs.existsSync(path.join(dataDir, 'gone.m3u'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'gone.json'))).toBe(false);
  });

  it('removes an upload addressed by its served .m3u path', async () => {
    await postUpload('served.m3u', VALID_M3U);
    const res = await fetch(`${baseUrl}${uploadPath('served')}`, { method: 'DELETE' });
    expect(await res.json()).toEqual({ deleted: true, id: 'served' });
    expect(fs.existsSync(path.join(dataDir, 'served.m3u'))).toBe(false);
  });

  it('rejects a deeper path that only ends in an upload id', async () => {
    await postUpload('kept.m3u', VALID_M3U);
    for (const deeper of ['/uploads/junk/kept.m3u', '/uploads/junk/uploads/kept.m3u']) {
      const res = await fetch(`${baseUrl}${deeper}`, { method: 'DELETE' });
      expect(res.status, deeper).toBe(400);
    }
    expect(fs.existsSync(path.join(dataDir, 'kept.m3u'))).toBe(true);
  });

  it('returns 404 for an id that has no upload', async () => {
    const res = await fetch(`${baseUrl}/uploads/does-not-exist`, { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ deleted: false, id: 'does-not-exist' });
  });

  it('rejects encoded path traversal without deleting external files', async () => {
    const outside = path.join(path.dirname(dataDir), 'outside.m3u');
    fs.writeFileSync(outside, VALID_M3U);
    try {
      const res = await fetch(`${baseUrl}/uploads/..%2Foutside`, { method: 'DELETE' });
      expect(res.status).toBe(400);
      expect(fs.existsSync(outside)).toBe(true);
    } finally {
      fs.unlinkSync(outside);
    }
  });
});

describe('unknown routes', () => {
  it('returns 404 with a hint for any unknown path', async () => {
    const res = await fetch(`${baseUrl}/no-such-path`);
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Not found');
  });
});

describe('startServer onChange callback (Luna push fan-out source)', () => {
  // The webOS entry (index.ts) passes a callback into startServer that
  // broadcasts to all Luna `serviceEvents` subscribers. Verify the server
  // fires it exactly when the upload set actually mutates.
  async function tokenFor(port: number): Promise<string> {
    const info = (await (await fetch(`http://127.0.0.1:${port}/info`)).json()) as {
      setupUrl: string;
    };
    return new URL(info.setupUrl).searchParams.get('token')!;
  }

  it('fires onChange after a successful POST /uploads', async () => {
    const onChange = vi.fn();
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-svc-cb-'));
    const { server: s } = await startServer(0, localDir, onChange);
    const port = (s.address() as { port: number }).port;
    try {
      const token = await tokenFor(port);
      const res = await fetch(
        `http://127.0.0.1:${port}/uploads?name=on-change.m3u&token=${token}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body: VALID_M3U,
        });

      expect(res.status).toBe(200);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith('uploads-changed');
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('fires a setup change after an authenticated source submission', async () => {
    const onChange = vi.fn();
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-svc-cb-'));
    const { server: s } = await startServer(0, localDir, onChange);
    const port = (s.address() as { port: number }).port;
    const localBase = `http://127.0.0.1:${port}`;
    try {
      const info = (await (await fetch(`${localBase}/info`)).json()) as { setupUrl: string };
      const token = new URL(info.setupUrl).search;
      const res = await fetch(`${localBase}/setup-actions${token}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'manual-epg-sources',
          sources: [{ url: 'http://host/epg.xml', playlistIds: [] }],
        }),
      });
      expect(res.status).toBe(201);
      expect(onChange).toHaveBeenCalledWith('setup-changed');
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('does NOT fire onChange when POST /uploads is rejected as invalid M3U', async () => {
    const onChange = vi.fn();
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-svc-cb-'));
    const { server: s } = await startServer(0, localDir, onChange);
    const port = (s.address() as { port: number }).port;
    try {
      const token = await tokenFor(port);
      const res = await fetch(`http://127.0.0.1:${port}/uploads?name=bad.m3u&token=${token}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'no m3u header here',
      });
      expect(res.status).toBe(400);
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('fires onChange after a successful DELETE /uploads/:id (file existed)', async () => {
    const onChange = vi.fn();
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-svc-cb-'));
    const { server: s } = await startServer(0, localDir, onChange);
    const port = (s.address() as { port: number }).port;
    try {
      // First a POST to create something to delete (fires onChange once).
      const token = await tokenFor(port);
      await fetch(`http://127.0.0.1:${port}/uploads?name=to-delete.m3u&token=${token}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: VALID_M3U,
      });
      expect(onChange).toHaveBeenCalledTimes(1);

      const del = await fetch(`http://127.0.0.1:${port}/uploads/to-delete`, { method: 'DELETE' });
      expect(del.status).toBe(200);
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(onChange).toHaveBeenLastCalledWith('uploads-changed');
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('does NOT fire onChange when DELETE targets a missing id (404, nothing changed)', async () => {
    const onChange = vi.fn();
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-svc-cb-'));
    const { server: s } = await startServer(0, localDir, onChange);
    const port = (s.address() as { port: number }).port;
    try {
      const del = await fetch(`http://127.0.0.1:${port}/uploads/does-not-exist`, { method: 'DELETE' });
      expect(del.status).toBe(404);
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('startServer works without an onChange callback (callback is optional)', async () => {
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-svc-cb-'));
    const { server: s } = await startServer(0, localDir);
    const port = (s.address() as { port: number }).port;
    try {
      const token = await tokenFor(port);
      const res = await fetch(`http://127.0.0.1:${port}/uploads?name=no-cb.m3u&token=${token}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: VALID_M3U,
      });
      expect(res.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });

  it('a throwing onChange does not break the response (POST still returns 200)', async () => {
    const onChange = vi.fn(() => { throw new Error('boom'); });
    const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-svc-cb-'));
    const { server: s } = await startServer(0, localDir, onChange);
    const port = (s.address() as { port: number }).port;
    try {
      const token = await tokenFor(port);
      const res = await fetch(`http://127.0.0.1:${port}/uploads?name=throws.m3u&token=${token}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: VALID_M3U,
      });
      expect(res.status).toBe(200);
      expect(onChange).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise<void>((resolve) => s.close(() => resolve()));
      fs.rmSync(localDir, { recursive: true, force: true });
    }
  });
});

describe('phone remote (companion) routes', () => {
  let localServer: http.Server;
  let base: string;
  let token: string;
  let localDir: string;
  const onChange = vi.fn();
  const volumeStatus = { available: true, volume: 9, muted: false };
  const volume = {
    status: vi.fn((done: (s: typeof volumeStatus) => void) => done(volumeStatus)),
    apply: vi.fn((_action: string, done: (s: typeof volumeStatus) => void) => done(volumeStatus)),
  };

  const bridge = new CompanionBridge();

  beforeAll(async () => {
    localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'companion-svc-'));
    const started = await startServer(0, localDir, onChange, undefined, undefined, bridge, volume);
    localServer = started.server;
    base = `http://127.0.0.1:${started.port}`;
    const info = (await (await fetch(`${base}/info`)).json()) as { setupUrl: string };
    token = new URL(info.setupUrl).searchParams.get('token')!;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => localServer.close(() => resolve()));
    fs.rmSync(localDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    onChange.mockClear();
    volume.status.mockClear();
    volume.apply.mockClear();
  });

  function command(body: unknown, withToken = token, signal?: AbortSignal): Promise<Response> {
    return fetch(`${base}/companion/command?token=${withToken}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    });
  }

  it('relays a phone command to the TV and returns the TV reply', async () => {
    const pending = command({ type: 'search', query: 'alpha' });
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith('companion-request'));
    const requests = (await (await fetch(`${base}/companion/requests`)).json()) as Array<{
      id: number;
      command: unknown;
    }>;
    expect(requests).toHaveLength(1);
    expect(requests[0].command).toEqual({ type: 'search', query: 'alpha' });
    const replied = await fetch(`${base}/companion/requests/${requests[0].id}`, {
      method: 'POST',
      body: JSON.stringify({ ok: true, results: { channels: [] } }),
    });
    expect(await replied.json()).toEqual({ delivered: true, id: requests[0].id });
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, results: { channels: [] } });
  });

  it('drops a command the phone gave up on, so the TV never runs it', async () => {
    const controller = new AbortController();
    const pending = command({ type: 'key', action: 'up' }, token, controller.signal).catch(() => null);
    await vi.waitFor(() => expect(bridge.pendingCount()).toBe(1));
    controller.abort();
    await pending;
    await vi.waitFor(() => expect(bridge.pendingCount()).toBe(0));
    expect(await (await fetch(`${base}/companion/requests`)).json()).toEqual([]);
  });

  it('rejects a command without the setup token or with an unknown type', async () => {
    expect((await command({ type: 'key', action: 'up' }, 'wrong')).status).toBe(403);
    expect((await command({ type: 'eval' })).status).toBe(400);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('long-polls the TV state until it changes', async () => {
    const first = (await (await fetch(`${base}/companion/state?token=${token}`)).json()) as {
      version: number;
    };
    const held = fetch(`${base}/companion/state?token=${token}&since=${first.version}`);
    const published = await fetch(`${base}/companion/state`, {
      method: 'PUT',
      body: JSON.stringify({ section: 'live' }),
    });
    expect(published.status).toBe(200);
    expect(await (await held).json()).toEqual({ version: first.version + 1, state: { section: 'live' } });
    expect((await fetch(`${base}/companion/state?token=wrong`)).status).toBe(403);
  });

  it('changes the volume in the service without waking the TV app', async () => {
    const res = await command({ type: 'volume', action: 'up' });
    expect(await res.json()).toEqual({ ok: true, volume: volumeStatus });
    expect(volume.apply).toHaveBeenCalledWith('up', expect.any(Function));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('hands a volume press to the TV app when the service cannot reach the audio service', async () => {
    volume.apply.mockImplementationOnce((_action, done) => done({ available: false, volume: null, muted: null } as never));
    const pending = command({ type: 'volume', action: 'mute' });
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith('companion-request'));
    const [request] = (await (await fetch(`${base}/companion/requests`)).json()) as Array<{ id: number; command: unknown }>;
    expect(request.command).toEqual({ type: 'volume', action: 'mute' });
    await fetch(`${base}/companion/requests/${request.id}`, {
      method: 'POST',
      body: JSON.stringify({ ok: true, volume: { available: true, volume: 3, muted: true } }),
    });
    expect(await (await pending).json()).toEqual({ ok: true, volume: { available: true, volume: 3, muted: true } });
  });

  it('does not hand the TV a volume press the phone gave up on while the service tried it', async () => {
    let finish: (s: typeof volumeStatus) => void = () => undefined;
    volume.apply.mockImplementationOnce((_action, done) => { finish = done; });
    const controller = new AbortController();
    const pending = command({ type: 'volume', action: 'up' }, token, controller.signal).catch(() => null);
    await vi.waitFor(() => expect(volume.apply).toHaveBeenCalled());
    controller.abort();
    await pending;
    await new Promise(resolve => setTimeout(resolve, 50));
    finish({ available: false, volume: null, muted: null } as never);
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(onChange).not.toHaveBeenCalledWith('companion-request');
    expect(bridge.pendingCount()).toBe(0);
  });

  it('tells the TV whether a phone still waits on a command it took', async () => {
    const pending = command({ type: 'search', query: 'news' });
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledWith('companion-request'));
    const [request] = (await (await fetch(`${base}/companion/requests`)).json()) as Array<{ id: number }>;
    expect((await fetch(`${base}/companion/requests/${request.id}`)).status).toBe(200);
    await fetch(`${base}/companion/requests/${request.id}`, { method: 'POST', body: JSON.stringify({ ok: true }) });
    await pending;
    expect((await fetch(`${base}/companion/requests/${request.id}`)).status).toBe(404);
  });

  it('rejects an unknown volume action', async () => {
    expect((await command({ type: 'volume', action: 'max' })).status).toBe(400);
  });
});

describe('closing the server', () => {
  it('ends a phone connection that is still waiting, so nothing reaches it after stop', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lan-close-'));
    const { server: closing, port } = await startServer(0, dir);
    const info = await (await fetch(`http://127.0.0.1:${String(port)}/info`)).json() as { setupUrl: string };
    const token = /token=([a-f0-9]+)/.exec(info.setupUrl)![1];
    // A long-poll for the TV's state holds its request open, as an open
    // phone page does; Node's own close() leaves such a socket alone.
    const socket = net.connect(port, '127.0.0.1');
    await new Promise<void>(resolve => socket.once('connect', () => resolve()));
    socket.write(`GET /companion/state?token=${token}&since=0 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
    await new Promise(resolve => setTimeout(resolve, 50));
    const ended = new Promise<boolean>((resolve) => {
      socket.once('close', () => resolve(true));
      setTimeout(() => resolve(false), 500);
    });
    closing.close();
    expect(await ended).toBe(true);
    socket.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
