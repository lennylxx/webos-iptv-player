import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadSetupCredentials, pairingSucceeded, resetSetupCredentials, startPairingAttempt } from './credentials';

// File permissions don't hold back root, which containers often run as.
vi.mock('fs', { spy: true });
function deny(...calls: Array<'writeFileSync' | 'unlinkSync'>): void {
  for (const call of calls) {
    vi.mocked(fs[call]).mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  }
}

describe('setup credentials', () => {
  let dataDir = '';

  afterEach(() => {
    vi.restoreAllMocks();
    if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
    dataDir = '';
  });

  it('keeps the token across service restarts until pairing is reset', () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-creds-'));
    const first = loadSetupCredentials(dataDir);
    expect(first.token).toMatch(/^[0-9a-f]{32}$/);
    expect(first.pairingCode).toMatch(/^\d{4}$/);
    expect(loadSetupCredentials(dataDir).token).toBe(first.token);

    const reset = { ...first };
    resetSetupCredentials(reset, dataDir);
    expect(reset.token).not.toBe(first.token);
    expect(loadSetupCredentials(dataDir).token).toBe(reset.token);
  });

  it('replaces a malformed saved token', () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-creds-'));
    fs.writeFileSync(path.join(dataDir, '.setup-token'), 'abc');
    const token = loadSetupCredentials(dataDir).token;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    expect(fs.readFileSync(path.join(dataDir, '.setup-token'), 'utf-8')).toBe(token);
  });

  it('logs when the token cannot be saved', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const missing = path.join(os.tmpdir(), 'setup-creds-missing', 'nested');
    expect(loadSetupCredentials(missing).token).toMatch(/^[0-9a-f]{32}$/);
    expect(warn.mock.calls.some(args => args.join(' ').includes('event=pairing.save_failed reason=ENOENT'))).toBe(true);
  });

  it('keeps a reset when the new token cannot be saved, by removing the old one', () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-creds-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const credentials = loadSetupCredentials(dataDir);
    const file = path.join(dataDir, '.setup-token');
    deny('writeFileSync');
    expect(resetSetupCredentials(credentials, dataDir)).toBe(true);
    expect(fs.existsSync(file)).toBe(false);
    expect(loadSetupCredentials(dataDir).token).not.toBe(credentials.token);
  });

  it('reports a reset the next run would undo', () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-creds-'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const credentials = loadSetupCredentials(dataDir);
    const old = credentials.token;
    deny('writeFileSync', 'unlinkSync');
    expect(resetSetupCredentials(credentials, dataDir)).toBe(false);
    expect(loadSetupCredentials(dataDir).token).toBe(old);
  });

  const creds = () => loadSetupCredentials(path.join(os.tmpdir(), 'setup-creds-missing', 'nested'));

  it('closes pairing after 20 attempts from any clients, longer each time', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const credentials = creds();
    const code = credentials.pairingCode;
    for (let i = 0; i < 20; i++) expect(startPairingAttempt(credentials, 0)).toBe(0);
    expect(startPairingAttempt(credentials, 0)).toBe(60000);
    expect(startPairingAttempt(credentials, 1000)).toBe(59000);
    expect(credentials.pairingCode).toBe(code);

    for (let i = 0; i < 20; i++) expect(startPairingAttempt(credentials, 60000)).toBe(0);
    expect(startPairingAttempt(credentials, 60000)).toBe(120000);
    expect(warn.mock.calls.filter(args => args.join(' ').includes('event=pairing.locked')).map(args => args.join(' ')))
      .toEqual([expect.stringContaining('seconds=60'), expect.stringContaining('seconds=120')]);
  });

  it('lets the last attempt before the limit pair without locking anyone out', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const credentials = creds();
    for (let i = 0; i < 19; i++) startPairingAttempt(credentials, 0);
    expect(startPairingAttempt(credentials, 0)).toBe(0);
    pairingSucceeded(credentials);
    expect(startPairingAttempt(credentials, 0)).toBe(0);
  });

  it('forgets attempts after ten quiet minutes and the longer cooldown after an hour', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const credentials = creds();
    for (let i = 0; i < 19; i++) startPairingAttempt(credentials, 0);
    for (let i = 0; i < 20; i++) expect(startPairingAttempt(credentials, 10 * 60000 + 1)).toBe(0);

    const hour = 60 * 60000;
    for (let i = 0; i < 21; i++) startPairingAttempt(credentials, hour);
    for (let i = 0; i < 21; i++) startPairingAttempt(credentials, hour + 60000);
    expect(credentials.cooldownMs).toBe(240000);
    for (let i = 0; i < 20; i++) startPairingAttempt(credentials, 3 * hour);
    expect(startPairingAttempt(credentials, 3 * hour)).toBe(60000);
  });

  it('never stretches a lock past its length when the clock goes back', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const credentials = creds();
    const now = 10 * 24 * 60 * 60000;
    for (let i = 0; i < 21; i++) startPairingAttempt(credentials, now);
    expect(startPairingAttempt(credentials, 1000)).toBe(60000);
  });

  it('counts no failure for the right code', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const credentials = creds();
    for (let i = 0; i < 40; i++) {
      startPairingAttempt(credentials, 0);
      pairingSucceeded(credentials);
    }
    expect(startPairingAttempt(credentials, 0)).toBe(0);
  });
});
