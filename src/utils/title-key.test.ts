import { describe, expect, it } from 'vitest';
import { isTitleKeySeparator, titleKey, titleKeyHashes } from './title-key';

describe('titleKeyHashes', () => {
  it('hashes a title as its key, so the page and the worker meet', () => {
    for (const title of ['  Alpha:  SPORTS! ', 'alpha - sports', 'Café «Live»', 'Cafe', '…', 'Ünïcode—Title (2020)', 'x\u00a0y']) {
      expect(titleKeyHashes(title)).toEqual(titleKeyHashes(titleKey(title)));
    }
    expect(titleKeyHashes('Cafe')).not.toEqual(titleKeyHashes('Café'));
    expect(titleKeyHashes(' -- ')).toEqual([0, 0]);
  });

  it('tells apart keys whose first hash collides', () => {
    const [left, right] = [titleKeyHashes('show 1b8gur1'), titleKeyHashes('show 1b6osdk')];
    expect(left[0]).toBe(right[0]);
    expect(left[1]).not.toBe(right[1]);
  });

  it('looks up the very separators the key folds, in every code unit', () => {
    const wrong: number[] = [];
    for (let code = 0; code < 0x10000; code++) {
      if (isTitleKeySeparator(code) !== (titleKey(String.fromCharCode(code)) === '')) wrong.push(code);
    }
    expect(wrong).toEqual([]);
  });
});
