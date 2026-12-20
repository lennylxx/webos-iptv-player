import type { Channel } from '../types';

const SHARED_CATCHUP_STRINGS = 64;

function stringPool(): (value: string) => string {
  const pool = new Map<string, string>();
  let last = '';
  return (value) => {
    if (value === last) return last;
    const known = pool.get(value);
    if (known !== undefined) return last = known;
    if (pool.size < SHARED_CATCHUP_STRINGS) pool.set(value, value);
    return last = value;
  };
}

// Worker messages and IndexedDB reads can give each channel its own string copies.
export function catchupStringSharer(): (channel: Channel) => void {
  const types = stringPool();
  const sources = stringPool();
  const accounts = stringPool();
  const zones = stringPool();
  return (channel) => {
    if (channel.catchupAccountId) channel.catchupAccountId = accounts(channel.catchupAccountId);
    if (channel.catchupTimeZone) channel.catchupTimeZone = zones(channel.catchupTimeZone);
    if (channel.catchup) channel.catchup = types(channel.catchup);
    // A template that only names its own channel (Xtream) is never shared.
    if (channel.catchupSource && channel.catchup !== 'xtream') {
      channel.catchupSource = sources(channel.catchupSource);
    }
  };
}
