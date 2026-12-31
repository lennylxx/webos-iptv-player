// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { Tx3gStyles, tx3gText } from './tx3g-styles';
import { embeddedCue } from './observed-subtitles';

it.each([[0, 2], [2, 4]])('keeps one CRLF at the style boundary [%i, %i) without shifting later text', (from, to) => {
  const style = { face: 1, size: 24, rgba: 0xffffffff };
  const cue = embeddedCue({ number: 1, mp4Codec: 'tx3g', language: '', name: '', isDefault: false, isForced: false }, {
    track: 1, offset: 1, start: 1, end: 2, text: 'A\r\nBC',
    styles: [{ ...style, from, to }, { ...style, face: 2, from: 4, to: 5 }],
  });
  expect(cue.text.replace(/<[^>]*>/g, '')).toBe('A\nBC');
  expect(cue.text).toContain('<i>C</i>');
});

it('escapes literal tags and restores the default face after a plain override', () => {
  const base = { face: 1, size: 24, rgba: 0xffffffff };
  expect(tx3gText('<i>A&B', base, [
    { ...base, face: 0, from: 3, to: 4 },
    { ...base, face: 2, from: 1, to: 5 },
    { ...base, face: 4, from: 5, to: 12 },
  ])).toBe('<b>&lt;i&gt;</b>A<b>&amp;B</b>');
});

it('deduplicates bounded color rules and clears them when the track closes', () => {
  const limit = vi.fn();
  const styles = new Tx3gStyles(limit);
  const text = tx3gText('Alpha', { face: 0, size: 24, rgba: 0xff000080 });
  styles.add(text);
  styles.add(text + '<c.tx-ff000080-999>Bad</c>');
  const sheet = document.head.querySelector('style')!;
  expect(sheet.textContent?.match(/::cue\(/g)).toHaveLength(1);
  expect(sheet.textContent).toContain('rgba(255,0,0,0.50');
  styles.add(Array.from({ length: 200 }, (_, i) =>
    tx3gText('Alpha', { face: 0, size: 24, rgba: i + 1 })).join(''));
  expect(sheet.textContent?.match(/::cue\(/g)).toHaveLength(128);
  expect(limit).toHaveBeenCalledOnce();
  styles.clear();
  expect(document.head.contains(sheet)).toBe(false);
});
