import type { CDPSession } from '@playwright/test';

export type Send = CDPSession['send'];
export type Evaluate = <T>(fn: () => T | Promise<T>) => Promise<T>;

export function browserDriver(send: Send, evaluate: Evaluate) {
  return {
    evaluate,
    async call<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R> {
      const { result, exceptionDetails } = await send('Runtime.evaluate', {
        expression: `(${fn})(${JSON.stringify(arg)})`, returnByValue: true, awaitPromise: true,
      });
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value;
    },
    collect: () => send('HeapProfiler.collectGarbage'),
    heap: () => send('Runtime.getHeapUsage'),
    async click(x: number, y: number) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    },
  };
}

export type BrowserDriver = ReturnType<typeof browserDriver>;
