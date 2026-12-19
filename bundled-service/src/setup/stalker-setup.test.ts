import { describe, expect, it } from 'vitest';
import { parseSetupAction } from './actions';
import { parseSetupState, SetupStateStore } from './state';

// A made-up MAC, as in the protocol tests.
const MAC = '00:1A:79:00:00:01';

function stalkerAction(overrides: Record<string, unknown> = {}): unknown {
  return { type: 'stalker', portalUrl: 'http://portal.example:8080/c/', mac: MAC, ...overrides };
}

describe('parseSetupAction stalker', () => {
  it('accepts a portal and a MAC and normalizes both', () => {
    const action = parseSetupAction(stalkerAction({ mac: '00-1a-79-00-00-01' }));
    expect(action.type).toBe('stalker');
    if (action.type !== 'stalker') return;
    expect(action.mac).toBe(MAC);
    expect(action.portalUrl).toMatch(/^http:\/\/portal\.example:8080\/c\/?$/);
  });

  it('adds http:// to a bare host', () => {
    const action = parseSetupAction(stalkerAction({ portalUrl: 'portal.example:8080/c' }));
    if (action.type !== 'stalker') throw new Error('wrong type');
    expect(action.portalUrl).toMatch(/^http:\/\/portal\.example:8080\/c\/?$/);
  });

  it('rejects an https portal, a bad MAC, and a missing portal', () => {
    expect(() => parseSetupAction(stalkerAction({ portalUrl: 'https://portal.example/c/' }))).toThrow();
    expect(() => parseSetupAction(stalkerAction({ mac: '00:1A:79' }))).toThrow();
    expect(() => parseSetupAction(stalkerAction({ mac: undefined }))).toThrow();
    expect(() => parseSetupAction(stalkerAction({ portalUrl: '   ' }))).toThrow();
    expect(() => parseSetupAction(stalkerAction({ portalUrl: 42 }))).toThrow();
  });
});

describe('setup state with Stalker accounts', () => {
  function baseState(): Record<string, unknown> {
    return JSON.parse(JSON.stringify(new SetupStateStore().get())) as Record<string, unknown>;
  }

  it('keeps stalkerAccounts through parse and the store, without the MAC', () => {
    const input = baseState();
    input.stalkerAccounts = [
      { id: 'a1', name: 'Portal', portalUrl: 'http://portal.example/c/', enabled: false, mac: MAC },
    ];
    const parsed = parseSetupState(input);
    expect(parsed.stalkerAccounts).toHaveLength(1);
    expect(parsed.stalkerAccounts![0]).toMatchObject({ id: 'a1', name: 'Portal', enabled: false });
    expect(JSON.stringify(parsed)).not.toContain(MAC);
    const store = new SetupStateStore();
    store.set(parsed);
    expect(store.get().stalkerAccounts).toEqual(parsed.stalkerAccounts);
  });

  it('leaves the state unchanged when there are no Stalker accounts', () => {
    const parsed = parseSetupState(baseState());
    expect('stalkerAccounts' in parsed).toBe(false);
    const store = new SetupStateStore();
    store.set(parsed);
    expect('stalkerAccounts' in store.get()).toBe(false);
  });

  it('rejects a malformed stalkerAccounts list', () => {
    const input = baseState();
    input.stalkerAccounts = 'nope';
    expect(() => parseSetupState(input)).toThrow();
  });
});
