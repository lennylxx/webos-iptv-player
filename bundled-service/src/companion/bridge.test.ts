import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CompanionBridge, MAX_PENDING, parseCompanionCommand } from './bridge';

describe('parseCompanionCommand', () => {
  it('keeps a known type and its flat fields', () => {
    expect(parseCompanionCommand({ type: 'key', action: 'up', repeat: 2, held: false }))
      .toEqual({ type: 'key', action: 'up', repeat: 2, held: false });
  });

  it('rejects unknown types, nested fields, and oversized text', () => {
    expect(() => parseCompanionCommand({ type: 'shell' })).toThrow('Unknown command');
    expect(() => parseCompanionCommand({ type: 'key', action: { up: true } })).toThrow('Invalid command');
    expect(() => parseCompanionCommand({ type: 'search', query: 'x'.repeat(501) })).toThrow('Invalid command');
    expect(() => parseCompanionCommand({ type: 'audio-track', index: Infinity })).toThrow('Invalid command');
    expect(() => parseCompanionCommand([])).toThrow('Invalid command');
  });
});

describe('CompanionBridge', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('hands a command to the TV once and answers the phone with its reply', () => {
    const bridge = new CompanionBridge();
    const reply = vi.fn<(status: number, body: unknown) => void>();
    const id = bridge.submit({ type: 'key', action: 'up' }, reply)!;
    expect(bridge.take()).toEqual([{ id, command: { type: 'key', action: 'up' } }]);
    expect(bridge.take()).toEqual([]);
    expect(bridge.reply(id, { ok: true })).toBe(true);
    expect(reply).toHaveBeenCalledWith(200, { ok: true });
    expect(bridge.reply(id, { ok: true })).toBe(false);
    expect(bridge.pendingCount()).toBe(0);
  });

  it('times a command out and drops it from the queue', () => {
    const bridge = new CompanionBridge();
    const reply = vi.fn<(status: number, body: unknown) => void>();
    bridge.submit({ type: 'search', query: 'a' }, reply, 1000);
    vi.advanceTimersByTime(1000);
    expect(reply).toHaveBeenCalledWith(504, { ok: false, error: 'timeout' });
    expect(bridge.take()).toEqual([]);
    expect(bridge.pendingCount()).toBe(0);
  });

  it('refuses commands past the pending limit', () => {
    const bridge = new CompanionBridge();
    for (let i = 0; i < MAX_PENDING; i++) expect(bridge.submit({ type: 'hello' }, () => {})).not.toBeNull();
    expect(bridge.submit({ type: 'hello' }, () => {})).toBeNull();
  });

  it('forgets a canceled command without answering it', () => {
    const bridge = new CompanionBridge();
    const reply = vi.fn<(status: number, body: unknown) => void>();
    const id = bridge.submit({ type: 'hello' }, reply)!;
    bridge.cancel(id);
    expect(bridge.take()).toEqual([]);
    expect(bridge.reply(id, {})).toBe(false);
    expect(reply).not.toHaveBeenCalled();
  });

  it('says whether a phone still waits on a command', () => {
    const bridge = new CompanionBridge();
    const id = bridge.submit({ type: 'ask', text: 'x' }, () => undefined)!;
    expect(bridge.isWaiting(id)).toBe(true);
    bridge.cancel(id);
    expect(bridge.isWaiting(id)).toBe(false);
  });

  it('answers a state wait at once when the version moved, else on the next change', () => {
    const bridge = new CompanionBridge();
    const first = vi.fn<(status: number, body: unknown) => void>();
    bridge.waitState(-1, first);
    expect(first).toHaveBeenCalledWith(200, { version: 0, state: null });

    const held = vi.fn<(status: number, body: unknown) => void>();
    bridge.waitState(0, held);
    expect(held).not.toHaveBeenCalled();
    bridge.setState({ section: 'live' });
    expect(held).toHaveBeenCalledWith(200, { version: 1, state: { section: 'live' } });
  });

  it('answers a held state wait when it runs out, and not after it is dropped', () => {
    const bridge = new CompanionBridge();
    const timed = vi.fn<(status: number, body: unknown) => void>();
    bridge.waitState(0, timed, 500);
    vi.advanceTimersByTime(500);
    expect(timed).toHaveBeenCalledWith(200, { version: 0, state: null });

    const dropped = vi.fn<(status: number, body: unknown) => void>();
    const drop = bridge.waitState(0, dropped);
    drop();
    bridge.setState({});
    expect(dropped).not.toHaveBeenCalled();
  });

  it('ends every held request on reset', () => {
    const bridge = new CompanionBridge();
    const command = vi.fn<(status: number, body: unknown) => void>();
    const state = vi.fn<(status: number, body: unknown) => void>();
    bridge.submit({ type: 'hello' }, command);
    bridge.setState({ a: 1 });
    bridge.waitState(1, state);
    bridge.reset();
    expect(command).toHaveBeenCalledWith(503, { ok: false, error: 'stopped' });
    expect(state).toHaveBeenCalledWith(503, { error: 'stopped' });
    expect(bridge.take()).toEqual([]);
    expect(bridge.snapshot().state).toBeNull();
  });
});
