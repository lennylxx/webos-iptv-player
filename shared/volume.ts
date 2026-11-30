// TV volume through com.webos.audio, read the same way by the bundled service
// and the app: the call a press makes and what a reply means.

export type VolumeAction = 'up' | 'down' | 'mute' | 'unmute';

export const VOLUME_ACTIONS: VolumeAction[] = ['up', 'down', 'mute', 'unmute'];

export interface VolumeStatus {
  available: boolean;
  volume: number | null;
  muted: boolean | null;
}

export const VOLUME_UNAVAILABLE: VolumeStatus = { available: false, volume: null, muted: null };

export function isVolumeAction(value: unknown): value is VolumeAction {
  return VOLUME_ACTIONS.indexOf(value as VolumeAction) >= 0;
}

export function volumeRequest(action: VolumeAction): { method: string; payload: Record<string, unknown> } {
  if (action === 'up') return { method: 'volumeUp', payload: {} };
  if (action === 'down') return { method: 'volumeDown', payload: {} };
  return { method: 'setMuted', payload: { muted: action === 'mute' } };
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

// webOS 4 answers {volume, muted}; later releases nest it in volumeStatus.
export function parseVolume(reply: unknown): VolumeStatus {
  const top = record(reply) || {};
  const nested = record(top.volumeStatus) || {};
  const volume = typeof top.volume === 'number' ? top.volume
    : typeof nested.volume === 'number' ? nested.volume : null;
  const muted = typeof top.muted === 'boolean' ? top.muted
    : typeof top.muteStatus === 'boolean' ? top.muteStatus
      : typeof nested.muteStatus === 'boolean' ? nested.muteStatus : null;
  return { available: top.returnValue !== false && volume !== null, volume: volume, muted: muted };
}

// The status after a press the TV took: the control works even when the new
// level can't be read, so the phone keeps it and nothing retries the press.
// A mute press says what it set, so the next press can undo it.
export function afterChange(action: VolumeAction, read: VolumeStatus): VolumeStatus {
  if (read.available) return read;
  const muted = action === 'mute' ? true : action === 'unmute' ? false : null;
  return { available: true, volume: null, muted: muted };
}
