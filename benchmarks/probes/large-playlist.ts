export function installLargePlaylistSource(playlist: unknown): void {
  localStorage.setItem('iptv_playlists', JSON.stringify([playlist]));
  localStorage.removeItem('iptv_selectedXtream');
  localStorage.removeItem('iptv_cached_playlist');
}

export async function waitForLargePlaylistChannelCount(options: {
  expected: number;
  timeoutMs: number;
}): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < options.timeoutMs) {
    const spacer = document.querySelector<HTMLElement>('.channel-list-spacer');
    const height = Number.parseFloat(spacer?.style.height || '0');
    // A newer app reaches the count before its load ends; an older one has no progress bar.
    if (Math.round(height / 88) === options.expected
        && !document.querySelector('.tab-bar-progress.active')) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${String(options.expected)} channels`);
}

export function readLargePlaylistChannelCount() {
  const spacer = document.querySelector<HTMLElement>('.channel-list-spacer');
  return Math.round(Number.parseFloat(spacer?.style.height || '0') / 88);
}
