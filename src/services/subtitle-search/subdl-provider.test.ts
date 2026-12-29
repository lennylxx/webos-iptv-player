import { describe, it, expect, vi, beforeEach } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { createSubdlProvider } from './subdl-provider';
import { MAX_ASS_BYTES } from '../../utils/fetch-helper';

const provider = createSubdlProvider(() => 'k1');

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}
function zipResponse(bytes: Uint8Array): Response {
  return new Response(bytes as Uint8Array<ArrayBuffer>, { status: 200 });
}

beforeEach(() => { vi.restoreAllMocks(); });

describe('subdl provider', () => {
  it('distinguishes region and script suffixes from bilingual pairs', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
      subtitles: ['BR_PT', 'ZH_BG', 'FR_CA', 'SR_CYRL', 'EN_DE', 'TUR'].map(language => ({ language, url: '/a' })),
    }));
    const rows = await provider.search({ type: 'movie', title: 'Alpha' });
    expect(rows.map(row => row.language)).toEqual(['pt-BR', 'zh-TW', 'fr-CA', 'sr-Cyrl', 'en', 'tr']);
    expect(rows[4].languages).toEqual(['en', 'de']);
  });

  it('is not configured without a key', () => {
    expect(createSubdlProvider(() => '').isConfigured()).toBe(false);
    expect(provider.isConfigured()).toBe(true);
  });

  it('builds a movie search by tmdb id and parses results', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
      status: true,
      subtitles: [
        { release_name: 'Rel A', name: 'a.srt', language: 'EN', url: '/subtitle/1-2.zip', hi: false },
        { release_name: 'Rel B', name: 'b.ass', language: 'ZH', url: '/subtitle/3-4.zip', hi: true },
      ],
    }));
    const out = await provider.search({ type: 'movie', title: 'Alpha', tmdbId: '27205', year: 2010 });
    const url = String(spy.mock.calls[0][0]);
    expect(url).toContain('api_key=k1');
    expect(url).toContain('tmdb_id=27205');
    expect(url).toContain('type=movie');
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ providerId: 'subdl', language: 'en', releaseName: 'Rel A', format: 'srt', id: '/subtitle/1-2.zip' });
    expect(out[1]).toMatchObject({ language: 'zh', format: 'ass', hearingImpaired: true });
  });

  it('sends season/episode for episodes', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({ status: true, subtitles: [] }));
    await provider.search({ type: 'episode', title: 'Bravo', season: 2, episode: 5 });
    const url = String(spy.mock.calls[0][0]);
    expect(url).toContain('type=tv');
    expect(url).toContain('season_number=2');
    expect(url).toContain('episode_number=5');
    expect(url).toContain('film_name=Bravo');
  });

  it('downloads a zip and returns the subtitle text', async () => {
    const zip = zipSync({ 'x.srt': strToU8('WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\nhi\n') });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(zipResponse(zip));
    const text = await provider.download({
      providerId: 'subdl', id: '/subtitle/1-2.zip', language: 'EN', releaseName: 'r',
      fileName: 'x.srt', format: 'srt', hearingImpaired: false, downloads: 0,
    });
    expect(text.text).toContain('hi');
    expect(text.format).toBe('srt');
  });

  it('gives the zip room for an ASS file with fonts, and no more', async () => {
    const zip = zipSync({ 'x.ass': strToU8('[Script Info]') }) as Uint8Array<ArrayBuffer>;
    const download = (length: number) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(zip, { headers: { 'content-length': String(length) } }));
      return provider.download({
        providerId: 'subdl', id: '/subtitle/1-2.zip', language: 'EN', releaseName: 'r',
        fileName: 'x.srt', format: 'srt', hearingImpaired: false, downloads: 0,
      });
    };
    await expect(download(MAX_ASS_BYTES)).resolves.toEqual({ text: '[Script Info]', format: 'ass' });
    await expect(download(MAX_ASS_BYTES + 1)).rejects.toMatchObject({ code: 'too_large' });
  });
});
