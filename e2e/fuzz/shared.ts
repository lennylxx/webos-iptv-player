import { enterTab, NOW, type Page } from '../helpers';
import type { SurfaceId } from '../../src/navigation/scope-ids';
import type { Channel } from '../../src/types';
import { channelKey as channelKeyOf } from '../../src/utils/channel-identity';
import { hover } from '../navigation-helpers';

// Data a surface needs on top of the shared Xtream setup.
export type Need = 'resume' | 'watchlist' | 'catchup' | 'reminders' | 'due-reminders' | 'second-account'
  | 'live-categories' | 'search-history';

export interface Surface {
  // Any visible match means the walk is on the surface.
  shows: string;
  // Where `enter` can start: wherever this shows.
  from: string;
  // Lives in the full-screen player, which the walk otherwise leaves soon.
  player?: boolean;
  needs: Need[];
  // Extra routes or init scripts layered after the shared seed.
  seed?: (page: Page) => Promise<void>;
  enter: (page: Page, variant: string | undefined) => Promise<void>;
  variants?: string[];
  // The scope that owns the keys once `enter` shows the surface, by variant
  // where that differs.
  scope: SurfaceId | Record<string, SurfaceId>;
  // Never clicked or activated with OK on this surface.
  avoid: string[];
  // Remote keys the walk adds there (REMOTE_KEYS).
  keys?: string[];
  // What the walk puts in a focused text box: replaced, or typed on.
  text?: { kind: 'fill' | 'type'; values: string[] };
  // Odd seeds use long names at 150%.
  pseudo?: boolean;
}

export const HALF_HOUR = 30 * 60 * 1000;
// The guide's first programme, four before the one airing now.
export const GUIDE_START = NOW.getTime() - 4 * HALF_HOUR;
// Part-watched aired programmes, the first one the catchup enter opens.
export const CATCHUP_PROGRAMMES = [2, 0, 1, 3];
export const GUIDE_CHANNELS = 12;

// Color keys the remote has and a desktop keyboard lacks; dispatched by code.
export const REMOTE_KEYS: Record<string, number> = { Red: 403, Green: 404, Yellow: 405, Blue: 406 };

export const CONFIRM = '[data-confirm-action="confirm"]';
export const TAB_BAR = '.tab-bar-item[data-section="settings"]';

export const channelKey = (url: string): string => channelKeyOf({ url } as Channel);

export function channelUrl(i: number): string {
  return `http://host/${i}.m3u8`;
}

export async function pressRemote(page: Page, key: string): Promise<void> {
  await page.evaluate((code) => {
    document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: code, bubbles: true }));
  }, REMOTE_KEYS[key]);
}

// A press where it lands, as the pointer would: no actionability waits, so a
// covered or moving target is still the walk's to hit.
export async function clickAt(page: Page, selector: string, timeout = 5000): Promise<boolean> {
  const el = page.locator(selector).first();
  if (!await el.waitFor({ state: 'visible', timeout }).then(() => true, () => false)) return false;
  await el.scrollIntoViewIfNeeded({ timeout: 1000 }).catch(() => undefined);
  const box = await el.boundingBox();
  if (!box) return false;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 2 });
  await page.mouse.down();
  await page.mouse.up();
  return true;
}

// For controls that slide in: waits until they stand still and take the click.
export async function clickStill(page: Page, selector: string, timeout = 3000): Promise<boolean> {
  return page.locator(selector).first().click({ timeout }).then(() => true, () => false);
}

export async function waitShown(page: Page, selector: string, timeout = 5000): Promise<boolean> {
  return page.locator(selector).first().waitFor({ state: 'visible', timeout }).then(() => true, () => false);
}

export async function openTab(page: Page, section: Parameters<typeof enterTab>[1]): Promise<boolean> {
  return enterTab(page, section).then(() => true, () => false);
}

export async function openSettings(page: Page, category: string): Promise<boolean> {
  return await openTab(page, 'settings') && clickAt(page, `[data-settings-target="${category}"]`);
}

export async function enterDetail(page: Page, section: string | undefined): Promise<void> {
  const view = section === 'series' ? 'series' : 'movies';
  if (!await openTab(page, view)) return;
  const tile = page.locator(`#view-${view} .catalog-tile[data-item-id]`).first();
  if (!await tile.waitFor({ timeout: 5000 }).then(() => true, () => false)) return;
  await hover(tile);
  await page.keyboard.press('Enter');
  // After a click on the shown section's tab, the first key only shows the ring.
  if (!await waitShown(page, `#view-${view} .detail-actions`, 1500)) {
    await page.keyboard.press('Enter');
    await waitShown(page, `#view-${view} .detail-actions`);
  }
}
