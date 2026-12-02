import { describe, expect, it, vi } from 'vitest';

const encode = vi.hoisted(() => vi.fn());
vi.mock('qrcode-generator', async (importOriginal) => {
  const real = (await importOriginal<{ default: (...args: unknown[]) => unknown }>()).default;
  return { default: (...args: unknown[]) => { encode(); return real(...args); } };
});

import { qrDataUrl } from './qr';

describe('qrDataUrl', () => {
  it('draws the same address once and a new one again', () => {
    const first = qrDataUrl('http://192.0.2.10:16888/?token=t1');
    expect(qrDataUrl('http://192.0.2.10:16888/?token=t1')).toBe(first);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(qrDataUrl('http://192.0.2.10:16888/?token=t2')).not.toBe(first);
    expect(encode).toHaveBeenCalledTimes(2);
  });
});
