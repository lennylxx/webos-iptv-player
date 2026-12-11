import { describe, expect, it, vi } from 'vitest';
import type { Channel, PlaylistEntry } from '../types';
import type { StalkerLinkReply } from '../../shared/stalker';
import { channelKey } from '../utils/channel';
import { stableStreamUrl } from '../utils/channel-identity';
import { expandLiveUrl } from '../utils/catchup-url';
import { isMovieFileUrl } from '../utils/url';
import { stalkerChannelUrl } from '../utils/stalker-url';
import { STALKER_CMD_ATTRIBUTE } from './stalker-playlist';
import { resolveStalkerLink } from './stalker-playback';
import type { StalkerClient, StalkerResult } from './stalker-client';

const MAC = '00:1A:79:00:00:01';
const ADDRESS = stalkerChannelUrl('plk2', '10');
const LINK = 'http://cdn.example/play/xyz.ts?t=1';

const ACCOUNT: PlaylistEntry = {
  id: 'plk2',
  name: 'Portal',
  url: 'http://portal.example/c/',
  source: 'stalker',
  stalker: { mac: MAC },
};

function channel(url: string, cmd?: string): Channel {
  return {
    id: '10',
    name: 'One',
    logo: '',
    group: 'News',
    url,
    extras: null,
    ...(cmd === undefined ? {} : { sourceAttributes: { [STALKER_CMD_ATTRIBUTE]: cmd } }),
    playlistIds: [],
    catchup: '',
    catchupSource: '',
    catchupDays: 0,
  };
}

function fakeClient(result: StalkerResult<StalkerLinkReply>) {
  const link = vi.fn(() => Promise.resolve(result));
  return { client: { catalog: vi.fn(), link, epg: vi.fn() } as unknown as StalkerClient, link };
}

const OK: StalkerResult<StalkerLinkReply> = { ok: true, value: { returnValue: true, url: LINK } };

describe('resolveStalkerLink', () => {
  it('asks the portal for a link with the account and the channel cmd', async () => {
    const { client, link } = fakeClient(OK);
    const outcome = await resolveStalkerLink(channel(ADDRESS, 'ffmpeg http://localhost/ch/10'), ADDRESS, [ACCOUNT], client);
    expect(outcome).toEqual({ ok: true, url: LINK });
    expect(link).toHaveBeenCalledWith({ portalUrl: ACCOUNT.url, mac: MAC }, 'ffmpeg http://localhost/ch/10');
  });

  it('fails for good, without asking, when the channel has no cmd', async () => {
    const { client, link } = fakeClient(OK);
    expect(await resolveStalkerLink(channel(ADDRESS), ADDRESS, [ACCOUNT], client))
      .toEqual({ ok: false, reason: 'no_cmd', permanent: true });
    expect(await resolveStalkerLink(null, ADDRESS, [ACCOUNT], client))
      .toEqual({ ok: false, reason: 'no_cmd', permanent: true });
    expect(link).not.toHaveBeenCalled();
  });

  it('does not use another channel\'s cmd', async () => {
    const { client, link } = fakeClient(OK);
    const other = channel(stalkerChannelUrl('plk2', '11'), 'ffmpeg http://localhost/ch/11');
    expect(await resolveStalkerLink(other, ADDRESS, [ACCOUNT], client)).toMatchObject({ ok: false, reason: 'no_cmd' });
    expect(link).not.toHaveBeenCalled();
  });

  it('fails for good when the account is gone or is not a Stalker one', async () => {
    const { client, link } = fakeClient(OK);
    const cmd = 'ffmpeg http://localhost/ch/10';
    expect(await resolveStalkerLink(channel(ADDRESS, cmd), ADDRESS, [], client))
      .toEqual({ ok: false, reason: 'no_account', permanent: true });
    expect(await resolveStalkerLink(channel(ADDRESS, cmd), ADDRESS, [{ ...ACCOUNT, source: 'url' }], client))
      .toMatchObject({ ok: false, reason: 'no_account' });
    expect(link).not.toHaveBeenCalled();
  });

  it('rejects an address that is not a Stalker channel', async () => {
    const { client } = fakeClient(OK);
    expect(await resolveStalkerLink(null, 'http://host/live/1.ts', [ACCOUNT], client))
      .toEqual({ ok: false, reason: 'bad_address', permanent: true });
  });

  it('tells a failure worth retrying from one that is not', async () => {
    const cmd = 'ffmpeg http://localhost/ch/10';
    const reasons: Array<[string, boolean]> = [
      ['timeout', false],
      ['network', false],
      ['unavailable', false],
      ['auth', false],
      ['https_unsupported', true],
      ['bad_mac', true],
      ['no_link', true],
    ];
    for (const [reason, permanent] of reasons) {
      const { client } = fakeClient({ ok: false, reason, text: '' });
      expect(await resolveStalkerLink(channel(ADDRESS, cmd), ADDRESS, [ACCOUNT], client), reason)
        .toEqual({ ok: false, reason, permanent });
    }
  });
});

describe('a Stalker address in the app\'s URL helpers', () => {
  it('passes through them unchanged', () => {
    expect(expandLiveUrl(ADDRESS, 1700000000)).toBe(ADDRESS);
    expect(stableStreamUrl(ADDRESS)).toBe(ADDRESS);
    expect(isMovieFileUrl(ADDRESS)).toBe(false);
  });

  it('keys a channel by its address, not by its cmd', () => {
    const before = channel(ADDRESS, 'ffmpeg http://h/a?token=1');
    const after = channel(ADDRESS, 'ffmpeg http://h/a?token=2');
    expect(channelKey(after)).toBe(channelKey(before));
    expect(channelKey(channel(stalkerChannelUrl('plk2', '11'), 'x'))).not.toBe(channelKey(before));
    expect(channelKey(channel(stalkerChannelUrl('plother', '10'), 'x'))).not.toBe(channelKey(before));
  });
});
