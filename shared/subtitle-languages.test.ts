import { describe, expect, it } from 'vitest';
import {
  AUDIO_PRESETS, findAudioLanguage, findSubtitleLanguage, searchAudioLanguages, searchSubtitleLanguages, SUBTITLE_PRESETS,
} from './subtitle-languages';

describe('language lists', () => {
  it('offers Chinese scripts for subtitles and spoken Chinese for audio', () => {
    const codes = (list: Array<{ code: string }>) => list.map(language => language.code);
    expect(codes(SUBTITLE_PRESETS)).toEqual(expect.arrayContaining(['zh-CN', 'zh-TW']));
    expect(codes(AUDIO_PRESETS)).toEqual(expect.arrayContaining(['zh', 'yue']));
    expect(codes(AUDIO_PRESETS)).not.toEqual(expect.arrayContaining(['zh-CN']));
    expect(codes(AUDIO_PRESETS)).not.toContain('zh-TW');
    expect(findAudioLanguage('zh-CN')).toBeUndefined();
    expect(findAudioLanguage('zh')?.english).toBe('Mandarin');
    expect(findSubtitleLanguage('zh')).toBeUndefined();
  });

  it('leaves each list\'s presets out of its search', () => {
    expect(searchAudioLanguages('Cantonese')).toEqual([]);
    expect(searchSubtitleLanguages('Cantonese').map(language => language.code)).toEqual(['yue']);
    expect(searchAudioLanguages('Chinese')).toEqual([]);
    expect(searchAudioLanguages('Dutch').map(language => language.code)).toEqual(['nl']);
  });
});
