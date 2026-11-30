import { describe, expect, it, vi } from 'vitest';
import { anonymousLunaCall } from './palmbus';

describe('anonymousLunaCall', () => {
  it('reuses one anonymous handle and parses each reply', () => {
    const handles: string[] = [];
    const calls: [string, string][] = [];
    class Handle {
      constructor(name: string) { handles.push(name); }
      call(uri: string, payload: string) {
        calls.push([uri, payload]);
        return {
          addListener: (_event: string, listener: (m: { payload(): string }) => void) =>
            listener({ payload: () => '{"returnValue":true}' }),
          cancel: () => {},
        };
      }
    }
    const call = anonymousLunaCall({ Handle })!;
    const done = vi.fn();
    call('luna://a/b', { x: 1 }, done);
    expect(typeof call('luna://a/b', { x: 2 }, done)).toBe('function');

    expect(handles).toEqual(['']);
    expect(calls).toEqual([['luna://a/b', '{"x":1}'], ['luna://a/b', '{"x":2}']]);
    expect(done).toHaveBeenCalledWith({ returnValue: true });
  });

  it('builds a new handle after a call fails to set up', () => {
    const handles: number[] = [];
    let calls = 0;
    class Handle {
      constructor() { handles.push(handles.length); }
      call() {
        if (++calls === 1) throw new Error('bus gone');
        return {
          addListener: (_event: string, listener: (m: { payload(): string }) => void) =>
            listener({ payload: () => '{"returnValue":true}' }),
          cancel: () => {},
        };
      }
    }
    const call = anonymousLunaCall({ Handle })!;
    const done = vi.fn();
    call('luna://a/b', {}, done);
    call('luna://a/b', {}, done);

    expect(done.mock.calls).toEqual([
      [{ returnValue: false, errorCode: 'bus_error', errorText: 'bus gone' }],
      [{ returnValue: true }],
    ]);
    expect(handles).toHaveLength(2);
  });

  it('reports a malformed reply as bus_error and builds a new handle', () => {
    let handles = 0;
    const cancel = vi.fn();
    class Handle {
      constructor() { handles++; }
      call() {
        const body = handles === 1 ? 'not json' : '{"returnValue":true}';
        return {
          addListener: (_event: string, listener: (m: { payload(): string }) => void) =>
            listener({ payload: () => body }),
          cancel,
        };
      }
    }
    const call = anonymousLunaCall({ Handle })!;
    const done = vi.fn();
    call('luna://a/b', {}, done);
    expect(cancel).toHaveBeenCalledTimes(1);
    call('luna://a/b', {}, done);

    expect(done.mock.calls).toEqual([
      [{ returnValue: false, errorCode: 'bus_error', errorText: 'Invalid Luna response' }],
      [{ returnValue: true }],
    ]);
    expect(handles).toBe(2);
  });


  it('builds a new handle after a request was canceled unanswered', () => {
    let handles = 0;
    const listeners: ((m: { payload(): string }) => void)[] = [];
    class Handle {
      readonly id = ++handles;
      call() {
        return {
          addListener: (_event: string, listener: (m: { payload(): string }) => void) => { listeners.push(listener); },
          cancel: () => {},
        };
      }
    }
    const call = anonymousLunaCall({ Handle })!;
    const done = vi.fn();
    call('luna://a/b', {}, done);
    listeners[0]({ payload: () => '{"returnValue":true}' });
    call('luna://a/b', {}, done)();
    expect(handles).toBe(1);

    call('luna://a/b', {}, done);
    expect(handles).toBe(2);
  });

  it('cancels a request whose listener cannot be attached', () => {
    const cancel = vi.fn();
    class Handle {
      call() {
        return { addListener: () => { throw new Error('no listener'); }, cancel };
      }
    }
    const done = vi.fn();
    anonymousLunaCall({ Handle })!('luna://a/b', {}, done);
    expect(cancel).toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith({ returnValue: false, errorCode: 'bus_error', errorText: 'no listener' });
  });

  it('fails cleanly when no handle can be built', () => {
    class Handle {
      constructor() { throw new Error('no bus'); }
      call(): never { throw new Error('unreachable'); }
    }
    const done = vi.fn();
    anonymousLunaCall({ Handle })!('luna://a/b', {}, done);
    expect(done).toHaveBeenCalledWith({ returnValue: false, errorCode: 'bus_error', errorText: 'no bus' });
  });
});
