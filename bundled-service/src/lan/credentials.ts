/**
 * The phone page's setup token and pairing code. The token is kept in the
 * data directory, so a bookmarked phone page stays paired across service
 * restarts until the TV resets pairing; the pairing code is new each run,
 * since a fixed four-digit code could be guessed over many lockouts.
 */

import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { padStart, secureRandomInt } from '../compat';
import { createLogger } from '../logger';

const log = createLogger('lan');

const TOKEN_FILE = '.setup-token';
const TOKEN_PATTERN = /^[0-9a-f]{32}$/;

export interface SetupCredentials {
  token: string;
  pairingCode: string;
  // Pairing attempts from any client since the last cooldown; one in flight counts.
  failures: number;
  // When /pair opens again, how long that lock lasts, and how long the next one will.
  blockedUntil: number;
  lockMs: number;
  cooldownMs: number;
  // When the last attempt and the last lock happened, so both wear off.
  lastAttempt: number;
  lastLock: number;
}

// Bounds guessing across all clients: 20 tries, then a pause that doubles
// each time, so trying most of the 10,000 codes takes days. The QR code
// carries the token and never needs the code.
const MAX_PAIRING_FAILURES = 20;
const FIRST_COOLDOWN_MS = 60 * 1000;
const MAX_COOLDOWN_MS = 60 * 60 * 1000;
// Typos spread over days never add up to a lock: quiet this long, the count
// starts over; a lock-free hour brings the cooldown back to its first length.
const QUIET_MS = 10 * 60 * 1000;
const COOLDOWN_RESET_MS = 60 * 60 * 1000;

function newToken(): string {
  return randomBytes(16).toString('hex');
}

function newPairingCode(): string {
  return padStart(String(secureRandomInt(10000)), 4, '0');
}

/** A setup token and pairing code, kept by the service for its life. */
export function newSetupCredentials(): SetupCredentials {
  return fresh(newToken());
}

function fresh(token: string): SetupCredentials {
  return {
    token, pairingCode: newPairingCode(), failures: 0,
    blockedUntil: 0, lockMs: 0, cooldownMs: FIRST_COOLDOWN_MS, lastAttempt: 0, lastLock: 0,
  };
}

function saveToken(dataDir: string, token: string): boolean {
  try {
    fs.writeFileSync(path.join(dataDir, TOKEN_FILE), token, { encoding: 'utf-8', mode: 384 });
    return true;
  } catch (e) {
    log.warn('event=pairing.save_failed reason=' + String((e as NodeJS.ErrnoException).code || 'unknown'));
    return false;
  }
}

/** The saved setup token, or a new one saved for the next run. */
export function loadSetupCredentials(dataDir: string): SetupCredentials {
  let token = '';
  try {
    token = String(fs.readFileSync(path.join(dataDir, TOKEN_FILE), 'utf-8')).trim();
  } catch {
    // None saved yet.
  }
  if (!TOKEN_PATTERN.test(token)) {
    token = newToken();
    saveToken(dataDir, token);
  }
  return fresh(token);
}

/**
 * Replaces the token and pairing code in place, unpairing every phone.
 * False when the old token could stay on disk for the next run.
 */
export function resetSetupCredentials(credentials: SetupCredentials, dataDir: string): boolean {
  credentials.token = newToken();
  credentials.pairingCode = newPairingCode();
  credentials.failures = 0;
  credentials.blockedUntil = 0;
  credentials.lockMs = 0;
  credentials.cooldownMs = FIRST_COOLDOWN_MS;
  credentials.lastLock = 0;
  if (saveToken(dataDir, credentials.token)) return true;
  try {
    fs.unlinkSync(path.join(dataDir, TOKEN_FILE));
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Counts a pairing attempt before its code is read, so concurrent guesses
 * all count; returns the milliseconds /pair stays closed, or 0.
 */
export function startPairingAttempt(credentials: SetupCredentials, now: number): number {
  // A clock set back never stretches a lock past its length.
  if (credentials.blockedUntil > now) return Math.min(credentials.blockedUntil - now, credentials.lockMs);
  if (now - credentials.lastAttempt > QUIET_MS || now < credentials.lastAttempt) credentials.failures = 0;
  if (now - credentials.lastLock > COOLDOWN_RESET_MS || now < credentials.lastLock) {
    credentials.cooldownMs = FIRST_COOLDOWN_MS;
  }
  credentials.lastAttempt = now;
  // Checked before counting, so the attempt let through can still undo itself.
  if (credentials.failures >= MAX_PAIRING_FAILURES) {
    credentials.failures = 0;
    credentials.blockedUntil = now + credentials.cooldownMs;
    credentials.lockMs = credentials.cooldownMs;
    credentials.lastLock = now;
    log.warn('event=pairing.locked seconds=' + Math.round(credentials.cooldownMs / 1000));
    credentials.cooldownMs = Math.min(credentials.cooldownMs * 2, MAX_COOLDOWN_MS);
    return credentials.lockMs;
  }
  credentials.failures++;
  return 0;
}

/** A right code: its attempt was no failure. */
export function pairingSucceeded(credentials: SetupCredentials): void {
  if (credentials.failures > 0) credentials.failures--;
}
