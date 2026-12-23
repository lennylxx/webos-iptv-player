import { describe, expect, it, vi } from 'vitest';
import type { PlaylistEntry } from '../types';
import type { StalkerCatalogReply } from '../../shared/stalker';
import type { StalkerChannel } from '../../shared/stalker-protocol';
import type { StalkerClient } from './stalker-client';
import { STALKER_CMD_ATTRIBUTE, loadStalkerCatalog, stalkerParsedPlaylist } from './stalker-playlist';

const MAC = '00:1A:79:00:00:01';
const PORTAL = 'http://portal.example:8080/c';
const SOURCE: PlaylistEntry = { id: 'pl1', name: 'Portal', url: PORTAL, source: 'stalker', stalker: { mac: MAC } };

function channel(overrides: Partial<StalkerChannel> = {}): StalkerChannel {
  return {
    id: '10', name: 'One', number: 1, logo: '', genreId: '1', cmd: 'ffmpeg http://localhost/ch/10',
    epgId: '', archive: false, archiveDays: 0, ...overrides,
  };
}

function catalog(channels: StalkerChannel[]): StalkerCatalogReply {
  return { returnValue: true, genres: [{ id: '1', title: 'News' }], channels: channels };
}

function clientReturning(result: Awaited<ReturnType<StalkerClient['catalog']>>): StalkerClient {
  return { catalog: vi.fn(async () => result), link: vi.fn(), epg: vi.fn() };
}

describe('stalkerParsedPlaylist', () => {
  it('gives each channel a fixed address, its genre as group, and keeps the cmd', () => {
    const parsed = stalkerParsedPlaylist(SOURCE, catalog([channel(), channel({ id: '11', name: 'Two', genreId: '9', number: 0 })]), 'Other');
    expect(parsed.channels.map(c => c.url)).toEqual(['stalker://pl1/10', 'stalker://pl1/11']);
    expect(parsed.channels.map(c => c.group)).toEqual(['News', 'Other']);
    expect(parsed.groups).toEqual(['News', 'Other']);
    expect(parsed.channels[0].sourceAttributes).toEqual({ [STALKER_CMD_ATTRIBUTE]: 'ffmpeg http://localhost/ch/10' });
    expect(parsed.channels[0].channelNumber).toBe(1);
    expect('channelNumber' in parsed.channels[1]).toBe(false);
    expect(parsed.channels[0].playlistIds).toEqual([]);
  });

  it('keeps the address the same when the portal changes the cmd', () => {
    const first = stalkerParsedPlaylist(SOURCE, catalog([channel({ cmd: 'ffmpeg http://h/play?token=a' })]), 'Other');
    const second = stalkerParsedPlaylist(SOURCE, catalog([channel({ cmd: 'ffmpeg http://h/play?token=b' })]), 'Other');
    expect(first.channels[0].url).toBe(second.channels[0].url);
  });

  it('uses the portal guide id as the channel id when it has one', () => {
    const parsed = stalkerParsedPlaylist(SOURCE, catalog([channel({ epgId: 'one.tv' }), channel({ id: '11' })]), 'Other');
    expect(parsed.channels.map(c => c.id)).toEqual(['one.tv', '11']);
  });

  it('keeps an absolute or root-relative logo and leaves a bare file name out', () => {
    const parsed = stalkerParsedPlaylist(SOURCE, catalog([
      channel({ id: '1', logo: 'http://img.example/1.png' }),
      channel({ id: '2', logo: '/stalker_portal/misc/logos/2.png' }),
      channel({ id: '3', logo: '3.png' }),
    ]), 'Other');
    expect(parsed.channels.map(c => c.logo)).toEqual([
      'http://img.example/1.png',
      'http://portal.example:8080/stalker_portal/misc/logos/2.png',
      '',
    ]);
  });

  it('answers an empty playlist for an empty catalog', () => {
    const parsed = stalkerParsedPlaylist(SOURCE, catalog([]), 'Other');
    expect(parsed.channels).toEqual([]);
    expect(parsed.groups).toEqual([]);
  });
});

describe('loadStalkerCatalog', () => {
  it('asks the portal with the source address and MAC', async () => {
    const client = clientReturning({ ok: true, value: catalog([channel()]) });
    const parsed = await loadStalkerCatalog(SOURCE, 'Other', client);
    expect(parsed.channels).toHaveLength(1);
    expect(client.catalog).toHaveBeenCalledWith({ portalUrl: PORTAL, mac: MAC });
  });

  it('fails with the reason only, never the portal or MAC', async () => {
    const client = clientReturning({ ok: false, reason: 'auth', text: 'refused' });
    const error = await loadStalkerCatalog(SOURCE, 'Other', client).then(() => null, (e: Error) => e);
    expect(error?.message).toBe('Stalker portal request failed: auth');
    expect(error?.message).not.toContain('portal.example');
    expect(error?.message).not.toContain(MAC);
  });

  it('fails for a source without a MAC', async () => {
    const client = clientReturning({ ok: true, value: catalog([]) });
    const source: PlaylistEntry = { id: 'pl1', name: 'Portal', url: PORTAL, source: 'stalker' };
    await expect(loadStalkerCatalog(source, 'Other', client)).rejects.toThrow('no MAC');
    expect(client.catalog).not.toHaveBeenCalled();
  });
});
