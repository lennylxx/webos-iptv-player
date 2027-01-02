import type { PlaylistEntry, PlaylistTab } from '../types';

// Position zero is All; a removed tab falls back to the selected source.
export function playlistTabAfterReload(
  previous: readonly PlaylistTab[], current: readonly PlaylistTab[], index: number, selected: string,
): number {
  if (index === 0) return 0;
  const id = previous[index - 1]?.id;
  const next = current.findIndex(tab => tab.id === id);
  return (next >= 0 ? next : current.findIndex(tab => tab.id === selected)) + 1;
}

/**
 * Stable, unique id for a configured playlist, assigned once at creation and
 * persisted. Random rather than positional so deleting/reordering a playlist
 * never changes another's id. Kept dependency-free (no StorageService) so it
 * works everywhere, including where that module is mocked in tests.
 */
export function genPlaylistId(): string {
  return 'pl' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

export function isSourceEnabled(source: Pick<PlaylistEntry, 'enabled'>): boolean {
  return source.enabled !== false;
}

export function isEnabledXtreamAccount(source: PlaylistEntry): boolean {
  return source.source === 'xtream' && !!source.xtream && isSourceEnabled(source);
}

// What the channels of these sources depend on: everything but the names, which only label them.
export function sourcesSignature(sources: readonly PlaylistEntry[]): string {
  return JSON.stringify(sources.map(source => ({ ...source, name: '' })));
}

// The avatar's account: the selected one while enabled, else the first enabled.
export function selectedXtreamAccount(
  sources: readonly PlaylistEntry[],
  selectedId: string | null,
): PlaylistEntry | null {
  const accounts = sources.filter(isEnabledXtreamAccount);
  return accounts.find(account => account.id === selectedId) ?? accounts[0] ?? null;
}

// Every enabled source except the Xtream accounts the avatar has not selected.
export function loadedSources(
  sources: readonly PlaylistEntry[],
  selectedId: string | null,
): PlaylistEntry[] {
  const account = selectedXtreamAccount(sources, selectedId);
  return sources.filter(source => isSourceEnabled(source)
    && (!isEnabledXtreamAccount(source) || source === account));
}

// How far a playlist load has come, 0..1. A source of unknown size eases
// toward the end and never claims to be done.
export function playlistLoadFraction(progress: {
  sourceNumber: number;
  sourceCount: number;
  inputBytes: number;
  totalBytes?: number;
}, unknownScaleBytes: number): number {
  const { inputBytes, totalBytes } = progress;
  const source = totalBytes && inputBytes <= totalBytes
    ? inputBytes / totalBytes
    : Math.min(0.95, 1 - Math.exp(-inputBytes / unknownScaleBytes));
  const count = Math.max(1, progress.sourceCount);
  const done = Math.min(count, Math.max(1, progress.sourceNumber)) - 1;
  return Math.min(1, (done + source) / count);
}
