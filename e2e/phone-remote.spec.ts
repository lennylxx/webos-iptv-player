import {
  dismissPlayerOsd,
  liveLoaded,
  test,
  expect,
  type Page,
  routePlaylist,
  routeLiveManifest,
  seedPlaylist,
  neuterVideo,
  enterTab,
} from './helpers';

// The phone remote's QR code in the player menu and the Reset pairing button
// in Settings, against a faked bundled service.

interface Info { setupUrl: string; manualUrl: string; pairingCode: string }

async function fakeService(page: Page): Promise<{ resets: () => number }> {
  let token = 'abc123';
  let code = '1234';
  let resets = 0;
  const info = (): Info => ({
    setupUrl: `http://192.0.2.10:16888/?token=${token}`,
    manualUrl: 'http://192.0.2.10:16888',
    pairingCode: code,
  });
  // Registered first: Playwright tries the latest route first.
  await page.route('http://127.0.0.1:16888/**', route => route.fulfill({
    status: 200, contentType: 'application/json', body: '[]',
  }));
  await page.route('http://127.0.0.1:16888/info', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ip: '192.0.2.10', port: 16888, ...info() }),
  }));
  await page.route('http://127.0.0.1:16888/pair/reset', (route) => {
    resets++;
    token = 'def456';
    code = '5678';
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"reset":true}' });
  });
  await page.addInitScript(() => {
    class FakePalmServiceBridge {
      onservicecallback: ((message: string) => void) | null = null;
      call(uri: string): void {
        const method = uri.slice(uri.lastIndexOf('/') + 1);
        const response = method === 'start' ? { running: true, port: 16888 }
          : method === 'serviceEvents' ? { subscribed: true }
            : { returnValue: false, errorText: 'unmocked method: ' + method };
        setTimeout(() => this.onservicecallback?.(JSON.stringify(response)), 0);
      }
      cancel(): void { this.onservicecallback = null; }
    }
    (window as unknown as { PalmServiceBridge?: unknown }).PalmServiceBridge = FakePalmServiceBridge;
  });
  return { resets: () => resets };
}

async function pressBack(page: Page): Promise<void> {
  await page.evaluate(() =>
    document.dispatchEvent(new KeyboardEvent('keydown', { keyCode: 461, bubbles: true })));
}

test('the player menu shows the phone remote QR code and returns on Back', async ({ page }) => {
  await fakeService(page);
  await routePlaylist(page);
  await routeLiveManifest(page);
  await neuterVideo(page);
  await seedPlaylist(page);
  await page.goto('/');
  await liveLoaded(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-player')).toBeVisible();

  const menu = page.locator('#player-menu');
  await dismissPlayerOsd(page);
  await page.keyboard.press('ArrowRight');
  await expect(menu).toHaveClass(/visible/);
  const row = menu.locator('.menu-item[data-menu-action="__phone_open__"]');
  await expect(row).toHaveText('Phone Remote');
  const rows = menu.locator('.menu-item');
  const index = await rows.evaluateAll(items =>
    items.findIndex(item => item.getAttribute('data-menu-action') === '__phone_open__'));
  for (let i = 0; i < index; i++) await page.keyboard.press('ArrowDown');
  await expect(row).toHaveClass(/focused/);
  await page.keyboard.press('Enter');

  await expect(page.locator('[data-ring-owner]')).toHaveAttribute('data-focus-scope', 'player.menu:phone');
  await expect(menu.locator('.menu-phone-qr')).toBeVisible();
  await expect(menu.locator('.menu-phone-value')).toHaveText(['http://192.0.2.10:16888', '1234']);
  await expect(menu.locator('.menu-header h2')).toHaveText('Phone Remote');
  await expect(page.locator('.focused')).toHaveCount(1);
  // Read together: the panel may still be sliding in.
  const inside = await menu.evaluate((panel) => {
    const outer = panel.getBoundingClientRect();
    const qr = panel.querySelector('.menu-phone-qr')!.getBoundingClientRect();
    return qr.left >= outer.left && qr.right <= outer.right;
  });
  expect(inside).toBe(true);

  await pressBack(page);
  await expect(page.locator('[data-ring-owner]')).toHaveAttribute('data-focus-scope', 'player.menu:main');
  await expect(menu).toHaveClass(/visible/);
});

test('the pairing code stays on screen in the longest locale at text size 150', async ({ page }) => {
  await fakeService(page);
  await routePlaylist(page);
  await routeLiveManifest(page);
  await neuterVideo(page);
  await seedPlaylist(page);
  await page.addInitScript(() => {
    localStorage.setItem('iptv_locale', JSON.stringify('ru'));
    localStorage.setItem('iptv_text_size', JSON.stringify('150'));
  });
  await page.goto('/');
  await liveLoaded(page);
  await page.keyboard.press('Enter');
  await expect(page.locator('#view-player')).toBeVisible();
  const menu = page.locator('#player-menu');
  await dismissPlayerOsd(page);
  await page.keyboard.press('ArrowRight');
  await expect(menu).toHaveClass(/visible/);
  await menu.locator('.menu-item[data-menu-action="__phone_open__"]').click();
  await expect(menu.locator('.menu-phone-code')).toHaveText('1234');
  await page.mouse.move(1700, 300);
  const box = await menu.evaluate((panel) => {
    const list = panel.querySelector('.menu-items')!.getBoundingClientRect();
    const code = panel.querySelector('.menu-phone-code')!.getBoundingClientRect();
    const qr = panel.querySelector('.menu-phone-qr')!.getBoundingClientRect();
    return { code: code.bottom, list: list.bottom, qr: qr.height, scale: getComputedStyle(document.documentElement).getPropertyValue('--font-scale') };
  });
  expect(box.code, JSON.stringify(box)).toBeLessThanOrEqual(Math.min(box.list, 1080));
});

test('Reset pairing in Settings shows the new pairing code', async ({ page }) => {
  const service = await fakeService(page);
  await routePlaylist(page);
  await seedPlaylist(page);
  await page.goto('/');
  await liveLoaded(page);
  await enterTab(page, 'settings');
  const device = page.locator('#setup-info');
  await expect(device.locator('.setup-pairing-code')).toHaveText('1234');
  const widths = await page.evaluate(() => [
    document.querySelector('#setup-info .setup-qr')!.getBoundingClientRect().width,
    document.querySelector('#reset-pairing')!.getBoundingClientRect().width,
  ]);
  expect(widths[1]).toBe(widths[0]);

  await page.locator('#reset-pairing').click();
  const prompt = page.locator('.confirmation-prompt');
  await expect(prompt).toContainText('Reset pairing?');
  expect(service.resets()).toBe(0);
  await prompt.locator('button', { hasText: 'Reset' }).click();
  await expect(device.locator('.setup-pairing-code')).toHaveText('5678');
  await expect(page.locator('.toast').last()).toContainText('All phones and computers need to pair again');
  expect(service.resets()).toBe(1);
  await expect(device.locator('.setup-qr')).toHaveAttribute('alt', /token=def456/);
});
