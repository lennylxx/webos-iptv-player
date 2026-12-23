import { describe, expect, it } from 'vitest';
import { createStalkerClient } from './stalker-client';
import type { LunaRequestHandle, LunaRequestOptions, LunaResponse } from './luna';

const CREDENTIALS = { portalUrl: 'http://portal.example/c/', mac: '00:1A:79:00:00:01' };

function channels(ids: string[]) {
  return ids.map(id => ({
    id, name: 'Ch ' + id, number: 0, logo: '', genreId: '1', cmd: 'cmd' + id, epgId: '', archive: false, archiveDays: 0,
  }));
}

function page(ids: string[], nextOffset: number | null, genres: Array<{ id: string; title: string }> = []): LunaResponse {
  return { returnValue: true, genres, channels: channels(ids), total: 5, nextOffset } as unknown as LunaResponse;
}

// Answers each request with the next reply; a failure carries the service's own string code.
function fakeLuna(replies: Array<LunaResponse | { fail: string }>) {
  const offsets: Array<unknown> = [];
  const request = (_uri: string, options: LunaRequestOptions = {}): LunaRequestHandle => {
    offsets.push((options.parameters as { offset?: number }).offset);
    const reply = replies.shift();
    if (reply && 'fail' in reply) {
      if (options.onFailure) options.onFailure({ returnValue: false, errorCode: reply.fail as unknown as number, errorText: 'x' });
    } else if (reply && options.onSuccess) {
      options.onSuccess(reply);
    }
    return { cancel: () => undefined };
  };
  return { offsets: offsets, request: request };
}

describe('catalog in pages', () => {
  it('joins the pages in order, taking the genres from the first', async () => {
    const luna = fakeLuna([
      page(['1', '2'], 2, [{ id: '1', title: 'News' }]),
      page(['3', '4'], 4),
      page(['5'], null),
    ]);
    const result = await createStalkerClient(luna.request).catalog(CREDENTIALS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.channels.map(c => c.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(result.value.genres).toEqual([{ id: '1', title: 'News' }]);
    expect(luna.offsets).toEqual([undefined, 2, 4]);
  });

  it('stops at the first page that fails and reports why', async () => {
    const luna = fakeLuna([page(['1', '2'], 2), { fail: 'stale' }]);
    const result = await createStalkerClient(luna.request).catalog(CREDENTIALS);
    expect(result).toMatchObject({ ok: false, reason: 'stale' });
  });

  it('does not loop on a next offset that does not advance', async () => {
    const luna = fakeLuna([page(['1'], 0), page(['2'], 0)]);
    const result = await createStalkerClient(luna.request).catalog(CREDENTIALS);
    expect(result.ok).toBe(true);
    expect(luna.offsets).toHaveLength(1);
  });

  it('asks for a short list once', async () => {
    const luna = fakeLuna([page(['1'], null)]);
    const result = await createStalkerClient(luna.request).catalog(CREDENTIALS);
    expect(result.ok && result.value.channels.length).toBe(1);
    expect(luna.offsets).toEqual([undefined]);
  });
});
