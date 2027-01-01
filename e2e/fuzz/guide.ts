import type { Page } from '../helpers';
import { channelPlaylist } from '../fixtures/live';
import {
  CATCHUP_PROGRAMMES, GUIDE_CHANNELS, GUIDE_START, HALF_HOUR, TAB_BAR, clickAt, openTab, waitShown, type Surface,
} from './shared';

async function enterGuide(page: Page, shows: string): Promise<boolean> {
  if (await page.locator('#view-epg').isVisible()) return waitShown(page, shows, 1000);
  return await openTab(page, 'epg') && waitShown(page, shows);
}

// Opens the first part-watched programme on a channel with a guide, from
// today or, just after midnight, the day before.
async function enterCatchup(page: Page): Promise<void> {
  if (!await openTab(page, 'epg') || !await waitShown(page, '#epg-channels [data-channel-idx]')) return;
  const channel = await page.evaluate((count) => {
    const guided = (el: Element | null) => !!el && Number(el.getAttribute('data-channel-idx')) < count;
    if (guided(document.querySelector('#epg-channels .epg-channel-item.selected'))) return null;
    const item = Array.from(document.querySelectorAll('#epg-channels [data-channel-idx]')).find(guided);
    return item ? item.getAttribute('data-channel-idx') : null;
  }, GUIDE_CHANNELS);
  if (channel !== null) await clickAt(page, `#epg-channels [data-channel-idx="${channel}"]`);
  const today = Number(await page.locator('#epg-dates .epg-date-item.today').getAttribute('data-day-index')
    .catch(() => null));
  const programme = `#epg-programmes .epg-programme-item[data-key="${GUIDE_START + CATCHUP_PROGRAMMES[0] * HALF_HOUR}"]`;
  for (const day of [today, today - 1]) {
    const date = `#epg-dates .epg-date-item[data-day-index="${day}"]`;
    if (!await page.locator(`${date}.selected`).count()) await clickAt(page, date, 1000);
    if (!await waitShown(page, programme, 1000)) continue;
    if (await clickAt(page, programme)) await waitShown(page, '.catchup-resume-prompt:not(.hidden)');
    return;
  }
}

export const guideFuzzSurfaces: Record<string, Surface> = {
  'guide': {
    scope: 'view.guide:schedule',
    shows: '#view-epg .epg-programme-item',
    from: TAB_BAR, needs: [], avoid: [],
    enter: async (page) => { await enterGuide(page, '#view-epg .epg-programme-item'); },
  },
  'guide-timeline': {
    scope: 'view.guide:timeline',
    shows: '#view-epg .epg-tl',
    from: TAB_BAR, needs: [], avoid: [],
    async seed(page) {
      await page.addInitScript(() => localStorage.setItem('iptv_guide_layout', JSON.stringify('timeline')));
    },
    enter: async (page) => { await enterGuide(page, '#view-epg .epg-tl'); },
  },
  'guide-preview': {
    scope: { schedule: 'view.guide:schedule', timeline: 'view.guide:timeline' },
    shows: '#view-epg .epg-preview-slot',
    from: TAB_BAR, needs: [], avoid: [],
    variants: ['schedule', 'timeline'],
    async seed(page) {
      await page.addInitScript(() => localStorage.setItem('iptv_live_preview', 'true'));
    },
    async enter(page, variant) {
      await page.evaluate((layout) => localStorage.setItem('iptv_guide_layout', JSON.stringify(layout)), variant ?? 'schedule');
      const play = variant === 'timeline' ? '#view-epg .epg-tl-surface' : '#epg-channels .epg-channel-item.selected';
      if (!await enterGuide(page, play)) return;
      if (!await page.locator('#view-epg .epg-preview-slot:not(.is-idle)').count()) await clickAt(page, play);
    },
  },
  'guide-groups': {
    scope: 'guide.groups',
    shows: '#view-epg .epg-group-menu',
    from: TAB_BAR, needs: [], avoid: [],
    // Forty groups, so the virtualized menu scrolls.
    async seed(page) {
      const playlist = channelPlaylist(200, { group: (i) => `Group ${String(i % 40 + 1)}` });
      await page.route('**/get.php*', (r) => r.fulfill({ status: 200, contentType: 'application/x-mpegurl', body: playlist }));
    },
    async enter(page) {
      if (!await enterGuide(page, '#view-epg [data-epg-group-toggle]')) return;
      if (await clickAt(page, '#view-epg [data-epg-group-toggle]')) await waitShown(page, '#view-epg .epg-group-option');
    },
  },
  'catchup': {
    scope: 'prompt.guide',
    shows: '.catchup-resume-prompt:not(.hidden)',
    from: TAB_BAR, needs: ['catchup'], enter: enterCatchup,
    // Start over clears the progress the prompt needs.
    avoid: ['.catchup-resume-btn[data-action="start-over"]'],
  },
};
