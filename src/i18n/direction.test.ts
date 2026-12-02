// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { applyDirection, flipForRtl, isRtlLayout, readingX } from './direction';
import { DEFAULT_LOCALE, setLocale } from './index';
import { joinTimeRange } from '../utils/time';

function stylesheets(): string[] {
  return Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
    .map(link => link.getAttribute('href') || '');
}

describe('UI direction', () => {
  afterEach(() => {
    applyDirection(false);
    document.head.innerHTML = '';
    setLocale(DEFAULT_LOCALE);
  });

  it('follows the locale: Hebrew is right to left', () => {
    setLocale('he');
    expect(document.documentElement.dir).toBe('rtl');
    expect(isRtlLayout()).toBe(true);
    setLocale('de');
    expect(document.documentElement.dir).toBe('ltr');
    expect(isRtlLayout()).toBe(false);
  });

  it('links the mirrored stylesheets beside the originals until they load', () => {
    document.head.innerHTML = '<link rel="stylesheet" href="css/main.css"><link rel="stylesheet" href="css/epg.css">'
      + '<link rel="stylesheet" href="https://host/a.css">';
    applyDirection(true);
    expect(stylesheets()).toEqual(['css/main.css', 'css-rtl/main.css', 'css/epg.css', 'css-rtl/epg.css', 'https://host/a.css']);
    for (const link of Array.from(document.querySelectorAll('link[href^="css-rtl/"]'))) {
      link.dispatchEvent(new Event('load'));
    }
    expect(stylesheets()).toEqual(['css-rtl/main.css', 'css-rtl/epg.css', 'https://host/a.css']);

    applyDirection(false);
    document.querySelector('link[href="css/main.css"]')!.dispatchEvent(new Event('load'));
    document.querySelector('link[href="css/epg.css"]')!.dispatchEvent(new Event('error'));
    // A sheet that fails to load leaves the one it was replacing in place.
    expect(stylesheets()).toEqual(['css/main.css', 'css-rtl/epg.css', 'https://host/a.css']);
  });

  it('swaps Left and Right only right to left', () => {
    expect(flipForRtl('left')).toBe('left');
    applyDirection(true);
    expect(flipForRtl('left')).toBe('right');
    expect(flipForRtl('right')).toBe('left');
    expect(flipForRtl('up')).toBe('up');
  });

  it('measures pointer positions from the edge reading starts at', () => {
    expect(readingX(20, 1920)).toBe(20);
    expect(readingX(1900, 1920)).toBe(1900);
    applyDirection(true);
    expect(readingX(1900, 1920)).toBe(20);
    expect(readingX(20, 1920)).toBe(1900);
  });

  it('keeps a time range in left-to-right order inside right-to-left text', () => {
    expect(joinTimeRange('20:00', '21:00', ' - ')).toBe('20:00 - 21:00');
    applyDirection(true);
    expect(joinTimeRange('20:00', '21:00', ' - ')).toBe('20:00‎ - ‎21:00');
  });
});
