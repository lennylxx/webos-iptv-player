import { afterEach, describe, expect, it } from 'vitest';
import { isWebOS26OrLater, isWebOS4, isWebOSBefore6, webOSRelease } from './platform';

const original = Object.getOwnPropertyDescriptor(navigator, 'userAgent');

function setChromium(version: number | null, webOS = true): void {
  const engine = version === null ? '' : ` Chrome/${String(version)}.0.0.0`;
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: `Mozilla/5.0 (${webOS ? 'Web0S; ' : ''}Linux)${engine} Safari/537.36`,
  });
}

describe('webOSRelease', () => {
  afterEach(() => {
    if (original) Object.defineProperty(navigator, 'userAgent', original);
  });

  it.each([
    [53, 4], [67, 4], [68, 5], [79, 6], [87, 22], [120, 25], [131, 25], [132, 26], [150, 26], [38, 4],
  ])('maps Chromium %i to webOS %i', (chromium, release) => {
    setChromium(chromium);
    expect(webOSRelease()).toBe(release);
  });

  it('is 0 off webOS or without a Chromium version', () => {
    setChromium(132, false);
    expect(webOSRelease()).toBe(0);
    setChromium(null);
    expect(webOSRelease()).toBe(0);
  });

  it('keeps the release checks on their boundaries', () => {
    setChromium(68);
    expect([isWebOS4(), isWebOSBefore6(), isWebOS26OrLater()]).toEqual([false, true, false]);
    setChromium(79);
    expect(isWebOSBefore6()).toBe(false);
    setChromium(132);
    expect(isWebOS26OrLater()).toBe(true);
  });
});
