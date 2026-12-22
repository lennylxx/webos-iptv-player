// Keep the inputs alive in the page without transferring them over CDP.
export function prepareParser({ kind, origin, count, programmes }: {
  kind: string; origin: string; count: number; programmes: number;
}) {
  if (kind === 'xmltv') {
    const filter = {
      channelIds: Array.from({ length: count }, (_, i) => `ch${i}`),
      channelNames: Array.from({ length: count }, (_, i) => `channel ${String(i).padStart(6, '0')}`),
      catchupIdChannelIds: [], catchupIdChannelNames: [], retainChannelCatalog: true,
      maxProgrammes: 120000, pastWeight: 2,
    };
    return async () => {
      const result = await window.__IPTV_BENCHMARK__!.fetchAndParseXMLTVInWorker({
        url: `${origin}/xmltv.php`, timeout: 120000, options: filter, holdForCache: true,
      }, () => {});
      if (result.stats.channelsKept !== count || result.stats.programmesKept !== programmes || !result.held) {
        throw new Error('Incomplete XMLTV allocation sample');
      }
    };
  }
  const streams = Array.from({ length: count }, (_, i) => ({
    streamId: String(i + 1), directSource: '',
    ...(i % 4 === 0 ? { archive: true, archiveDurationDays: 7 } : {}),
  }));
  return async () => {
    let delivered = 0;
    const result = await window.__IPTV_BENCHMARK__!.fetchAndParseM3UInWorker({
      url: `${origin}/get.php`, timeout: 60000, playlistId: 'interactive-xtream', holdChannels: true,
      xtreamBaseUrl: origin, xtreamLive: streams,
      xtreamCatchup: {
        accountId: 'interactive-xtream', credentials: { baseUrl: origin, username: 'u', password: 'p' }, output: 'ts',
      },
    }, chunk => { if (chunk.kind === 'channels') delivered += chunk.channels.length; });
    if (delivered !== streams.length || result.metrics.catchup?.enabled !== streams.length / 4 || !result.held) {
      throw new Error('Incomplete M3U allocation sample');
    }
  };
}

export async function visitPosters() {
  async function wait(selector: string, image = false) {
    const start = performance.now();
    for (;;) {
      const node = document.querySelector<HTMLElement>(selector);
      if (node && (!image || (node instanceof HTMLImageElement && node.naturalWidth > 0))) return node;
      if (performance.now() - start > 30000) throw new Error(`Missing poster fixture element: ${selector}`);
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
  }
  const loaded = (selector: string) => wait(`${selector} img.catalog-poster`, true);
  const click = async (selector: string) => {
    const node = await wait(selector);
    const rect = node.getBoundingClientRect();
    node.dispatchEvent(new MouseEvent('click', {
      bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
    }));
  };
  await wait('#view-channels .channel-item');
  for (const section of ['movies', 'series']) {
    await click(`.tab-bar-item[data-section="${section}"]`);
    await loaded(`#view-${section} .catalog-browse`);
    await click(`#view-${section} [data-rail-see-all]`);
    await loaded(`#view-${section} .catalog-grid`);
  }
  await click('.tab-bar-item[data-section="search"]');
  const input = await wait('.tab-bar-search-input');
  if (!(input instanceof HTMLInputElement)) throw new Error('Missing Search input');
  input.value = 'needle';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await loaded('#view-search [data-stream-id]');
  await loaded('#view-search [data-series-id]');
}
