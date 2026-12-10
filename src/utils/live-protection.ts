// What parental controls guard among live channels, small enough to send to
// the worker, which tests each channel of its index against it.
export interface LiveProtection {
  /** Channel indices with an allow rule of their own. */
  allowed: number[];
  /** Channel indices with a protect rule of their own. */
  protected: number[];
  /** Locked groups, as `playlistId` NAME_SEPARATOR `groupKey`. */
  lockedGroups: string[];
  /** Playlists whose live groups the parent has reviewed. */
  approvedPlaylists: string[];
  /**
   * The token of the list of every guarded channel, as the page found them,
   * which it sent the worker once: for a worker that can't place channels in
   * their playlists and groups. `protected` is that list once the worker has it.
   */
  exhaustive?: string;
  /** With `exhaustive`: the channels the list covers; any past them is guarded. */
  covered?: number;
}

export const LIVE_GROUP_SEPARATOR = '\u0001';

export type LiveProtectionTest = (channel: number, playlistIds: string[], groupKey: string) => boolean;

// Mirrors ParentalControlService.protects for a live channel.
export function liveProtectionTest(rules: LiveProtection | null): LiveProtectionTest {
  if (!rules) return () => false;
  const allowed = new Set(rules.allowed);
  const guarded = new Set(rules.protected);
  const locked = new Set(rules.lockedGroups);
  const approved = new Set(rules.approvedPlaylists);
  return (channel, playlistIds, groupKey) => {
    if (rules.exhaustive) return guarded.has(channel);
    if (allowed.has(channel)) return false;
    if (guarded.has(channel)) return true;
    return playlistIds.some(id => !approved.has(id) || locked.has(`${id}${LIVE_GROUP_SEPARATOR}${groupKey}`));
  };
}
