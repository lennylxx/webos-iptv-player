import { afterEach, describe, expect, it, vi } from 'vitest';
import { STALKER_METHOD } from '../../shared/stalker';
import { STALKER_REQUEST_TIMEOUT_MS, createStalkerClient } from './stalker-client';
import type { LunaRequestHandle, LunaRequestOptions, LunaResponse } from './luna';

const CREDENTIALS = { portalUrl: 'http://portal.example/c/', mac: '00:1A:79:00:00:01' };

interface Call {
  uri: string;
  options: LunaRequestOptions;
  cancel: ReturnType<typeof vi.fn>;
}

// A Luna request that records the call and answers as `answer` says, if at all.
function fakeLuna(answer?: (options: LunaRequestOptions) => void) {
  const calls: Call[] = [];
  const request = (uri: string, options: LunaRequestOptions = {}): LunaRequestHandle => {
    const cancel = vi.fn();
    calls.push({ uri: uri, options: options, cancel: cancel });
    if (answer) answer(options);
    return { cancel: cancel };
  };
  return { calls: calls, request: request };
}

function succeed(response: LunaResponse) {
  return (options: LunaRequestOptions): void => { if (options.onSuccess) options.onSuccess(response); };
}

function fail(response: LunaResponse) {
  return (options: LunaRequestOptions): void => { if (options.onFailure) options.onFailure(response); };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createStalkerClient', () => {
  it('sends the catalog request to the bundled service and returns its reply', async () => {
    const reply = { returnValue: true, genres: [], channels: [] };
    const luna = fakeLuna(succeed(reply));
    const result = await createStalkerClient(luna.request).catalog(CREDENTIALS);
    expect(result).toEqual({ ok: true, value: reply });
    expect(luna.calls[0].uri).toMatch(/^luna:\/\//);
    expect(luna.calls[0].options.method).toBe(STALKER_METHOD);
    expect(luna.calls[0].options.parameters).toEqual({ ...CREDENTIALS, op: 'catalog' });
  });

  it('sends the cmd for a link and the channel id and size for an epg', async () => {
    const luna = fakeLuna(succeed({ returnValue: true }));
    const client = createStalkerClient(luna.request);
    await client.link(CREDENTIALS, 'ffmpeg http://localhost/ch/10');
    await client.epg(CREDENTIALS, '10', 5);
    expect(luna.calls[0].options.parameters).toMatchObject({ op: 'link', cmd: 'ffmpeg http://localhost/ch/10' });
    expect(luna.calls[1].options.parameters).toMatchObject({ op: 'epg', channelId: '10', size: 5 });
  });

  it("reports the service's own error code as the reason", async () => {
    const luna = fakeLuna(fail({ returnValue: false, errorCode: 'auth' as unknown as number, errorText: 'refused' }));
    const result = await createStalkerClient(luna.request).catalog(CREDENTIALS);
    expect(result).toEqual({ ok: false, reason: 'auth', text: 'refused' });
  });

  it("reports a bus failure, with a numeric code, as 'unavailable'", async () => {
    const luna = fakeLuna(fail({ returnValue: false, errorCode: -1, errorText: 'PalmServiceBridge unavailable' }));
    const result = await createStalkerClient(luna.request).catalog(CREDENTIALS);
    expect(result).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it("answers 'timeout' and cancels the request when the service never answers", async () => {
    vi.useFakeTimers();
    const luna = fakeLuna();
    const pending = createStalkerClient(luna.request).catalog(CREDENTIALS);
    vi.advanceTimersByTime(STALKER_REQUEST_TIMEOUT_MS + 1);
    expect(await pending).toMatchObject({ ok: false, reason: 'timeout' });
    expect(luna.calls[0].cancel).toHaveBeenCalled();
  });

  it('settles once when a request answers synchronously', async () => {
    const luna = fakeLuna((options) => {
      if (options.onFailure) options.onFailure({ returnValue: false, errorCode: -1, errorText: 'x' });
      if (options.onSuccess) options.onSuccess({ returnValue: true });
    });
    const result = await createStalkerClient(luna.request).catalog(CREDENTIALS);
    expect(result.ok).toBe(false);
  });
});
