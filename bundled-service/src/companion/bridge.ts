/**
 * Phone remote ("companion") relay. The phone posts a command and waits; the
 * service queues it and pushes `companion-request` over serviceEvents; the
 * TV app takes the queue over loopback, acts, and posts each reply, which
 * answers the waiting phone. The TV also publishes a small state snapshot
 * that the phone long-polls. Nothing here interprets a command beyond its
 * shape: the app owns every decision.
 */

import type { CompanionCommand } from '../shared/companion';
import { ASK_TIMEOUT_MS, COMMAND_TIMEOUT_MS, STATE_WAIT_MS } from '../shared/companion';

export type CompanionReply = (status: number, body: unknown) => void;

// A command as relayed: its type checked, its fields only by shape.
export interface RelayedCommand {
  type: CompanionCommand['type'];
  [field: string]: string | number | boolean;
}

export interface CompanionRequest {
  id: number;
  command: RelayedCommand;
}

// Every command type; the type check keeps it in step with the protocol.
const TYPES: Record<CompanionCommand['type'], true> = {
  hello: true, key: true, 'play-pause': true, section: true, 'audio-track': true, 'subtitle-track': true,
  'play-channel': true, program: true, unremind: true, favorite: true, 'open-title': true, search: true, ask: true,
  volume: true, seek: true, watchlist: true, replay: true,
};
export const COMMAND_TYPES = Object.keys(TYPES) as Array<CompanionCommand['type']>;

const MAX_FIELDS = 12;
const MAX_TEXT = 500;
// Commands queued or awaiting the TV's reply, across all phones.
export const MAX_PENDING = 16;
export { ASK_TIMEOUT_MS, COMMAND_TIMEOUT_MS, STATE_WAIT_MS };
export const MAX_STATE_BYTES = 64 * 1024;

export function parseCompanionCommand(value: unknown): RelayedCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid command');
  const source = value as Record<string, unknown>;
  const type = source.type;
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(TYPES, type)) throw new Error('Unknown command');
  const keys = Object.keys(source);
  if (keys.length > MAX_FIELDS) throw new Error('Invalid command');
  const command: RelayedCommand = { type: type as CompanionCommand['type'] };
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === 'type') continue;
    const field = source[key];
    if (typeof field === 'string') {
      if (field.length > MAX_TEXT) throw new Error('Invalid command');
      command[key] = field;
    } else if (typeof field === 'number') {
      if (!isFinite(field)) throw new Error('Invalid command');
      command[key] = field;
    } else if (typeof field === 'boolean') {
      command[key] = field;
    } else {
      throw new Error('Invalid command');
    }
  }
  return command;
}

interface Waiting {
  reply: CompanionReply;
  timer: ReturnType<typeof setTimeout>;
}

interface StateWaiter {
  reply: CompanionReply;
  timer: ReturnType<typeof setTimeout>;
}

export class CompanionBridge {
  private nextId = 1;
  private queue: CompanionRequest[] = [];
  private waiting: { [id: string]: Waiting } = {};
  private pending = 0;
  private state: unknown = null;
  private version = 0;
  private stateWaiters: StateWaiter[] = [];

  /** Queues a command; null when too many are already waiting. */
  submit(command: RelayedCommand, reply: CompanionReply, timeoutMs?: number): number | null {
    if (this.pending >= MAX_PENDING) return null;
    const id = this.nextId++;
    const wait = timeoutMs || (command.type === 'ask' ? ASK_TIMEOUT_MS : COMMAND_TIMEOUT_MS);
    this.pending++;
    this.queue.push({ id: id, command: command });
    this.waiting[String(id)] = {
      reply: reply,
      timer: setTimeout(() => this.settle(id, 504, { ok: false, error: 'timeout' }), wait),
    };
    return id;
  }

  /** The queued commands, handed to the TV once. */
  take(): CompanionRequest[] {
    const taken = this.queue;
    this.queue = [];
    return taken;
  }

  /** Answers the phone waiting on `id`; false when it already gave up. */
  reply(id: number, body: unknown): boolean {
    return this.settle(id, 200, body);
  }

  /** Drops a command whose phone closed the connection. */
  cancel(id: number): void {
    this.settle(id, 0, null);
  }

  setState(state: unknown): number {
    this.state = state;
    this.version++;
    const waiters = this.stateWaiters;
    this.stateWaiters = [];
    for (let i = 0; i < waiters.length; i++) {
      clearTimeout(waiters[i].timer);
      waiters[i].reply(200, this.snapshot());
    }
    return this.version;
  }

  snapshot(): { version: number; state: unknown } {
    return { version: this.version, state: this.state };
  }

  /**
   * Answers at once when the state moved past `since`, else at the next
   * change or the wait's end. The returned function drops a waiter whose
   * phone hung up.
   */
  waitState(since: number, reply: CompanionReply, waitMs?: number): () => void {
    if (this.version !== since) {
      reply(200, this.snapshot());
      return () => { /* answered */ };
    }
    const waiter: StateWaiter = {
      reply: reply,
      timer: setTimeout(() => {
        this.dropWaiter(waiter);
        reply(200, this.snapshot());
      }, waitMs || STATE_WAIT_MS),
    };
    this.stateWaiters.push(waiter);
    return () => {
      clearTimeout(waiter.timer);
      this.dropWaiter(waiter);
    };
  }

  /** Whether a phone still waits on `id`, so the TV should still act on it. */
  isWaiting(id: number): boolean {
    return Object.prototype.hasOwnProperty.call(this.waiting, String(id));
  }

  pendingCount(): number {
    return this.pending;
  }

  /** Ends every held request; the HTTP server is going away. */
  // Pairing was reset: every held phone request answers as unpaired, and its
  // queued commands go unrun; the TV's state stays for the next phone.
  unpair(): void {
    const ids = Object.keys(this.waiting);
    for (let i = 0; i < ids.length; i++) this.settle(Number(ids[i]), 403, { ok: false, error: 'Invalid setup token' });
    this.queue = [];
    const waiters = this.stateWaiters;
    this.stateWaiters = [];
    for (let i = 0; i < waiters.length; i++) {
      clearTimeout(waiters[i].timer);
      waiters[i].reply(403, { error: 'Invalid setup token' });
    }
  }

  reset(): void {
    const ids = Object.keys(this.waiting);
    for (let i = 0; i < ids.length; i++) this.settle(Number(ids[i]), 503, { ok: false, error: 'stopped' });
    this.queue = [];
    const waiters = this.stateWaiters;
    this.stateWaiters = [];
    for (let i = 0; i < waiters.length; i++) {
      clearTimeout(waiters[i].timer);
      waiters[i].reply(503, { error: 'stopped' });
    }
    this.state = null;
    this.version++;
  }

  private settle(id: number, status: number, body: unknown): boolean {
    const key = String(id);
    const entry = this.waiting[key];
    if (!entry) return false;
    delete this.waiting[key];
    this.pending--;
    clearTimeout(entry.timer);
    for (let i = 0; i < this.queue.length; i++) {
      if (this.queue[i].id === id) {
        this.queue.splice(i, 1);
        break;
      }
    }
    if (status) entry.reply(status, body);
    return true;
  }

  private dropWaiter(waiter: StateWaiter): void {
    const index = this.stateWaiters.indexOf(waiter);
    if (index >= 0) this.stateWaiters.splice(index, 1);
  }
}
