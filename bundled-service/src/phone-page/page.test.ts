// @vitest-environment node

import { JSDOM, VirtualConsole, type DOMWindow } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import ISO6391 from 'iso-639-1';
import { buildPhonePage, loadMessages } from '../../../scripts/build-phone-page.mjs';

const PAGE_HTML = buildPhonePage();

// Reselecting the Setup tab rereads the TV's setup state, as the page's
// periodic refresh does.
async function refreshSetupTab(dom: JSDOM): Promise<void> {
  dom.window.document.querySelector<HTMLElement>('[data-tab="setup"]')!.click();
  await new Promise(resolve => setTimeout(resolve, 0));
}

function response(data: unknown, status = 200): {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
} {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

describe('phone page setup', () => {
  it('switches language from the globe menu and saves it in a cookie', () => {
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host:1234/',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
      },
    });

    const trigger = dom.window.document.querySelector<HTMLButtonElement>('#language-trigger')!;
    trigger.click();
    const option = dom.window.document.querySelector<HTMLButtonElement>(
      '[data-locale="zh-CN"]',
    )!;
    option.click();

    expect(dom.window.document.documentElement.lang).toBe('zh-CN');
    expect(dom.window.document.querySelector('.pair-title')!.textContent).toBe('连接电视');
    expect(dom.window.document.querySelector('#language-current')!.textContent).toBe('ZH');
    expect(dom.window.document.querySelector('[data-message="programGuideSources"]')!.textContent)
      .toBe('手动 XMLTV 源');
    expect(dom.window.document.cookie).toContain('iptv_setup_locale=zh-CN');
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    dom.window.close();
  });

  it('relabels the sources list at once when the language changes', async () => {
    let stateReads = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url.indexOf('/setup-state?token=abc123') === 0) {
        stateReads += 1;
        // The TV is busy after the first read; the page relabels without it.
        if (stateReads > 1) return new Promise(() => {});
        return Promise.resolve(response({
          playlists: [], xtreamAccounts: [], uploadedPlaylists: [], manualEpgSources: [],
        }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const doc = dom.window.document;
    const messages = loadMessages() as Record<string, Record<string, string>>;
    expect(doc.querySelector('.configured-empty')!.textContent).toBe(messages.en.noConfiguredSources);

    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    doc.querySelector<HTMLButtonElement>('[data-locale="zh-CN"]')!.click();
    expect(doc.querySelector('.configured-empty')!.textContent).toBe(messages['zh-CN'].noConfiguredSources);
    dom.window.close();
  });

  it('keeps what was just saved when the language changes before the TV answers again', async () => {
    let stateReads = 0;
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([{ id: 'u1', name: 'One', count: 2, createdAt: 1, url: 'http://host/uploads/u1.m3u' }]));
      if (url.indexOf('/setup-state?token=abc123') === 0) {
        stateReads += 1;
        // After the save the TV is busy and doesn't answer.
        if (stateReads > 1) return Promise.resolve(response({ error: 'busy' }, 503));
        return Promise.resolve(response({
          playlists: [], xtreamAccounts: [], uploadedPlaylists: [], manualEpgSources: [], onlineSubtitles: {},
          ai: { baseUrl: 'http://old.test/v1', model: 'm', apiKeyConfigured: false, extraHeadersConfigured: false },
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') return Promise.resolve(response({ id: 7 }, 201));
      if (url === '/setup-actions/7?token=abc123') return Promise.resolve(response({ id: 7, pending: false }));
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const doc = dom.window.document;
    const form = doc.querySelector<HTMLFormElement>('.config-fields[data-action="ai"]')!;
    const baseUrl = form.querySelector<HTMLInputElement>('[name="baseUrl"]')!;
    baseUrl.value = 'http://new.test/v1';
    baseUrl.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 5; i += 1) await new Promise(resolve => setTimeout(resolve, 0));

    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    doc.querySelector<HTMLButtonElement>('[data-locale="zh-CN"]')!.click();
    expect(baseUrl.value).toBe('http://new.test/v1');
    // The uploaded playlist relabels too.
    await new Promise(resolve => setTimeout(resolve, 0));
    const zh = (loadMessages() as Record<string, Record<string, Record<string, string>>>)['zh-CN'];
    expect(doc.querySelector('#list .size')!.textContent).toContain(zh.channelCount.other.replace('{count}', '2'));
    dom.window.close();
  });

  it('relabels uploads on a language change before the TV has sent its setup', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([{ id: 'u1', name: 'One', count: 2, createdAt: 1, url: 'http://host/uploads/u1.m3u' }]));
      // The TV app isn't answering.
      if (url.indexOf('/setup-state') === 0) return Promise.resolve(response({ error: 'busy' }, 503));
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const doc = dom.window.document;
    // Leave Setup, so the language change does not refetch the TV's state.
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    doc.querySelector<HTMLButtonElement>('[data-locale="zh-CN"]')!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
    const zh = (loadMessages() as Record<string, Record<string, Record<string, string>>>)['zh-CN'];
    expect(doc.querySelector('#list .size')!.textContent).toContain(zh.channelCount.other.replace('{count}', '2'));
    dom.window.close();
  });

  it('relabels save and upload results when the language changes', async () => {
    const fetchMock = vi.fn((url: string, options?: { method?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url.indexOf('/setup-state?token=abc123') === 0) {
        return Promise.resolve(response({ playlists: [], xtreamAccounts: [], uploadedPlaylists: [], manualEpgSources: [], onlineSubtitles: {} }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') return Promise.resolve(response({ id: 3 }, 201));
      if (url === '/setup-actions/3?token=abc123') return Promise.resolve(response({ id: 3, pending: false }));
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        // An upload the service takes at once.
        window.XMLHttpRequest = class {
          upload = {};
          status = 200;
          responseText = JSON.stringify({ id: 'a', name: 'a.m3u', count: 1 });
          onload: (() => void) | null = null;
          open() {}
          setRequestHeader() {}
          send() { setTimeout(() => this.onload && this.onload(), 0); }
          abort() {}
        } as unknown as typeof window.XMLHttpRequest;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const doc = dom.window.document;
    const form = doc.querySelector<HTMLFormElement>('.config-fields[data-action="online-subtitles"]')!;
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    const drop = new dom.window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [new dom.window.File(['#EXTM3U'], 'a.m3u')] } });
    doc.dispatchEvent(drop);
    for (let i = 0; i < 6; i += 1) await new Promise(resolve => setTimeout(resolve, 0));
    const messages = loadMessages() as Record<string, Record<string, string>>;
    const status = form.querySelector('.config-status')!;
    const uploaded = doc.querySelector('#list .item .msg')!;
    expect(status.textContent).toBe(messages.en.savedToTv);
    expect(uploaded.textContent).toBe(messages.en.success);

    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    doc.querySelector<HTMLButtonElement>('[data-locale="zh-CN"]')!.click();
    expect(status.textContent).toBe(messages['zh-CN'].savedToTv);
    expect(uploaded.textContent).toBe(messages['zh-CN'].success);
    dom.window.close();
  });

  it('relabels every tab after a language change once a playlist is uploaded', () => {
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host:1234/',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
      },
    });
    const doc = dom.window.document;
    // An upload replaces the list's "No playlists yet" row.
    doc.querySelector('#list .empty')!.remove();

    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    doc.querySelector<HTMLButtonElement>('[data-locale="zh-CN"]')!.click();

    const zh = (loadMessages() as Record<string, Record<string, string>>)['zh-CN'];
    expect(doc.querySelector('.search-submit')!.getAttribute('aria-label')).toBe(zh.tabSearch);
    expect(doc.activeElement).toBe(doc.querySelector('#language-trigger'));
    dom.window.close();
  });

  it('defines every English message in every locale', () => {
    const messages = loadMessages() as Record<string, Record<string, string | Record<string, string>>>;
    const englishKeys = Object.keys(messages.en).sort();
    for (const [locale, text] of Object.entries(messages)) {
      expect(Object.keys(text).sort(), locale).toEqual(englishKeys);
      const rules = new Intl.PluralRules(locale);
      const forms = text.channelCount as Record<string, string>;
      // A lone `other` form is deliberate for languages whose nouns don't inflect after numbers.
      if (Object.keys(forms).length === 1) {
        expect(forms.other, locale).toContain('{count}');
        continue;
      }
      for (let n = 0; n <= 200; n += 1) {
        const category = rules.select(n);
        expect(forms[category], `${locale}:${n}:${category}`).toContain('{count}');
      }
    }
  });

  it('connects automatically after the fourth pairing digit', async () => {
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url === '/pair' && options?.method === 'POST') {
        return Promise.resolve(response({ token: 'paired-token' }));
      }
      if (url === '/setup-state?token=paired-token') {
        return Promise.resolve(response({
          playlists: [],
          xtreamAccounts: [],
          manualEpgSources: [],
        }));
      }
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });

    const code = dom.window.document.querySelector<HTMLInputElement>('#pair-code')!;
    code.value = '1234';
    code.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(Array.from(dom.window.document.querySelectorAll('.pair-slot'))
      .map(slot => slot.textContent)).toEqual(['1', '2', '3', '4']);
    await new Promise(resolve => setTimeout(resolve, 0));

    const request = fetchMock.mock.calls.find(call => call[0] === '/pair');
    expect(JSON.parse(String(request![1]?.body))).toEqual({ code: '1234' });
    expect(dom.window.document.querySelector<HTMLElement>('#pair-card')!.hidden).toBe(true);
    expect(dom.window.document.querySelector<HTMLElement>('#setup-card')!.hidden).toBe(false);
    expect(dom.window.document.querySelector('[data-message="programGuideSources"]')!.textContent)
      .toBe('Manual XMLTV sources');
    expect(dom.window.document.querySelector('.epg-source-empty')?.textContent)
      .toBe('No EPG sources added yet');
    dom.window.close();
  });

  it('submits a playlist with the QR token and waits for TV acknowledgement', async () => {
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({
          playlists: [],
          xtreamAccounts: [],
          manualEpgSources: [],
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        return Promise.resolve(response({ id: 7, type: 'playlist' }, 201));
      }
      if (url === '/setup-actions/7?token=abc123') {
        return Promise.resolve(response({ id: 7, pending: false }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const errors: Error[] = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on('jsdomError', error => errors.push(error));
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      virtualConsole,
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });

    const form = dom.window.document.querySelector<HTMLFormElement>(
      '.config-fields[data-action="playlist"]',
    )!;
    form.querySelector<HTMLInputElement>('[name="name"]')!.value = 'Alpha';
    form.querySelector<HTMLInputElement>('[name="url"]')!.value = 'http://host/a.m3u';
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));

    const post = fetchMock.mock.calls.find(call => call[0] === '/setup-actions?token=abc123');
    expect(post).toBeDefined();
    expect(JSON.parse(String(post![1]?.body))).toEqual({
      type: 'playlist',
      name: 'Alpha',
      url: 'http://host/a.m3u',
    });
    expect(form.querySelector('.config-status')!.textContent).toBe('Saved on TV');
    expect(form.querySelector<HTMLInputElement>('[name="url"]')!.value).toBe('');
    expect(errors).toEqual([]);
    dom.window.close();
  });

  it('renders synchronized sources and removes an Xtream account by id', async () => {
    let removed = false;
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({
          playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a.m3u' }],
          xtreamAccounts: removed
            ? []
            : [{ id: 'x1', name: 'host', serverUrl: 'http://host', username: 'u1' }],
          manualEpgSources: [{
            url: 'http://host/epg.xml',
            playlistIds: ['p1'],
          }],
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        return Promise.resolve(response({ id: 9, type: 'remove-source' }, 201));
      }
      if (url === '/setup-actions/9?token=abc123') {
        removed = true;
        return Promise.resolve(response({ id: 9, pending: false }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(dom.window.document.querySelectorAll('.configured-item')).toHaveLength(2);
    expect(dom.window.document.querySelectorAll('.epg-source-row')).toHaveLength(1);
    expect(Array.from(dom.window.document.querySelectorAll('.epg-scope-option.selected'))
      .map(option => option.textContent)).toEqual(['Alpha']);
    expect(dom.window.document.querySelector('#configured-list')!.textContent)
      .not.toContain('password');
    const buttons = dom.window.document.querySelectorAll<HTMLButtonElement>('.configured-remove');
    expect(buttons).toHaveLength(2);
    buttons[1].click();
    await new Promise(resolve => setTimeout(resolve, 0));

    const post = fetchMock.mock.calls.find(call =>
      call[0] === '/setup-actions?token=abc123' && call[1]?.method === 'POST');
    expect(JSON.parse(String(post![1]?.body))).toEqual({
      type: 'remove-source',
      sourceId: 'x1',
    });
    expect(dom.window.document.querySelector('#configured-list')!.textContent)
      .not.toContain('host · u1');
    dom.window.close();
  });

  it('submits ordered EPG sources with playlist scopes', async () => {
    const posts: unknown[] = [];
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({
          playlists: [
            { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u' },
            { id: 'p2', name: 'Bravo', url: 'http://host/b.m3u' },
          ],
          xtreamAccounts: [],
          manualEpgSources: [
            { url: 'http://host/a.xml', playlistIds: ['p1'] },
            { url: 'http://host/b.xml', playlistIds: [] },
          ],
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        posts.push(JSON.parse(String(options.body)));
        return Promise.resolve(response({ id: 30, type: 'manual-epg-sources' }, 201));
      }
      if (url === '/setup-actions/30?token=abc123') {
        return Promise.resolve(response({ id: 30, pending: false }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    const rows = dom.window.document.querySelectorAll<HTMLElement>('.epg-source-row');
    rows[0].querySelector<HTMLButtonElement>('.epg-source-control.down')!.click();
    const reordered = dom.window.document.querySelectorAll<HTMLElement>('.epg-source-row');
    expect(reordered[0].querySelector<HTMLInputElement>('.epg-url-input')!.value)
      .toBe('http://host/b.xml');
    const alpha = Array.from(reordered[0].querySelectorAll<HTMLButtonElement>(
      '.epg-scope-option',
    )).find(option => option.textContent === 'Alpha')!;
    alpha.click();

    dom.window.document.querySelector<HTMLFormElement>('#epg-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(posts).toEqual([{
      type: 'manual-epg-sources',
      sources: [
        { url: 'http://host/b.xml', playlistIds: ['p1'] },
        { url: 'http://host/a.xml', playlistIds: ['p1'] },
      ],
    }]);
    dom.window.close();
  });

  it('rejects duplicate EPG URLs before submitting', async () => {
    const posts: unknown[] = [];
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({
          playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a.m3u' }],
          xtreamAccounts: [],
          manualEpgSources: [
            { url: 'http://host/a.xml', playlistIds: ['p1'] },
            { url: 'http://host/b.xml', playlistIds: [] },
          ],
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        posts.push(JSON.parse(String(options.body)));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    const inputs = dom.window.document.querySelectorAll<HTMLInputElement>('.epg-url-input');
    inputs[1].value = inputs[0].value;
    inputs[1].dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    dom.window.document.querySelector<HTMLFormElement>('#epg-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(posts).toEqual([]);
    expect(dom.window.document.querySelector('#epg-form .config-status')?.textContent)
      .toBe('Each EPG source must use a unique URL.');
    expect(dom.window.document.activeElement).toBe(inputs[1]);
    dom.window.close();
  });

  it('does not overwrite unsaved EPG scope changes during state refresh', async () => {
    let stateRequests = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        stateRequests += 1;
        return Promise.resolve(response({
          playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a.m3u' }],
          xtreamAccounts: [],
          manualEpgSources: [{
            url: 'http://host/epg.xml',
            playlistIds: ['p1'],
          }],
        }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    const alpha = Array.from(dom.window.document.querySelectorAll<HTMLButtonElement>(
      '.epg-scope-option',
    )).find(option => option.textContent === 'Alpha')!;
    alpha.click();
    expect(Array.from(dom.window.document.querySelectorAll('.epg-scope-option.selected'))
      .map(option => option.textContent)).toEqual(['All playlists']);
    const input = dom.window.document.querySelector<HTMLInputElement>('.epg-url-input')!;
    input.focus();

    await refreshSetupTab(dom);

    expect(stateRequests).toBeGreaterThanOrEqual(2);
    expect(dom.window.document.querySelector('.epg-url-input')).toBe(input);
    expect(dom.window.document.activeElement).toBe(input);
    expect(Array.from(dom.window.document.querySelectorAll('.epg-scope-option.selected'))
      .map(option => option.textContent)).toEqual(['All playlists']);
    dom.window.close();
  });

  it('reconciles dirty EPG scopes when playlists change', async () => {
    let stateRequests = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        stateRequests += 1;
        return Promise.resolve(response({
          playlists: stateRequests === 1
            ? [
              { id: 'p1', name: 'Alpha', url: 'http://host/a.m3u' },
              { id: 'p2', name: 'Bravo', url: 'http://host/b.m3u' },
            ]
            : [
              { id: 'p2', name: 'Bravo', url: 'http://host/b.m3u' },
              { id: 'p3', name: 'Charlie', url: 'http://host/c.m3u' },
            ],
          xtreamAccounts: [],
          manualEpgSources: [{
            url: 'http://host/epg.xml',
            playlistIds: ['p1'],
          }],
        }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    const input = dom.window.document.querySelector<HTMLInputElement>('.epg-url-input')!;
    input.value = 'http://host/unsaved.xml';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    input.focus();

    await refreshSetupTab(dom);

    expect(dom.window.document.querySelector('.epg-url-input')).toBe(input);
    expect(input.value).toBe('http://host/unsaved.xml');
    expect(dom.window.document.activeElement).toBe(input);
    expect(Array.from(dom.window.document.querySelectorAll('.epg-scope-option'))
      .map(option => option.textContent)).toEqual([
      'All playlists',
      'Bravo',
      'Charlie',
    ]);
    expect(Array.from(dom.window.document.querySelectorAll('.epg-scope-option.selected'))
      .map(option => option.textContent)).toEqual(['All playlists']);
    dom.window.close();
  });

  it('toggles URL, Xtream, and uploaded sources through setup actions', async () => {
    let nextId = 20;
    const posts: unknown[] = [];
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) {
        return Promise.resolve(response([
          { id: 'upload-1', name: 'Uploaded', count: 2, createdAt: 1 },
        ]));
      }
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({
          playlists: [{ id: 'p1', name: 'Alpha', url: 'http://host/a.m3u' }],
          xtreamAccounts: [{
            id: 'x1',
            name: 'host',
            serverUrl: 'http://host',
            username: 'u1',
            enabled: false,
          }],
          uploadedPlaylists: [{
            id: 'u1',
            uploadId: 'upload-1',
            enabled: false,
          }],
          manualEpgSources: [],
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        posts.push(JSON.parse(String(options.body)));
        return Promise.resolve(response({
          id: nextId++,
          type: 'set-source-enabled',
        }, 201));
      }
      if (url.indexOf('/setup-actions/') === 0) {
        return Promise.resolve(response({ pending: false }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    const switches = dom.window.document.querySelectorAll<HTMLButtonElement>('.source-switch');
    expect(switches).toHaveLength(3);
    expect(Array.from(switches).map(button => button.getAttribute('aria-pressed')))
      .toEqual(['true', 'false', 'false']);
    switches.forEach(button => button.click());
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(posts).toEqual([
      { type: 'set-source-enabled', sourceId: 'p1', enabled: false },
      { type: 'set-source-enabled', sourceId: 'x1', enabled: true },
      { type: 'set-source-enabled', sourceId: 'u1', enabled: true },
    ]);
    dom.window.close();
  });

  it('restores a subtitle choice and sends only the selected code, never the query or menu marker', async () => {
    const saved = ISO6391.getCode('Swedish');
    const next = ISO6391.getCode('Dutch');
    const posts: string[] = [];
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        window.fetch = (async (url: string, options?: { body?: string }) => {
          if (options?.body) {
            posts.push(options.body);
            return response({ id: 12, type: 'online-subtitles' }, 201);
          }
          if (url.startsWith('/uploads')) return response([]);
          if (url.startsWith('/setup-actions/')) return response({ id: 12, pending: false });
          return response({ playlists: [], xtreamAccounts: [], manualEpgSources: [],
            onlineSubtitles: { preferredLanguage: saved } });
        }) as typeof window.fetch;
      },
    });
    try {
      await refreshSetupTab(dom);
      const form = dom.window.document.querySelector<HTMLFormElement>('[data-action="online-subtitles"]')!;
      const select = form.querySelector<HTMLSelectElement>('[name="preferredLanguage"]')!;
      expect(select.selectedOptions[0].textContent).toBe(ISO6391.getNativeName(saved));
      expect(select.querySelector('[value="pt-BR"]')?.textContent).toBe('Português (Brasil)');
      select.value = 'more';
      select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      const input = form.querySelector<HTMLInputElement>('#subtitle-language-search')!;
      expect(form.querySelector('[data-language-choice="pt-BR"]')).toBeNull();
      expect(form.querySelector('[data-language-choice="zh"]')).toBeNull();
      expect(form.querySelector('[data-language-choice="pt-PT"]')?.textContent).toBe('Português (Portugal)');
      const submit = () => form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      input.value = next;
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      expect(form.querySelector(`[data-language-choice="${next}"]`)).toBeNull();
      submit();
      expect(posts).toEqual([]);
      input.value = 'DUT';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      await refreshSetupTab(dom);
      const choice = form.querySelector<HTMLButtonElement>('[data-language-choice]')!;
      expect(choice.textContent).toBe(ISO6391.getNativeName(next));
      choice.focus();
      choice.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(select.value).toBe(next);
      expect(form.querySelector<HTMLElement>('#subtitle-language-editor')!.hidden).toBe(true);
      expect(dom.window.document.activeElement).not.toBe(select);
      expect(select.selectedOptions[0].textContent).toBe(ISO6391.getNativeName(next));
      submit();
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      expect(JSON.parse(posts[0]).preferredLanguage).toBe(next);
    } finally {
      dom.window.close();
    }
  });

  it('puts back an unanswered More languages when the search moves to the other select', async () => {
    const posts: string[] = [];
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        window.fetch = (async (url: string, options?: { body?: string }) => {
          if (options?.body) {
            posts.push(options.body);
            return response({ id: 12, type: 'online-subtitles' }, 201);
          }
          if (url.startsWith('/uploads')) return response([]);
          if (url.startsWith('/setup-actions/')) return response({ id: 12, pending: false });
          return response({ playlists: [], xtreamAccounts: [], manualEpgSources: [],
            onlineSubtitles: { preferredLanguage: 'fr', audioLanguage: 'original' } });
        }) as typeof window.fetch;
      },
    });
    try {
      await refreshSetupTab(dom);
      const form = dom.window.document.querySelector<HTMLFormElement>('[data-action="online-subtitles"]')!;
      const subtitle = form.querySelector<HTMLSelectElement>('[name="preferredLanguage"]')!;
      const audio = form.querySelector<HTMLSelectElement>('[name="audioLanguage"]')!;
      const pick = (select: HTMLSelectElement, value: string) => {
        select.value = value;
        select.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
      };
      pick(subtitle, 'de');
      pick(subtitle, 'more');
      pick(audio, 'more');
      expect(subtitle.value).toBe('de');
      pick(audio, 'en');
      expect(form.querySelector<HTMLElement>('#subtitle-language-editor')!.hidden).toBe(true);
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      await vi.waitFor(() => expect(posts).toHaveLength(1));
      expect(JSON.parse(posts[0])).toMatchObject({ preferredLanguage: 'de', audioLanguage: 'en' });
    } finally {
      dom.window.close();
    }
  });

  it('masks saved subtitle credentials and clears one on a single delete', async () => {
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({
          playlists: [],
          xtreamAccounts: [],
          manualEpgSources: [],
          onlineSubtitles: {
            preferredLanguage: '',
            subdlConfigured: true,
            assrtConfigured: false,
            opensubtitlesConfigured: true,
            opensubtitlesApiKeyConfigured: true,
            opensubtitlesPasswordConfigured: true,
            opensubtitlesUsername: 'u1',
          },
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        return Promise.resolve(response({ id: 12, type: 'online-subtitles' }, 201));
      }
      if (url === '/setup-actions/12?token=abc123') {
        return Promise.resolve(response({ id: 12, pending: false }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    const form = dom.window.document.querySelector<HTMLFormElement>(
      '.config-fields[data-action="online-subtitles"]',
    )!;
    const subdl = form.querySelector<HTMLInputElement>('[name="subdlApiKey"]')!;
    expect(subdl.value).toBe('********');
    expect(form.querySelector<HTMLInputElement>('[name="opensubtitlesUsername"]')!.value)
      .toBe('u1');
    subdl.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
      key: 'Backspace',
      bubbles: true,
      cancelable: true,
    }));
    expect(subdl.value).toBe('');
    const password = form.querySelector<HTMLInputElement>(
      '[name="opensubtitlesPassword"]',
    )!;
    password.value = 'p1';
    password.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));

    const post = fetchMock.mock.calls.find(call =>
      call[0] === '/setup-actions?token=abc123' && call[1]?.method === 'POST');
    expect(JSON.parse(String(post![1]?.body))).toEqual({
      type: 'online-subtitles',
      preferredLanguage: '',
      audioLanguage: '',
      hideSameLanguageSubtitles: true,
      subdlApiKey: '',
      opensubtitles: { password: 'p1' },
    });
    expect(dom.window.document.querySelector('#subtitle-state')!.textContent)
      .toBe('SubDL: Configured · Assrt: Built-in access · OpenSubtitles: Configured');
    expect(password.value).toBe('********');
    dom.window.close();
  });

  it('shows the TV\'s AI endpoint with masked secrets and sends only what changed', async () => {
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({
          playlists: [],
          xtreamAccounts: [],
          manualEpgSources: [],
          onlineSubtitles: {},
          ai: {
            baseUrl: 'http://host:8080/v1',
            model: 'm1',
            apiKeyConfigured: true,
            extraHeadersConfigured: false,
          },
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        return Promise.resolve(response({ id: 13, type: 'ai' }, 201));
      }
      if (url === '/setup-actions/13?token=abc123') {
        return Promise.resolve(response({ id: 13, pending: false }));
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    const form = dom.window.document.querySelector<HTMLFormElement>('.config-fields[data-action="ai"]')!;
    const field = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
    expect(field('baseUrl').value).toBe('http://host:8080/v1');
    expect(field('aiModel').value).toBe('m1');
    expect(field('aiApiKey').value).toBe('********');
    expect(field('aiExtraHeaders').value).toBe('');
    expect(form.querySelector('[data-message="aiIntro"]')!.textContent)
      .toBe('Optional features powered by an AI model you choose, such as AI search and translation. '
        + 'After saving, turn on “Use AI features” in the TV’s settings, which also explain what each feature sends.');
    expect(form.querySelector('[data-message="aiServerHint"]')!.textContent)
      .toBe('Works with any OpenAI-compatible server, such as an online AI service or a local model on your home network.');
    const typeUrl = (value: string) => {
      field('baseUrl').value = value;
      field('baseUrl').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    };
    // Another server clears the masked key; coming back restores the mask.
    typeUrl('192.168.1.5:8080/v1');
    expect(field('aiApiKey').value).toBe('');
    typeUrl('host:8080/v1');
    expect(field('aiApiKey').value).toBe('********');
    field('aiModel').value = 'm2';
    field('aiModel').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    // A pasted full endpoint keeps only its base.
    typeUrl('192.168.1.5:8080/v1/chat/completions/');
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));

    const post = fetchMock.mock.calls.find(call =>
      call[0] === '/setup-actions?token=abc123' && call[1]?.method === 'POST');
    expect(JSON.parse(String(post![1]?.body))).toEqual({
      type: 'ai',
      baseUrl: 'http://192.168.1.5:8080/v1',
      model: 'm2',
    });
    dom.window.close();
  });

  it('hides the TV\'s key when the phone clears Server URL, and shows no stale mask after saving', async () => {
    let state = {
      baseUrl: 'http://ai.test/v1',
      model: 'm1',
      apiKeyConfigured: true,
      extraHeadersConfigured: false,
    };
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({
          playlists: [], xtreamAccounts: [], manualEpgSources: [], onlineSubtitles: {}, ai: state,
        }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        const body = JSON.parse(String(options.body)) as { baseUrl: string };
        state = { ...state, baseUrl: body.baseUrl, apiKeyConfigured: false };
        return Promise.resolve(response({ id: 15, type: 'ai' }, 201));
      }
      if (url === '/setup-actions/15?token=abc123') return Promise.resolve(response({ id: 15, pending: false }));
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const form = dom.window.document.querySelector<HTMLFormElement>('.config-fields[data-action="ai"]')!;
    const field = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`)!;
    const typeUrl = (value: string) => {
      field('baseUrl').value = value;
      field('baseUrl').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    };
    // An empty address is no server, so the key doesn't stay with it.
    typeUrl('');
    expect(field('aiApiKey').value).toBe('');
    typeUrl('ai.test/v1');
    expect(field('aiApiKey').value).toBe('********');

    typeUrl('http://other.lan:8080/v1');
    expect(field('aiApiKey').value).toBe('');
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));
    typeUrl('http://other.lan:8080/v1/');
    expect(field('aiApiKey').value).toBe('');
    dom.window.close();
  });

  it('still sends a key the user deleted, and rechecks the mask when the TV state changes', async () => {
    let state = { baseUrl: 'http://host:8080/v1', model: 'm1', apiKeyConfigured: true, extraHeadersConfigured: false };
    const posts: unknown[] = [];
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url === '/setup-state?token=abc123') {
        return Promise.resolve(response({ playlists: [], xtreamAccounts: [], manualEpgSources: [], onlineSubtitles: {}, ai: state }));
      }
      if (url === '/setup-actions?token=abc123' && options?.method === 'POST') {
        posts.push(JSON.parse(String(options.body)));
        return Promise.resolve(response({ id: 16, type: 'ai' }, 201));
      }
      if (url === '/setup-actions/16?token=abc123') return Promise.resolve(response({ id: 16, pending: false }));
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        window.HTMLFormElement.prototype.reportValidity = () => true;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const form = dom.window.document.querySelector<HTMLFormElement>('.config-fields[data-action="ai"]')!;
    const field = (name: string) => form.querySelector<HTMLInputElement>(`[name="${name}"]`)!;

    // A deliberate delete still clears the TV's key.
    field('aiApiKey').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true }));
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts[0]).toMatchObject({ apiKey: '' });

    // While the phone types server B, the TV saves B with its own key. The
    // next poll must show that key as configured, and a save must keep it.
    posts.length = 0;
    field('baseUrl').value = 'http://other.lan:8080/v1';
    field('baseUrl').dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    state = { ...state, baseUrl: 'http://other.lan:8080/v1', apiKeyConfigured: true };
    await refreshSetupTab(dom);
    expect(field('aiApiKey').value).toBe('********');
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(posts[0]).not.toHaveProperty('apiKey');
    dom.window.close();
  });
});

const OFFLINE = Symbol('offline');
const BUSY = Symbol('busy');

describe('phone remote tabs', () => {
  type Sent = { type: string; [field: string]: unknown };

  function remotePage(
    state: Record<string, unknown>,
    replies: (command: Sent) => unknown = () => ({ ok: true }),
    prepare: (window: DOMWindow) => void = () => {},
    setup: Record<string, unknown> = {},
  ) {
    const sent: Sent[] = [];
    const intervals: Array<{ run: () => void; ms: number }> = [];
    let served = false;
    let waiting: ((reply: unknown) => void) | null = null;
    let version = 1;
    // Answers the open long-poll with a new state from the TV.
    const pushState = (next: Record<string, unknown>) => {
      const answer = waiting;
      waiting = null;
      if (answer) answer(response({ version: ++version, state: next }));
    };
    const fetchMock = vi.fn((url: string, options?: { method?: string; body?: string }) => {
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      if (url.indexOf('/setup-state?token=abc123') === 0) {
        return Promise.resolve(response({ playlists: [], xtreamAccounts: [], manualEpgSources: [], ...setup }));
      }
      if (url.indexOf('/companion/state') === 0) {
        // The first read answers; the long-poll that follows stays open.
        if (served) return new Promise((resolve) => { waiting = resolve; });
        served = true;
        return Promise.resolve(response({ version: 1, state }));
      }
      if (url === '/companion/command?token=abc123' && options?.method === 'POST') {
        const command = JSON.parse(String(options.body)) as Sent;
        sent.push(command);
        // A reply of OFFLINE stands for a TV the phone can't reach; a promise
        // answers when the test says so.
        const answer = (reply: unknown) => (reply === OFFLINE ? Promise.reject(new TypeError('Failed to fetch'))
          : Promise.resolve(reply === BUSY ? response({ ok: false, error: 'busy' }, 429) : response(reply)));
        const reply = replies(command);
        return reply instanceof Promise ? reply.then(answer) : answer(reply);
      }
      return Promise.resolve(response({ error: 'unexpected request' }, 500));
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/?token=abc123',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.fetch = fetchMock as unknown as typeof window.fetch;
        const setInterval = window.setInterval.bind(window);
        window.setInterval = ((run: () => void, ms: number) => {
          intervals.push({ run, ms });
          return setInterval(run, ms);
        }) as typeof window.setInterval;
        prepare(window);
      },
    });
    return { dom, sent, intervals, fetchMock, pushState, doc: dom.window.document };
  }

  const tick = () => new Promise(resolve => setTimeout(resolve, 0));

  const STATE = {
    section: 'live',
    playing: { kind: 'live', title: '<img src=x onerror=alert(1)>Alpha', detail: 'Bravo', paused: false },
    audio: [
      { index: 0, label: 'Track 1', active: true, available: true },
      { index: 1, label: 'Track 2', active: false, available: true },
    ],
    subtitles: [{ index: 0, label: 'Track 3', active: false, available: true }],
    recent: [{ key: 'ch1', name: 'Charlie', detail: '' }],
    favorites: [],
    catalog: false,
    ai: false,
  };

  it('opens on Setup the first time and remembers the remote tab', async () => {
    const { dom, doc } = remotePage(STATE);
    await tick();
    expect(doc.querySelector<HTMLElement>('#app-tabs')!.hidden).toBe(false);
    expect(doc.querySelector<HTMLElement>('#setup-card')!.hidden).toBe(false);
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    expect(doc.querySelector<HTMLElement>('#remote-card')!.hidden).toBe(false);
    expect(doc.querySelector<HTMLElement>('#setup-card')!.hidden).toBe(true);
    expect(doc.cookie).toContain('iptv_setup_tab=remote');
    dom.window.close();
  });

  it('switches tabs with a sideways swipe, except from an edge, a key, or a scroll', async () => {
    const { dom, doc } = remotePage(STATE);
    await tick();
    const shown = () => ['remote', 'search', 'setup'].filter(tab => !doc.querySelector<HTMLElement>(`#${tab}-card`)!.hidden);
    const swipe = (target: Element, from: [number, number], to: [number, number]) => {
      const fire = (type: string, x: number, y: number, touches: unknown[]) => {
        const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'touches', { value: touches });
        Object.defineProperty(event, 'changedTouches', { value: [{ clientX: x, clientY: y }] });
        target.dispatchEvent(event);
      };
      fire('touchstart', from[0], from[1], [{ clientX: from[0], clientY: from[1] }]);
      fire('touchmove', to[0], to[1], [{ clientX: to[0], clientY: to[1] }]);
      fire('touchend', to[0], to[1], []);
    };
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    const remoteCard = doc.querySelector('#remote-card')!;

    swipe(remoteCard, [700, 400], [200, 410]);
    expect(shown()).toEqual(['search']);
    expect(doc.cookie).toContain('iptv_setup_tab=search');
    swipe(doc.querySelector('#search-card')!, [700, 400], [200, 400]);
    expect(shown()).toEqual(['setup']);
    // Setup is the last tab; a further left swipe stays on it.
    swipe(doc.querySelector('#setup-card')!, [700, 400], [200, 400]);
    expect(shown()).toEqual(['setup']);
    // A short drag springs back.
    swipe(doc.querySelector('#setup-card')!, [200, 400], [300, 400]);
    expect(shown()).toEqual(['setup']);
    swipe(doc.querySelector('#setup-card')!, [200, 400], [700, 400]);
    swipe(doc.querySelector('#search-card')!, [200, 400], [700, 400]);
    expect(shown()).toEqual(['remote']);
    expect(remoteCard.getAttribute('style') || '').toBe('');

    // Safari's back swipe starts at the edge.
    swipe(remoteCard, [10, 400], [600, 400]);
    swipe(remoteCard, [1014, 400], [400, 400]);
    expect(shown()).toEqual(['remote']);
    // A key presses on touch-down; dragging off it is not a swipe.
    swipe(doc.querySelector('[data-key="right"]')!, [700, 400], [200, 400]);
    expect(shown()).toEqual(['remote']);
    // Mostly vertical is a scroll.
    swipe(remoteCard, [700, 400], [600, 700]);
    expect(shown()).toEqual(['remote']);
    dom.window.close();
  });

  it('leaves a swipe alone while zoomed, and closes what the old tab left open', async () => {
    const { dom, doc, fetchMock } = remotePage(STATE);
    await tick();
    // One read of the TV's setup state at start, though Setup opens first.
    expect(fetchMock.mock.calls.filter(([url]) => url.indexOf('/setup-state') === 0)).toHaveLength(1);
    const swipe = (target: Element, from: number, to: number) => {
      for (const [type, x] of [['touchstart', from], ['touchmove', to], ['touchend', to]] as const) {
        const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
        const point = [{ clientX: x, clientY: 400 }];
        Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : point });
        Object.defineProperty(event, 'changedTouches', { value: point });
        target.dispatchEvent(event);
      }
    };
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    const searchCard = doc.querySelector<HTMLElement>('#search-card')!;

    Object.defineProperty(dom.window, 'visualViewport', { value: { scale: 2 }, configurable: true });
    swipe(searchCard, 700, 200);
    expect(searchCard.hidden).toBe(false);
    Object.defineProperty(dom.window, 'visualViewport', { value: { scale: 1 }, configurable: true });

    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    expect(doc.querySelector<HTMLElement>('#language-menu')!.hidden).toBe(false);
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.focus();
    expect(doc.activeElement).toBe(input);
    swipe(doc.querySelector('#search-results')!, 700, 200);
    expect(doc.querySelector<HTMLElement>('#setup-card')!.hidden).toBe(false);
    expect(doc.activeElement).not.toBe(input);
    expect(doc.querySelector<HTMLElement>('#language-menu')!.hidden).toBe(true);
    dom.window.close();
  });

  it('drags the next tab in beside the current one, and a flick switches', async () => {
    const { dom, doc } = remotePage(STATE);
    await tick();
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    const remoteCard = doc.querySelector<HTMLElement>('#remote-card')!;
    const searchCard = doc.querySelector<HTMLElement>('#search-card')!;
    let now = 1000;
    dom.window.Date.now = () => now;
    const touch = (type: string, x: number) => {
      const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
      const point = [{ clientX: x, clientY: 400 }];
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : point });
      Object.defineProperty(event, 'changedTouches', { value: point });
      remoteCard.dispatchEvent(event);
      return event;
    };

    // Tab buttons laid out as on a phone; jsdom has no layout.
    const tabBox = { remote: [3, 80], search: [85, 70], setup: [157, 66] } as const;
    for (const [tab, [left, width]] of Object.entries(tabBox)) {
      const button = doc.querySelector(`[data-tab="${tab}"]`)!;
      Object.defineProperty(button, 'offsetLeft', { value: left });
      Object.defineProperty(button, 'offsetWidth', { value: width });
    }
    const indicator = doc.querySelector<HTMLElement>('#app-tab-indicator')!;
    const dock = doc.querySelector<HTMLElement>('#search-dock')!;
    // A card is the screen's width here, so the next sits 1024 + 16px away.
    const step = 1040;

    touch('touchstart', 600);
    now += 40;
    expect(touch('touchmove', 520).defaultPrevented).toBe(true);
    // Both tabs show while dragging, the search dock moving with its card.
    expect(searchCard.hidden).toBe(false);
    expect(remoteCard.style.left).toBe('-80px');
    expect(searchCard.style.position).toBe('absolute');
    expect(searchCard.style.left).toBe(`${step - 80 + 512}px`);
    expect(dock.style.transform).toBe(`translateX(calc(-50% + ${step - 80}px))`);
    // The tab highlight follows, the same share of the way to Search.
    const share = 80 / step;
    // CSSOM keeps six significant digits of the fractional position.
    const indicatorX = /^translateX\(([^)]+)px\)$/.exec(indicator.style.transform)?.[1];
    expect(Number(indicatorX)).toBeCloseTo(3 + (85 - 3) * share, 4);
    expect(parseFloat(indicator.style.width)).toBeCloseTo(80 + (70 - 80) * share, 4);
    // 80px in 40ms is a flick, well short of a third of the width.
    touch('touchend', 520);
    expect(searchCard.hidden).toBe(false);
    expect(remoteCard.hidden).toBe(true);
    expect(searchCard.getAttribute('style') || '').toBe('');
    expect(indicator.style.transform).toBe('translateX(85px)');

    // From Setup, Search comes in from the left, its dock beside it.
    doc.querySelector<HTMLButtonElement>('[data-tab="setup"]')!.click();
    const setupCard = doc.querySelector<HTMLElement>('#setup-card')!;
    const drag = (type: string, x: number) => {
      const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
      const point = [{ clientX: x, clientY: 400 }];
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : point });
      Object.defineProperty(event, 'changedTouches', { value: point });
      setupCard.dispatchEvent(event);
    };
    drag('touchstart', 300);
    now += 400;
    drag('touchmove', 400);
    expect(dock.style.transform).toBe(`translateX(calc(-50% - ${step - 100}px))`);
    // A slow, short drag springs back, the highlight with it.
    drag('touchend', 400);
    expect(setupCard.hidden).toBe(false);
    expect(searchCard.hidden).toBe(true);
    expect(dock.style.transform).toBe('');
    expect(indicator.style.transform).toBe('translateX(157px)');
    dom.window.close();
  });

  it('keeps the tab highlight on its tab when the language changes the tab widths', async () => {
    const { dom, doc } = remotePage(STATE);
    await tick();
    // jsdom has no layout: each tab is as wide as its text.
    const tabs = Array.from(doc.querySelectorAll<HTMLElement>('[data-tab]'));
    tabs.forEach((tab, index) => {
      Object.defineProperty(tab, 'offsetWidth', { get: () => tab.textContent!.length * 10 });
      Object.defineProperty(tab, 'offsetLeft', {
        get: () => tabs.slice(0, index).reduce((sum, previous) => sum + previous.offsetWidth, 0),
      });
    });
    const search = doc.querySelector<HTMLElement>('[data-tab="search"]')!;
    search.click();
    const indicator = doc.querySelector<HTMLElement>('#app-tab-indicator')!;
    expect(indicator.style.width).toBe(`${search.offsetWidth}px`);

    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    doc.querySelector<HTMLButtonElement>('[data-locale="zh-CN"]')!.click();
    expect(indicator.style.width).toBe(`${search.offsetWidth}px`);
    expect(indicator.style.transform).toBe(`translateX(${search.offsetLeft}px)`);
    dom.window.close();
  });

  it('ends a swipe cleanly when a gesture is cut short or a tab is tapped mid-slide', async () => {
    const { dom, doc } = remotePage(STATE);
    await tick();
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    const remoteCard = doc.querySelector<HTMLElement>('#remote-card')!;
    const searchCard = doc.querySelector<HTMLElement>('#search-card')!;
    let now = 1000;
    dom.window.Date.now = () => now;
    const touch = (type: string, x: number, fingers = 1, cancelable = true) => {
      const event = new dom.window.Event(type, { bubbles: true, cancelable });
      const point = { clientX: x, clientY: 400 };
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : Array(fingers).fill(point) });
      Object.defineProperty(event, 'changedTouches', { value: [point] });
      remoteCard.dispatchEvent(event);
    };

    // A second finger springs the half-dragged cards back, leaving no styles.
    touch('touchstart', 600);
    now += 400;
    touch('touchmove', 500);
    expect(searchCard.hidden).toBe(false);
    touch('touchstart', 500, 2);
    touch('touchend', 500);
    expect(searchCard.hidden).toBe(true);
    expect(remoteCard.getAttribute('style') || '').toBe('');
    expect(doc.documentElement.style.overflowX).toBe('');

    // A quick 40px that then holds still is no flick.
    touch('touchstart', 600);
    now += 20;
    touch('touchmove', 560);
    now += 500;
    touch('touchend', 560);
    expect(remoteCard.hidden).toBe(false);

    // A scroll the browser already began is left to it.
    touch('touchstart', 600);
    touch('touchmove', 400, 1, false);
    expect(remoteCard.style.left).toBe('');
    touch('touchend', 400);

    // With motion on, a tab tapped while the cards slide wins.
    dom.window.matchMedia = (() => ({ matches: false })) as unknown as typeof dom.window.matchMedia;
    touch('touchstart', 700);
    now += 400;
    touch('touchmove', 200);
    touch('touchend', 200);
    doc.querySelector<HTMLButtonElement>('[data-tab="setup"]')!.click();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(doc.querySelector<HTMLElement>('#setup-card')!.hidden).toBe(false);
    expect(searchCard.hidden).toBe(true);
    expect(doc.cookie).toContain('iptv_setup_tab=setup');
    dom.window.close();
  });

  it('taps the Taptic Engine through a hidden switch where the phone cannot vibrate', async () => {
    const { dom, doc } = remotePage(STATE);
    await tick();
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    const key = doc.querySelector('[data-key="up"]')!;
    const pointer = (type: string) => key.dispatchEvent(new dom.window.PointerEvent(type, { bubbles: true, cancelable: true }));
    const toggle = () => doc.querySelector<HTMLInputElement>('.haptic-switch input[switch]')!;
    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();

    // iOS taps only on a gesture it trusts: the lift, not the touch-down.
    pointer('pointerdown');
    const before = toggle().checked;
    pointer('pointerup');
    expect(toggle().checked).toBe(!before);
    // Sliding off a key is no press.
    pointer('pointerdown');
    pointer('pointerleave');
    expect(toggle().checked).toBe(!before);
    // Its clicks stay inside it, so an open menu stays open.
    expect(doc.querySelector<HTMLElement>('#language-menu')!.hidden).toBe(false);
    // A tab change taps too.
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    expect(toggle().checked).toBe(before);

    const vibrate = vi.fn(() => true);
    Object.defineProperty(dom.window.navigator, 'vibrate', { value: vibrate, configurable: true });
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    pointer('pointerdown');
    expect(vibrate).toHaveBeenCalledWith(8);
    pointer('pointerup');
    expect(toggle().checked).toBe(before);
    dom.window.close();
  });

  it('springs a short left drag back with the next tab staying on the right', async () => {
    const { dom, doc } = remotePage(STATE);
    await tick();
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    dom.window.matchMedia = (() => ({ matches: false })) as unknown as typeof dom.window.matchMedia;
    const remoteCard = doc.querySelector<HTMLElement>('#remote-card')!;
    const searchCard = doc.querySelector<HTMLElement>('#search-card')!;
    let now = 1000;
    dom.window.Date.now = () => now;
    const touch = (type: string, x: number) => {
      const event = new dom.window.Event(type, { bubbles: true, cancelable: true });
      const point = [{ clientX: x, clientY: 400 }];
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : point });
      Object.defineProperty(event, 'changedTouches', { value: point });
      remoteCard.dispatchEvent(event);
    };
    touch('touchstart', 600);
    now += 400;
    touch('touchmove', 520);
    touch('touchend', 520);
    // Mid-spring: Remote heads home, Search back to its place a card's width
    // (1024 + 16px) to the right, centered at 512.
    expect(remoteCard.style.left).toBe('0px');
    expect(searchCard.style.left).toBe(`${1040 + 512}px`);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(searchCard.hidden).toBe(true);
    dom.window.close();
  });

  it('puts the tab highlight in place without sliding when the page opens', async () => {
    const changes: string[] = [];
    const { dom, doc } = remotePage(STATE, undefined, (window) => {
      // Tabs laid out once shown, as on a phone; a hidden bar measures 0.
      const lefts: Record<string, number> = { remote: 3, search: 85, setup: 157 };
      Object.defineProperty(window.HTMLElement.prototype, 'offsetLeft', {
        get(this: HTMLElement) {
          return this.closest('[hidden]') ? 0 : lefts[this.getAttribute('data-tab') || ''] || 0;
        },
      });
      new window.MutationObserver((records) => {
        for (const record of records) {
          const target = record.target as Element;
          if (target.id === 'app-tab-indicator') changes.push('placed');
          else if (target.classList.contains('app-tab-list')) {
            changes.push((record.oldValue || '').indexOf('dragging') >= 0 ? 'moving' : 'still');
          }
        }
      }).observe(window.document, {
        attributes: true, attributeOldValue: true, subtree: true, attributeFilter: ['style', 'class'],
      });
    });
    await tick();
    expect(doc.querySelector<HTMLElement>('#app-tab-indicator')!.style.transform).not.toBe('');
    // Placed on its tab while the transition was off, once the tabs show.
    const still = changes.indexOf('still');
    expect(still).toBeGreaterThanOrEqual(0);
    expect(changes.slice(still, still + 3)).toEqual(['still', 'placed', 'moving']);
    dom.window.close();
  });

  it('says what AI search needs on an empty Search tab, and leads to its setup', async () => {
    const hints = (doc: Document) => [
      !doc.querySelector<HTMLElement>('#ai-setup-hint')!.hidden,
      !doc.querySelector<HTMLElement>('#ai-turn-on-hint')!.hidden,
    ];
    const open = async (state: Record<string, unknown>, setup: Record<string, unknown> = {}) => {
      const page = remotePage(state, undefined, undefined, setup);
      page.doc.cookie = 'iptv_setup_tab=search; Path=/';
      await tick();
      page.doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
      await tick();
      await tick();
      return page;
    };

    // No AI server on the TV: a link to set one up.
    const bare = await open(STATE);
    expect(hints(bare.doc)).toEqual([true, false]);
    const input = bare.doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'news';
    input.dispatchEvent(new bare.dom.window.Event('input', { bubbles: true }));
    expect(hints(bare.doc)).toEqual([false, false]);
    input.value = '';
    input.dispatchEvent(new bare.dom.window.Event('input', { bubbles: true }));
    // Folded, the AI group has no box to scroll to; the hint opens it first.
    const group = bare.doc.querySelector('.config-fields[data-action="ai"]')!.closest('details')!;
    expect(group.open).toBe(false);
    let openWhenScrolled = false;
    group.scrollIntoView = () => { openWhenScrolled = group.open; };
    // Tapped while a swipe to Search still slides, the hint still wins.
    bare.dom.window.matchMedia = (() => ({ matches: false })) as unknown as typeof bare.dom.window.matchMedia;
    const searchCard = bare.doc.querySelector<HTMLElement>('#search-card')!;
    bare.doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    let now = 1000;
    bare.dom.window.Date.now = () => now;
    for (const [type, x] of [['touchstart', 700], ['touchmove', 200], ['touchend', 200]] as const) {
      const event = new bare.dom.window.Event(type, { bubbles: true, cancelable: true });
      const point = [{ clientX: x, clientY: 400 }];
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : point });
      Object.defineProperty(event, 'changedTouches', { value: point });
      bare.doc.querySelector('#remote-card')!.dispatchEvent(event);
      now += 400;
    }
    expect(searchCard.hidden).toBe(false);
    bare.doc.querySelector<HTMLButtonElement>('#ai-setup-hint')!.click();
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(bare.doc.querySelector<HTMLElement>('#setup-card')!.hidden).toBe(false);
    expect(searchCard.hidden).toBe(true);
    expect(bare.doc.cookie).toContain('iptv_setup_tab=setup');
    expect(openWhenScrolled).toBe(true);
    bare.dom.window.close();

    // A server set up, but the TV's AI switch off.
    const off = await open(STATE, { ai: { baseUrl: 'http://host/v1', model: 'm1', apiKeyConfigured: false, extraHeadersConfigured: false } });
    expect(hints(off.doc)).toEqual([false, true]);
    off.dom.window.close();

    // AI search on: nothing to say.
    const on = await open({ ...STATE, ai: true }, { ai: { baseUrl: 'http://host/v1', model: 'm1' } });
    expect(hints(on.doc)).toEqual([false, false]);
    on.dom.window.close();
  });

  it('shows what plays as plain text and switches tracks and sections on the TV', async () => {
    const { dom, doc, sent } = remotePage(STATE, command => (
      command.type === 'volume' ? { ok: true, volume: { available: true, volume: 9, muted: false } } : { ok: true }
    ));
    doc.cookie = 'iptv_setup_tab=remote; Path=/';
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    await tick();
    await tick();

    expect(doc.querySelector('#now-title')!.textContent).toBe('<img src=x onerror=alert(1)>Alpha');
    expect(doc.querySelector('#now-card img')).toBeNull();
    expect(doc.querySelector('#now-detail')!.textContent).toBe('Bravo');
    expect(doc.querySelector('#audio-current')!.textContent).toBe('Track 1');
    expect(doc.querySelector('#subtitle-current')!.textContent).toBe('Off');
    expect(doc.querySelector<HTMLElement>('#remote-notice')!.hidden).toBe(true);
    expect(doc.querySelector('#volume-level')!.textContent).toBe('Volume 9');
    expect(doc.querySelector<HTMLButtonElement>('[data-section="movies"]')!.disabled).toBe(true);

    doc.querySelector<HTMLButtonElement>('#audio-pill')!.click();
    doc.querySelector<HTMLButtonElement>('#track-menu [data-index="1"]')!.click();
    doc.querySelector<HTMLButtonElement>('[data-section="epg"]')!.click();
    // A keyboard press of a D-pad key arrives as a click alone.
    doc.querySelector<HTMLButtonElement>('.dpad [data-key="up"]')!
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, detail: 0 }));
    await tick();
    await tick();
    expect(sent).toEqual(expect.arrayContaining([
      { type: 'hello' },
      { type: 'volume', action: 'status' },
      { type: 'audio-track', index: 1 },
      { type: 'section', section: 'epg' },
      { type: 'key', action: 'up' },
    ]));
    dom.window.close();
  });

  it('searches on the TV and sets a reminder from a result', async () => {
    const start = Date.UTC(2030, 0, 1, 20);
    const { dom, doc, sent } = remotePage(STATE, command => {
      if (command.type === 'search') {
        return {
          ok: true,
          results: {
            channels: [{ key: 'ch1', name: 'Alpha', detail: 'Bravo' }],
            programs: [{ key: 'ch1', cid: 'c1', pid: 'p1', start, stop: start + 3600000, title: 'Charlie', channel: 'Alpha', live: false, reminder: false }],
            titles: [],
          },
        };
      }
      if (command.type === 'program') return { ok: true, reminder: true };
      return { ok: true };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    expect(doc.querySelector('#search-start')!.textContent).toContain('Recently Watched');
    // Without AI the button searches, as a magnifier labeled Search.
    expect(doc.querySelector('#search-form')!.classList.contains('ask')).toBe(false);
    expect(doc.querySelector('.search-submit')!.getAttribute('aria-label')).toBe('Search');
    expect(doc.querySelector('#search-input')!.getAttribute('enterkeyhint')).toBe('search');

    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'alpha';
    doc.querySelector<HTMLFormElement>('#search-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'search', query: 'alpha' });
    const rows = doc.querySelectorAll('#search-results .result-row');
    expect(rows).toHaveLength(2);
    // Words typed before any request take the channels' place.
    expect(doc.querySelector<HTMLElement>('#search-start')!.hidden).toBe(true);

    const reminder = rows[1].querySelector<HTMLButtonElement>('.result-action')!;
    expect(reminder.textContent).toBe('Set reminder');
    reminder.click();
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'program', key: 'ch1', start, cid: 'c1', pid: 'p1' });
    expect(reminder.textContent).toBe('Reminder set');
    dom.window.close();
  });

  it('keeps saying hello while open, so the TV keeps the state current', async () => {
    const { dom, doc, sent, intervals } = remotePage(STATE);
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    await tick();
    const hellos = () => sent.filter(command => command.type === 'hello').length;
    const before = hellos();
    const hello = intervals.find(interval => interval.ms === 4 * 60 * 1000)!;
    hello.run();
    await tick();
    expect(hellos()).toBe(before + 1);
    dom.window.close();
  });

  it('explains a command the TV refused', async () => {
    const { dom, doc } = remotePage(STATE, command => (
      command.type === 'section' ? { ok: false, error: 'busy' } : { ok: true }
    ));
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    await tick();
    await tick();
    doc.querySelector<HTMLButtonElement>('[data-section="epg"]')!.click();
    await tick();
    await tick();
    const toast = doc.querySelector<HTMLElement>('#phone-toast')!;
    expect(toast.hidden).toBe(false);
    expect(toast.textContent).toBe("Close what's open on the TV first.");
    dom.window.close();
  });

  it('only removes a reminder already set, and says when a title is gone', async () => {
    const start = Date.UTC(2030, 0, 1, 20);
    const { dom, doc, sent } = remotePage(STATE, command => {
      if (command.type === 'search') {
        return {
          ok: true,
          results: {
            channels: [],
            programs: [{ key: 'ch1', cid: 'c1', pid: 'p1', start, stop: start + 3600000, title: 'Charlie', channel: 'Alpha', live: false, reminder: true }],
            titles: [{ kind: 'movie', id: 'm1', name: 'Delta', year: 0, genre: '', rating: '', poster: '' }],
          },
        };
      }
      if (command.type === 'unremind') return { ok: true, reminder: false };
      if (command.type === 'open-title') return { ok: false, error: 'missing' };
      return { ok: true };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'alpha';
    doc.querySelector<HTMLFormElement>('#search-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    const [reminder, title] = Array.from(doc.querySelectorAll<HTMLButtonElement>('#search-results .result-action'));
    reminder.click();
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'unremind', key: 'ch1', start });
    expect(sent.some(command => command.type === 'program')).toBe(false);
    expect(reminder.textContent).toBe('Set reminder');
    title.click();
    await tick();
    await tick();
    expect(doc.querySelector('#phone-toast')!.textContent).toBe('This is no longer available.');
    dom.window.close();
  });

  it('asks the TV\'s AI when it is ready and undoes what it did', async () => {
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => {
      if (command.type === 'ask') {
        return {
          ok: true,
          done: {
            kind: 'reminder', title: 'Charlie', detail: 'Alpha',
            undo: { type: 'unremind', key: 'ch1', start: 1 },
          },
        };
      }
      if (command.type === 'search') return { ok: true, results: { channels: [], programs: [], titles: [] } };
      return { ok: true };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    expect(input.placeholder).toBe('Say something, or type a title or channel');
    // With AI on, the button sends the request: an arrow, labeled Send.
    expect(doc.querySelector('#search-form')!.classList.contains('ask')).toBe(true);
    expect(doc.querySelector('.search-submit')!.getAttribute('aria-label')).toBe('Send');
    expect(input.getAttribute('enterkeyhint')).toBe('send');
    input.value = 'remind me about the match tonight';
    doc.querySelector<HTMLFormElement>('#search-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'ask', text: 'remind me about the match tonight', locale: 'en' });
    const turn = doc.querySelector('#ai-thread .ai-turn')!;
    expect(turn.querySelector('.ai-bubble')!.textContent).toBe('remind me about the match tonight');
    expect(turn.querySelector('.ai-reply')!.textContent).toContain('Reminder set');
    expect(input.value).toBe('');
    turn.querySelector<HTMLButtonElement>('.ai-reply .result-action')!.click();
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'unremind', key: 'ch1', start: 1 });
    // Undone, the reply stays in the conversation, dimmed and without its button.
    expect(turn.querySelector('.ai-reply')!.classList.contains('undone')).toBe(true);
    expect(turn.querySelector('.ai-reply .result-action')).toBeNull();
    dom.window.close();
  });

  it('relabels the conversation with the language, and keeps each Undo while it still means the same', async () => {
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type !== 'ask') return command.type === 'unremind' ? new Promise(resolve => setTimeout(() => resolve({ ok: true }), 20)) : { ok: true };
      const text = String(command.text);
      if (text === 'remind') {
        return { ok: true, done: { kind: 'reminder', title: 'Match', detail: '', start: 1, undo: { type: 'unremind', key: 'ch1', start: 1 } } };
      }
      if (text === 'tune') return { ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } };
      return { ok: true, done: { kind: 'audio', title: text, detail: '', undo: { type: 'audio-track', index: 0 } } };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    const status = doc.querySelector('#ai-status')!;
    const statuses: string[] = [];
    for (const text of ['remind', 'Track 2', 'Track 3', 'tune']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
      statuses.push(status.textContent!);
      await new Promise(resolve => setTimeout(resolve, 150));
      statuses.push(status.textContent!);
    }
    const turns = () => Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    // A track number stops meaning the same track after another track change
    // or a new channel; a reminder's undo names its program and stays.
    expect(turns().map(turn => !!turn.querySelector('.ai-reply .result-action'))).toEqual([true, false, false, false]);
    // One quiet status line speaks for the thread, cleared first so a
    // repeated outcome is read again.
    expect(doc.querySelector('#ai-thread')!.hasAttribute('aria-live')).toBe(false);
    expect(statuses).toEqual(['', 'Reminder set', '', 'Done on TV', '', 'Done on TV', '', 'Done on TV']);

    // A second tap while the first undo is on its way sends nothing more.
    const undo = turns()[0].querySelector<HTMLButtonElement>('.ai-reply .result-action')!;
    undo.click();
    undo.click();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(sent.filter(c => c.type === 'unremind')).toHaveLength(1);
    expect(turns()[0].querySelector('.ai-reply')!.classList.contains('undone')).toBe(true);

    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    doc.querySelector<HTMLButtonElement>('[data-locale="zh-CN"]')!.click();
    const zh = (loadMessages() as Record<string, Record<string, string>>)['zh-CN'];
    expect(turns()[1].querySelector('.ai-reply-title')!.textContent).toContain(zh.aiDone);
    dom.window.close();
  });

  // Shortens one of the page's waits, which a test can't sit out.
  const shorten = (...waits: number[]) => (window: DOMWindow) => {
    const setTimeout = window.setTimeout.bind(window);
    window.setTimeout = ((run: () => void, wait?: number) => setTimeout(run, waits.indexOf(wait || 0) >= 0 ? 20 : wait)) as typeof window.setTimeout;
  };

  it('gives up on a request the TV never answers', async () => {
    const { dom, doc } = remotePage({ ...STATE, ai: true }, command => (
      command.type === 'ask' ? new Promise(() => {}) : { ok: true }
    ), shorten(65000));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'first';
    doc.querySelector<HTMLFormElement>('#search-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 80));
    await tick();
    expect(doc.querySelector('#ai-thread .ai-turn .search-note')!.textContent).toBe("The TV didn't respond. Try again.");
    dom.window.close();
  });

  it('fails the requests waiting their turn once the TV is gone, and says so', async () => {
    // The state wait, the page's sign of a TV that left, times out at once.
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (
      command.type === 'ask' ? new Promise(() => {}) : { ok: true }
    ), shorten(30000));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of ['first', 'second']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    await tick();
    expect(sent.filter(c => c.type === 'ask').map(c => c.text)).toEqual(['first']);
    const notes = Array.from(doc.querySelectorAll('#ai-thread .ai-turn .search-note')).map(note => note.textContent);
    expect(notes).toEqual(['Searching with AI…', "The TV didn't respond. Try again."]);
    expect(doc.querySelector('#ai-status')!.textContent).toBe("The TV didn't respond. Try again.");
    dom.window.close();
  });

  it('keeps the conversation through one lost command, a slow search, and a busy TV', async () => {
    let answerFirst: (reply: unknown) => void = () => {};
    let keyDown = true;
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'ask' && command.text === 'first') return new Promise((resolve) => { answerFirst = resolve; });
      if (command.type === 'ask') return { ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } };
      if (command.type === 'key' && keyDown) return OFFLINE;
      if (command.type === 'hello') return BUSY;
      // A search on a big catalog can take longer than the old 15 s limit.
      if (command.type === 'search') return new Promise(resolve => setTimeout(() => resolve({ ok: true, results: { channels: [], programs: [], titles: [] } }), 200));
      return { ok: true };
    }, (window) => {
      const setTimeout = window.setTimeout.bind(window);
      window.setTimeout = ((run: () => void, wait?: number) => setTimeout(run, wait && wait >= 15000 && wait <= 25000 ? wait / 100 : wait)) as typeof window.setTimeout;
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    const askedFor = () => sent.filter(c => c.type === 'ask').map(c => c.text);

    input.value = 'slow';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 650));
    await tick();
    expect(doc.querySelector('#search-notice')!.hasAttribute('hidden')).toBe(true);

    for (const text of ['first', 'second']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    }
    await tick();
    // A key press lost on the way doesn't fail the request waiting its turn.
    doc.querySelector<HTMLButtonElement>('[data-tab="remote"]')!.click();
    doc.querySelector<HTMLElement>('[data-key="up"]')!.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true }));
    doc.querySelector<HTMLElement>('[data-key="up"]')!.dispatchEvent(new dom.window.PointerEvent('pointerup', { bubbles: true }));
    for (let i = 0; i < 4; i += 1) await tick();
    keyDown = false;
    // The first request is lost too, so the next one checks the TV first.
    answerFirst(OFFLINE);
    // The check that the TV is back finds it busy, which still means it's there.
    for (let i = 0; i < 8; i += 1) await tick();
    expect(askedFor()).toEqual(['first', 'second']);
    dom.window.close();
  });

  it('keeps the Undo of a change answered while the next request waits', async () => {
    let answerFirst: (reply: unknown) => void = () => {};
    const { dom, doc } = remotePage({ ...STATE, ai: true }, command => (command.type !== 'ask' ? { ok: true }
      : command.text === 'audio' ? new Promise((resolve) => { answerFirst = resolve; })
        : new Promise(() => {})));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of ['audio', 'next']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    }
    await tick();
    answerFirst({ ok: true, done: { kind: 'audio', title: 'Track 2', detail: '', undo: { type: 'audio-track', index: 0 } } });
    for (let i = 0; i < 4; i += 1) await tick();
    expect(doc.querySelector('#ai-thread .ai-turn .ai-reply .result-action')).not.toBeNull();
    dom.window.close();
  });

  it('never sends a request given up on while the TV was being checked', async () => {
    let answerHello: (reply: unknown) => void = () => {};
    let asking = false;
    // The state wait and its retries fail at once: the TV stays gone.
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'hello' && asking) return new Promise((resolve) => { answerHello = resolve; });
      return { ok: true };
    }, shorten(30000, 3000));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(doc.querySelector('#search-notice')!.hasAttribute('hidden')).toBe(false);
    asking = true;
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'first';
    doc.querySelector<HTMLFormElement>('#search-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(doc.querySelector('#ai-thread .ai-turn .search-note')!.textContent).toBe("The TV didn't respond. Try again.");
    answerHello({ ok: true });
    for (let i = 0; i < 4; i += 1) await tick();
    expect(sent.filter(c => c.type === 'ask')).toEqual([]);
    dom.window.close();
  });

  it('turns the search box with the TV\'s AI setting, even with words typed', async () => {
    const { dom, doc, pushState } = remotePage({ ...STATE, ai: true }, () => ({ ok: true, results: { channels: [], programs: [], titles: [] } }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'something';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 400));
    await tick();
    expect(doc.querySelector('#search-note')!.textContent).toBe('No matches. Send to ask AI.');
    pushState({ ...STATE, ai: false });
    for (let i = 0; i < 4; i += 1) await tick();
    expect(doc.querySelector('#search-form')!.classList.contains('ask')).toBe(false);
    expect(doc.querySelector('#search-note')!.textContent).toBe('No results found.');
    dom.window.close();
  });

  it('reads out a request given up on while the TV was checked only once', async () => {
    let answerHello: (reply: unknown) => void = () => {};
    let asking = false;
    const { dom, doc } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'hello' && asking) return new Promise((resolve) => { answerHello = resolve; });
      return { ok: true };
    }, shorten(30000, 3000));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await new Promise(resolve => setTimeout(resolve, 60));
    const status = doc.querySelector('#ai-status')!;
    const read: string[] = [];
    new dom.window.MutationObserver(() => { if (status.textContent) read.push(status.textContent); })
      .observe(status, { childList: true, characterData: true, subtree: true });
    asking = true;
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'first';
    doc.querySelector<HTMLFormElement>('#search-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(resolve => setTimeout(resolve, 200));
    // The check then fails too: the turn already said so.
    answerHello(OFFLINE);
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(read).toEqual(["The TV didn't respond. Try again."]);
    dom.window.close();
  });

  it('keeps the live search and the fallback from cancelling each other', async () => {
    // As the TV does: a new search drops the one still running.
    let running: ((reply: unknown) => void) | null = null;
    const found = (query: string) => ({ ok: true, results: { channels: [{ key: query, name: `Found ${query}`, detail: '' }], programs: [], titles: [] } });
    const { dom, doc } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'ask') return new Promise(resolve => setTimeout(() => resolve({ ok: false, error: 'failed' }), 380));
      if (command.type !== 'search') return { ok: true };
      if (running) running({ ok: false, error: 'superseded' });
      return new Promise((resolve) => {
        running = resolve;
        setTimeout(() => { if (running === resolve) running = null; resolve(found(String(command.query))); }, 60);
      });
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'asked';
    doc.querySelector<HTMLFormElement>('#search-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    // The next words go in while the request is still out; it fails as they're looked up.
    input.value = 'typed';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 700));
    await tick();
    expect(doc.querySelector('#search-note')!.textContent).not.toBe('Searching…');
    expect(doc.querySelector('#search-results')!.textContent).toContain('Found typed');
    expect(doc.querySelector('#ai-thread .ai-turn')!.textContent).toContain('Found asked');
    dom.window.close();
  });

  it('looks up a request waiting its turn as plain words once the TV\'s AI is off', async () => {
    let answerFirst: (reply: unknown) => void = () => {};
    const { dom, doc, sent, pushState } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'ask') return new Promise((resolve) => { answerFirst = resolve; });
      if (command.type === 'search') return { ok: true, results: { channels: [{ key: 'ch2', name: 'Delta', detail: '' }], programs: [], titles: [] } };
      return { ok: true };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of ['first', 'delta']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    }
    await tick();
    pushState({ ...STATE, ai: false });
    for (let i = 0; i < 4; i += 1) await tick();
    answerFirst({ ok: false, error: 'ai-off' });
    for (let i = 0; i < 8; i += 1) await tick();
    expect(sent.filter(c => c.type === 'ask').map(c => c.text)).toEqual(['first']);
    expect(sent).toContainEqual({ type: 'search', query: 'delta' });
    const turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    // Both read as plain results, not as a failed AI request.
    expect(turns.map(turn => !!turn.querySelector('.search-note.err'))).toEqual([false, false]);
    expect(turns[1].textContent).toContain('Delta');
    dom.window.close();
  });

  it('offers example requests before a conversation, one tap to ask', async () => {
    const examples = (doc: Document) => Array.from(doc.querySelectorAll('.ask-example')).map(chip => chip.textContent);
    for (const [state, shown] of [
      [{ ...STATE, ai: false }, []],
      [{ ...STATE, ai: true, catalog: false }, ['What sports are on tonight?', 'Remind me about the next match', 'Switch to channel 12', 'Go back to the last channel']],
      [{ ...STATE, ai: true, catalog: true }, ['What sports are on tonight?', 'Remind me about the next match', 'Suggest a light-hearted movie', 'Switch to channel 12', 'Go back to the last channel']],
    ] as const) {
      const { dom, doc, sent } = remotePage(state, () => ({ ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } }));
      doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
      await tick();
      await tick();
      expect(examples(doc)).toEqual(shown);
      if (shown.length) {
        doc.querySelector<HTMLButtonElement>('.ask-example')!.click();
        for (let i = 0; i < 4; i += 1) await tick();
        expect(sent).toContainEqual({ type: 'ask', text: 'What sports are on tonight?', locale: 'en' });
        // The conversation adds on below the examples and channels, a scroll up.
        expect(examples(doc)).toEqual(shown);
        expect(doc.querySelector('#search-start')!.textContent).toContain('Recently Watched');
        const start = doc.querySelector('#search-start')!;
        const turn = doc.querySelector('#ai-thread .ai-turn')!;
        expect(start.compareDocumentPosition(turn) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      }
      dom.window.close();
    }

    // A chip asks in the page's language, as it reads.
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, () => ({ ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    doc.querySelector<HTMLButtonElement>('#language-trigger')!.click();
    doc.querySelector<HTMLButtonElement>('[data-locale="zh-CN"]')!.click();
    const zh = (loadMessages() as Record<string, Record<string, string>>)['zh-CN'];
    expect(examples(doc)[0]).toBe(zh.askExampleSports);
    doc.querySelector<HTMLButtonElement>('.ask-example')!.click();
    for (let i = 0; i < 4; i += 1) await tick();
    expect(sent).toContainEqual({ type: 'ask', text: zh.askExampleSports, locale: 'zh-CN' });
    dom.window.close();
  });

  it('reminds of and replays a program on the list place its row was offered for', async () => {
    const later = Date.now() + 3600000;
    const aired = Date.now() - 7200000;
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? {
      ok: true,
      results: { channels: [], titles: [], programs: [
        { key: 'ch1', cid: 'c1', pid: 'p1', start: later, stop: later + 3600000, title: 'Charlie', channel: 'Alpha', live: false,
          reminder: false, ordinal: 1, index: 3 },
        { key: 'ch1', cid: 'c1', pid: 'p2', start: aired, stop: aired + 3600000, title: 'Delta', channel: 'Alpha', live: false, reminder: false,
          aired: true, replay: true, index: 3 },
      ] },
    } : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'alpha programs';
    doc.querySelector<HTMLFormElement>('#search-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 4; i += 1) await tick();
    const actions = doc.querySelectorAll<HTMLButtonElement>('#ai-thread .result-action');
    actions[0].click();
    actions[1].click();
    await tick();
    expect(sent).toContainEqual({ type: 'program', key: 'ch1', start: later, cid: 'c1', pid: 'p1', ordinal: 1, index: 3 });
    expect(sent).toContainEqual({ type: 'replay', key: 'ch1', start: aired, cid: 'c1', pid: 'p2', index: 3 });
    dom.window.close();
  });

  it('tunes a row on air and a channel row by their entry, and keeps a row the TV has no more disabled', async () => {
    const start = Date.UTC(2030, 0, 1, 20);
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'ask') {
        return { ok: true, done: { kind: 'reminder', title: 'Match', detail: '', start, undo: { type: 'unremind', key: 'ch9', start } },
          results: { titles: [], channels: [{ key: 'ch3', cid: 'c3', name: 'Delta', detail: '' }], programs: [
            { key: 'ch1', cid: 'c1', pid: 'p1', start, stop: start + 3600000, title: 'Charlie', channel: 'Alpha', live: false, reminder: false },
            { key: 'ch2', cid: 'c2', pid: 'p2', start: start - 600000, stop: start + 600000, title: 'Echo', channel: 'Bravo', live: true,
              reminder: false, index: 4 },
            { key: 'ch4', cid: 'c4', pid: 'p4', start: start - 7200000, stop: start - 3600000, title: 'Golf', channel: 'Bravo', live: false,
              reminder: false, aired: true, replay: true },
          ] } };
      }
      return command.type === 'program' || command.type === 'play-channel' || command.type === 'replay'
        ? { ok: false, error: 'missing' } : { ok: true };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'remind me';
    doc.querySelector<HTMLFormElement>('#search-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 4; i += 1) await tick();
    const turn = doc.querySelector('#ai-thread .ai-turn')!;
    const action = (title: string) => Array.from(turn.querySelectorAll('.result-row'))
      .find(row => row.querySelector('.result-title')!.textContent === title)!.querySelector<HTMLButtonElement>('.result-action')!;
    const titles = ['Charlie', 'Echo', 'Golf', 'Delta'];
    for (const title of titles) {
      action(title).click();
      await tick();
      await tick();
      expect(action(title).disabled, title).toBe(true);
    }
    expect(doc.querySelector('#phone-toast')!.textContent).toBe('This is no longer available.');
    // On air, the row tunes its channel's entry, whichever program airs there now.
    expect(sent).toContainEqual({ type: 'play-channel', key: 'ch2', cid: 'c2', index: 4 });
    expect(sent).toContainEqual({ type: 'play-channel', key: 'ch3', cid: 'c3' });
    expect(sent.filter(command => command.type === 'program')).toHaveLength(1);
    // Undo renders the turn anew: the rows the TV has no more stay disabled.
    turn.querySelector<HTMLButtonElement>('.ai-reply .result-action')!.click();
    await tick();
    await tick();
    expect(turn.querySelector('.ai-reply')!.classList.contains('undone')).toBe(true);
    for (const title of titles) expect(action(title).disabled, title).toBe(true);
    dom.window.close();
  });

  it('tunes the list place a channel row was offered for', async () => {
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? {
      ok: true,
      results: { channels: [{ key: 'ch2', cid: 'c2', name: 'Delta 4', detail: '' }, { key: 'ch1', cid: 'c1', name: 'Alpha', detail: '', index: 3 }], programs: [], titles: [] },
    } : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'channel 4';
    doc.querySelector<HTMLFormElement>('#search-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 4; i += 1) await tick();
    const plays = doc.querySelectorAll<HTMLButtonElement>('#ai-thread .result-action');
    plays[0].click();
    plays[1].click();
    await tick();
    expect(sent.filter(c => c.type === 'play-channel')).toEqual([
      { type: 'play-channel', key: 'ch2', cid: 'c2' },
      { type: 'play-channel', key: 'ch1', cid: 'c1', index: 3 },
    ]);
    dom.window.close();
  });

  it('shows what plays now, its time, and what comes next', async () => {
    const now = Date.now();
    const minute = 60_000;
    const replies: Record<string, unknown> = {
      now: { ok: true, done: { kind: 'info', title: 'Alpha', detail: 'Match', start: now - 30 * minute, stop: now + 42.5 * minute, playing: 'live' },
        results: { channels: [], programs: [{ key: 'ch1', start: now + 43 * minute, stop: now + 90 * minute, title: 'News', channel: 'Alpha', live: false, reminder: false }], titles: [] } },
      // A guarded live channel: its kind, though the phone's state says nothing plays yet.
      guarded: { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'live' } },
      episode: { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'episode' } },
      none: { ok: true, done: { kind: 'info', title: '', detail: '', playing: 'none' } },
    };
    const { dom, doc } = remotePage({ ...STATE, ai: true, playing: null }, command => (command.type === 'ask' ? replies[String(command.text)] : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    const status = doc.querySelector('#ai-status')!;
    for (const text of Object.keys(replies)) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    }
    await new Promise(resolve => setTimeout(resolve, 150));
    const turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    const detail = (n: number) => turns[n].querySelector('.ai-reply-detail')!.textContent;
    expect(turns[0].querySelector('.ai-reply-title')!.textContent).toBe('✦ Now playing');
    // The day is said where it isn't today, once, at the start; past
    // midnight the end says its own.
    const clock = (ms: number) => new Date(ms).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' });
    const day = (ms: number) => new Date(ms).toLocaleDateString('en', { weekday: 'short' });
    const at = (ms: number) => (new Date(ms).toDateString() === new Date().toDateString() ? clock(ms) : `${day(ms)} ${clock(ms)}`);
    const start = now - 30 * minute;
    const stop = now + 42.5 * minute;
    const end = new Date(start).toDateString() === new Date(stop).toDateString() ? clock(stop) : at(stop);
    expect(detail(0)).toBe(`${at(start)} – ${end} · 43 min left · Alpha · Match`);
    expect(turns[0].querySelector('.ai-reply .result-action')).toBeNull();
    expect(turns[0].textContent).toContain('News');
    expect([detail(1), detail(2), detail(3)]).toEqual(['Live', 'Series', 'Nothing playing']);
    // Read out as what plays, not as something done.
    expect(status.textContent).toBe('Now playing');
    dom.window.close();
  });

  it('says plainly what the phone cannot do yet, and shows the sound a change left', async () => {
    const replies: Record<string, unknown> = {
      off: { ok: true, done: { kind: 'unsupported', title: '', detail: '' } },
      louder: { ok: true, done: { kind: 'volume', title: '', detail: '' }, volume: { available: true, volume: 14, muted: false } },
      quiet: { ok: true, done: { kind: 'volume', title: '', detail: '' }, volume: { available: true, volume: 14, muted: true } },
    };
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? replies[String(command.text)] : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    const status = doc.querySelector('#ai-status')!;
    const statuses: string[] = [];
    for (const text of Object.keys(replies)) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
      await new Promise(resolve => setTimeout(resolve, 150));
      statuses.push(status.textContent!);
    }
    const turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    expect(turns[0].querySelector('.ai-reply')).toBeNull();
    expect(turns[0].querySelector('.search-note')!.textContent).toBe("That can't be done from the phone yet.");
    // Not a failure: no plain search stands in for it.
    expect(sent.filter(c => c.type === 'search')).toEqual([]);
    expect(turns[1].querySelector('.ai-reply-detail')!.textContent).toBe('Volume 14');
    expect(turns[2].querySelector('.ai-reply-detail')!.textContent).toBe('Mute');
    expect(statuses).toEqual(["That can't be done from the phone yet.", 'Done on TV', 'Done on TV']);
    dom.window.close();
  });

  it('shows what a section, favorite, or episode request did, and answers a recording with reminders', async () => {
    const program = { key: 'ch1', start: Date.now() + 3600000, stop: Date.now() + 7200000, title: 'Charlie', channel: 'Alpha', live: false, reminder: false };
    const replies: Record<string, unknown> = {
      guide: { ok: true, done: { kind: 'section', title: '', detail: '', section: 'epg' } },
      settings: { ok: true, done: { kind: 'section', title: '', detail: '', section: 'settings' } },
      favorite: { ok: true, done: { kind: 'favorite', title: 'Alpha', detail: '', on: true, undo: { type: 'favorite', key: 'ch1', on: false } } },
      next: { ok: true, done: { kind: 'episode', title: 'Show One', detail: 'S1 E3', step: 'next' } },
      again: { ok: true, done: { kind: 'favorite', title: 'Alpha', detail: '', on: true, already: true } },
      gone: { ok: true, done: { kind: 'favorite', title: 'Bravo', detail: '', on: false, already: true } },
      record: { ok: true, done: { kind: 'record', title: '', detail: '' }, results: { channels: [], programs: [program], titles: [] } },
    };
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? replies[String(command.text)] : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of Object.keys(replies)) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    }
    const turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    const detail = (index: number) => turns[index].querySelector('.ai-reply-detail')!.textContent;
    expect([detail(0), detail(1), detail(2), detail(3), detail(4), detail(5)]).toEqual([
      'Guide', 'Settings', 'Added "Alpha" to favorites', 'Next episode · Show One · S1 E3',
      '"Alpha" is already in favorites', '"Bravo" isn\'t in favorites',
    ]);
    // Already so: nothing to undo.
    expect(turns[4].querySelector('.ai-reply .result-action')).toBeNull();
    // A recording is a note, with the programs a reminder can be set for.
    expect(turns[6].querySelector('.ai-reply')).toBeNull();
    expect(turns[6].querySelector('.search-note')!.textContent).toBe("Recording isn't available. You can set a reminder instead.");
    expect(turns[6].textContent).toContain('Charlie');
    turns[2].querySelector<HTMLButtonElement>('.ai-reply .result-action')!.click();
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'favorite', key: 'ch1', on: false });
    expect(turns[2].querySelector('.ai-reply')!.classList.contains('undone')).toBe(true);
    dom.window.close();
  });

  it('says how far a seek went, and keeps only the latest seek\'s Undo', async () => {
    const seek = (seconds: number) => ({
      ok: true, done: { kind: 'seek', title: '', detail: '', seek: 'by', seconds, undo: { type: 'seek', position: 1, item: 'vod:m1' } },
    });
    const replies: Record<string, unknown> = {
      ahead: seek(30),
      back: seek(-5430),
      start: { ok: true, done: { kind: 'seek', title: '', detail: '', seek: 'start', undo: { type: 'seek', position: 2, item: 'vod:m1' } } },
      live: { ok: true, done: { kind: 'seek', title: 'News', detail: '', seek: 'live' } },
      fixed: { ok: true, done: { kind: 'unseekable', title: '', detail: '' } },
      first: { ok: true, done: { kind: 'at-start', title: '', detail: '' } },
      last: { ok: true, done: { kind: 'at-end', title: '', detail: '' } },
    };
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? replies[String(command.text)] : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of ['ahead', 'back', 'start']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    }
    let turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    expect(turns.map(turn => turn.querySelector('.ai-reply-detail')!.textContent))
      .toEqual(['Forward 30 s', 'Back 1 h 30 min 30 s', 'Start over']);
    expect(turns.map(turn => !!turn.querySelector('.ai-reply .result-action'))).toEqual([false, false, true]);
    for (const text of ['live', 'fixed', 'first', 'last']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    }
    turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    // Live already, nothing moved: the latest seek's Undo still means the same.
    turns[2].querySelector<HTMLButtonElement>('.ai-reply .result-action')!.click();
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'seek', position: 2, item: 'vod:m1' });
    expect(turns[3].querySelector('.ai-reply-detail')!.textContent).toBe('Go to live · News');
    expect(turns[4].querySelector('.ai-reply')).toBeNull();
    expect(turns[4].querySelector('.search-note')!.textContent).toBe("This can't be skipped through.");
    expect([5, 6].map(index => turns[index].querySelector('.search-note')!.textContent))
      .toEqual(['Already at the start.', 'Already at the end.']);
    dom.window.close();
  });

  it('says play and pause have nothing to act on when nothing plays', async () => {
    const { dom, doc } = remotePage(STATE, command => (command.type === 'play-pause' ? { ok: false, error: 'idle' } : { ok: true }));
    await tick();
    const press = doc.querySelector('[data-command="play-pause"]')!;
    for (const type of ['pointerdown', 'mousedown']) press.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, button: 0 }));
    await tick();
    await tick();
    expect(doc.querySelector('#phone-toast')!.textContent).toBe('This is no longer available.');
    dom.window.close();
  });

  it('shows a watchlist change with its Undo, and a full watchlist as a note', async () => {
    const replies: Record<string, unknown> = {
      add: { ok: true, done: { kind: 'watchlist', title: 'Movie One', detail: '', on: true, undo: { type: 'watchlist', kind: 'movie', id: 'm1', on: false } } },
      again: { ok: true, done: { kind: 'watchlist', title: 'Movie One', detail: '', on: false, undo: { type: 'watchlist', kind: 'movie', id: 'm1', on: true } } },
      full: { ok: true, done: { kind: 'watchlist-full', title: '', detail: '' } },
      had: { ok: true, done: { kind: 'watchlist', title: 'Movie One', detail: '', on: true, already: true } },
      lacked: { ok: true, done: { kind: 'watchlist', title: 'Movie Two', detail: '', on: false, already: true } },
      loose: {
        ok: true, done: { kind: 'pick', title: '', detail: '' },
        results: { channels: [], programs: [], titles: [{ kind: 'movie', id: 'm3', name: 'Movie Three', year: 0, genre: '', rating: '', poster: '' }] },
      },
    };
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? replies[String(command.text)]
      : command.type === 'watchlist' ? { ok: true, full: true } : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of Object.keys(replies)) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    }
    const turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    expect(turns.slice(0, 2).map(turn => turn.querySelector('.ai-reply-detail')!.textContent))
      .toEqual(['Added to Watchlist · Movie One', 'Removed from Watchlist · Movie One']);
    // The later removal replaced the addition's undo.
    expect(turns.slice(0, 2).map(turn => !!turn.querySelector('.ai-reply .result-action'))).toEqual([false, true]);
    expect(turns[2].querySelector('.search-note')!.textContent).toBe('Watchlist is full. Remove a title before adding another.');
    // Already so: said, with nothing to undo.
    expect(turns.slice(3, 5).map(turn => turn.querySelector('.ai-reply-detail')!.textContent))
      .toEqual(['"Movie One" is already in Watchlist', '"Movie Two" isn\'t in Watchlist']);
    expect(turns.slice(3, 5).map(turn => !!turn.querySelector('.ai-reply .result-action'))).toEqual([false, false]);
    // Named loosely: listed, with how to name one.
    expect(turns[5].querySelector('.search-note')!.textContent).toBe('Name one of these exactly to do that.');
    expect(turns[5].textContent).toContain('Movie Three');
    turns[1].querySelector<HTMLButtonElement>('.ai-reply .result-action')!.click();
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'watchlist', kind: 'movie', id: 'm1', on: true });
    // The watchlist filled meanwhile: nothing was taken back.
    expect(doc.querySelector('#phone-toast')!.textContent).toBe('Watchlist is full. Remove a title before adding another.');
    expect(turns[1].querySelector('.ai-reply')!.classList.contains('undone')).toBe(false);
    dom.window.close();
  });

  it('replays an aired program from its row, and says what a replay request did', async () => {
    const start = Date.now() - 7200000;
    const aired = (key: string, title: string, replay: boolean) => ({
      key, cid: `c-${key}`, pid: `p-${key}`, start, stop: start + 3600000, title, channel: 'Alpha', live: false, reminder: false,
      aired: true, replay,
    });
    const replies: Record<string, unknown> = {
      replay: {
        ok: true, done: { kind: 'replay', title: 'Charlie', detail: 'Alpha', start },
        results: { channels: [], programs: [
          aired('ch1', 'Delta', true), aired('ch2', 'Echo', false),
          // Ended by the phone's clock, but not by the TV's.
          { key: 'ch3', cid: 'c-ch3', pid: 'p-ch3', start, stop: start + 3600000, title: 'Foxtrot', channel: 'Alpha', live: false, reminder: false },
        ], titles: [] },
      },
      none: { ok: true, done: { kind: 'no-replay', title: '', detail: '' }, results: { channels: [], programs: [aired('ch2', 'Echo', false)], titles: [] } },
    };
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? replies[String(command.text)]
      : command.type === 'replay' ? { ok: false, error: 'unavailable' } : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of Object.keys(replies)) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    }
    const turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    expect(turns[0].querySelector('.ai-reply-detail')!.textContent).toContain('Playing catch-up · Charlie · Alpha');
    const actions = Array.from(turns[0].querySelectorAll<HTMLButtonElement>('.result-action'));
    expect(actions.map(button => button.textContent)).toEqual(['Play catch-up', 'Play', 'Set reminder']);
    actions[0].click();
    await tick();
    await tick();
    // The archive lacks it after all: the row plays the channel from now on.
    expect(doc.querySelector('#phone-toast')!.textContent).toBe("This program isn't available for catch-up.");
    expect(actions[0].textContent).toBe('Play');
    actions[1].click();
    await tick();
    await tick();
    expect(sent).toContainEqual({ type: 'replay', key: 'ch1', start, cid: 'c-ch1', pid: 'p-ch1' });
    expect(sent).toContainEqual({ type: 'play-channel', key: 'ch2', cid: 'c-ch2' });
    expect(turns[1].querySelector('.search-note')!.textContent).toBe("This program isn't available for catch-up.");
    dom.window.close();
  });

  it('drops an Undo the TV says no longer applies, saying so', async () => {
    const { dom, doc } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'ask') {
        return { ok: true, done: { kind: 'seek', title: '', detail: '', seek: 'by', seconds: -30, undo: { type: 'seek', position: 5, item: 'live:ch1:1' } } };
      }
      return command.type === 'seek' ? { ok: false, error: 'ended' } : { ok: true };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'back 30 seconds';
    doc.querySelector<HTMLFormElement>('#search-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 4; i += 1) await tick();
    const turn = doc.querySelector('#ai-thread .ai-turn')!;
    turn.querySelector<HTMLButtonElement>('.ai-reply .result-action')!.click();
    await tick();
    await tick();
    expect(doc.querySelector('#phone-toast')!.textContent).toBe('This is no longer available.');
    expect(turn.querySelector('.ai-reply .result-action')).toBeNull();
    expect(turn.querySelector('.ai-reply')!.classList.contains('undone')).toBe(false);
    dom.window.close();
  });

  it('drops an Undo a newer section or favorite change leaves meaning something else', async () => {
    const replies: Record<string, unknown> = {
      subs: { ok: true, done: { kind: 'subtitles', title: 'Track 1', detail: '', undo: { type: 'subtitle-track', index: -1 } } },
      add: { ok: true, done: { kind: 'favorite', title: 'Alpha', detail: '', on: true, undo: { type: 'favorite', key: 'ch1', on: false } } },
      other: { ok: true, done: { kind: 'favorite', title: 'Bravo', detail: '', on: true, undo: { type: 'favorite', key: 'ch2', on: false } } },
      guide: { ok: true, done: { kind: 'section', title: '', detail: '', section: 'epg' } },
      subs2: { ok: true, done: { kind: 'subtitles', title: 'Track 2', detail: '', undo: { type: 'subtitle-track', index: -1 } } },
      live: { ok: true, done: { kind: 'seek', title: '', detail: '', seek: 'live', playing: 'live' } },
      remove: { ok: true, done: { kind: 'favorite', title: 'Alpha', detail: '', on: false, undo: { type: 'favorite', key: 'ch1', on: true } } },
    };
    const { dom, doc } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? replies[String(command.text)] : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of Object.keys(replies)) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    }
    const undos = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'))
      .map(turn => !!turn.querySelector('.ai-reply .result-action'));
    // The guide stopped what played, back to live from a catch-up tuned anew,
    // and the later removal of Alpha replaced its addition.
    expect(undos).toEqual([false, false, true, false, false, false, true]);
    dom.window.close();
  });

  it('says the TV is busy, or did not answer, without searching the words', async () => {
    const replies: Record<string, unknown> = {
      busy: { ok: false, error: 'busy' },
      louder: { ok: false, error: 'unavailable' },
    };
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask' ? replies[String(command.text)] : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of Object.keys(replies)) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    }
    const notes = Array.from(doc.querySelectorAll('#ai-thread .ai-turn .search-note')).map(note => note.textContent);
    expect(notes).toEqual(["Close what's open on the TV first.", "The TV didn't respond. Try again."]);
    expect(sent.filter(c => c.type === 'search')).toEqual([]);
    dom.window.close();
  });

  it('keeps the examples and channels above the conversation as they were', async () => {
    const airing = (detail: string) => [{ key: 'ch1', name: 'Charlie', detail }];
    const { dom, doc, pushState } = remotePage({ ...STATE, ai: true, recent: airing('First show') },
      () => ({ ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const chip = doc.querySelector('.ask-example');
    const row = doc.querySelector('#search-start .result-row');
    // A state change that leaves the section's rows alone keeps its nodes;
    // what airs on a channel changes in place.
    pushState({ ...STATE, ai: true, recent: airing('Next show'), playing: { kind: 'live', title: 'Delta', detail: '', paused: true } });
    for (let i = 0; i < 4; i += 1) await tick();
    expect(doc.querySelector('.ask-example')).toBe(chip);
    expect(doc.querySelector('#search-start .result-row')).toBe(row);
    expect(row!.querySelector('.result-detail')!.textContent).toBe('Next show');
    dom.window.close();
  });

  it('tunes a recent channel row by its entry after the list changed it, though its name and key stayed', async () => {
    const recent = (cid: string) => [{ key: 'ch1', cid, name: 'Charlie', detail: '' }];
    const { dom, doc, sent, pushState } = remotePage({ ...STATE, ai: true, recent: recent('c1') },
      command => (command.type === 'play-channel' && command.cid === 'c1' ? { ok: false, error: 'missing' } : { ok: true }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const play = () => doc.querySelector<HTMLButtonElement>('#search-start .result-action')!;
    play().click();
    await tick();
    await tick();
    expect(play().disabled).toBe(true);
    pushState({ ...STATE, ai: true, recent: recent('c2') });
    for (let i = 0; i < 4; i += 1) await tick();
    expect(play().disabled).toBe(false);
    play().click();
    await tick();
    expect(sent).toContainEqual({ type: 'play-channel', key: 'ch1', cid: 'c2' });
    dom.window.close();
  });

  it('disables a row the TV has no more though its turn rendered anew before the reply', async () => {
    const start = Date.UTC(2030, 0, 1, 20);
    let answer: (reply: unknown) => void = () => {};
    const { dom, doc } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'ask') {
        return { ok: true, done: { kind: 'reminder', title: 'Match', detail: '', start, undo: { type: 'unremind', key: 'ch9', start } },
          results: { titles: [], channels: [], programs: [
            { key: 'ch1', cid: 'c1', pid: 'p1', start, stop: start + 3600000, title: 'Charlie', channel: 'Alpha', live: false, reminder: false },
          ] } };
      }
      return command.type === 'program' ? new Promise((resolve) => { answer = resolve; }) : { ok: true };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'remind me';
    doc.querySelector<HTMLFormElement>('#search-form')!
      .dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 4; i += 1) await tick();
    const turn = doc.querySelector('#ai-thread .ai-turn')!;
    const reminder = () => turn.querySelector<HTMLButtonElement>('.result-row .result-action')!;
    const before = reminder();
    before.click();
    await tick();
    turn.querySelector<HTMLButtonElement>('.ai-reply .result-action')!.click();
    await tick();
    await tick();
    expect(reminder()).not.toBe(before);
    answer({ ok: false, error: 'missing' });
    for (let i = 0; i < 4; i += 1) await tick();
    expect(reminder().disabled).toBe(true);
    dom.window.close();
  });

  it('reads out only the latest of outcomes that land together', async () => {
    const { dom, doc } = remotePage({ ...STATE, ai: true }, command => (command.type !== 'ask' ? { ok: true }
      : command.text === 'remind' ? { ok: true, done: { kind: 'reminder', title: 'Match', detail: '', start: 1 } }
        : { ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } }));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const status = doc.querySelector('#ai-status')!;
    const read: string[] = [];
    new dom.window.MutationObserver(() => { if (status.textContent) read.push(status.textContent); })
      .observe(status, { childList: true, characterData: true, subtree: true });
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of ['remind', 'tune']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    }
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(read).toEqual(['Done on TV']);
    dom.window.close();
  });

  it('leaves the page where the user is when a reply comes in', async () => {
    let answer: (reply: unknown) => void = () => {};
    const { dom, doc } = remotePage({ ...STATE, ai: true }, command => (command.type === 'ask'
      ? new Promise((resolve) => { answer = resolve; }) : { ok: true, results: { channels: [], programs: [], titles: [] } }));
    const scrolled = vi.fn();
    dom.window.HTMLElement.prototype.scrollIntoView = scrolled;
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    const done = { ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } };
    const ask = async (text: string) => {
      input.focus();
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    };
    await ask('first');
    // The keyboard stays up for the next request.
    expect(doc.activeElement).toBe(input);
    scrolled.mockClear();
    answer(done);
    for (let i = 0; i < 4; i += 1) await tick();
    expect(scrolled).toHaveBeenCalledTimes(1);

    await ask('second');
    input.value = 'next';
    scrolled.mockClear();
    answer(done);
    for (let i = 0; i < 4; i += 1) await tick();
    expect(scrolled).not.toHaveBeenCalled();
    dom.window.close();
  });

  it('fails a request at once while the TV is unreachable, and never sends one dropped from view', async () => {
    // The TV drops off the network as the first request goes out.
    let online = true;
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'ask' && command.text === 'first') online = false;
      return online ? { ok: true, done: { kind: 'tune', title: String(command.text), detail: '' } } : OFFLINE;
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    const send = (text: string) => {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    };
    const asked = () => sent.filter(c => c.type === 'ask').map(c => c.text);
    send('first');
    for (let i = 0; i < 4; i += 1) await tick();
    // The TV is gone: the next request fails at once rather than wait out a timeout.
    send('second');
    for (let i = 0; i < 4; i += 1) await tick();
    expect(asked()).toEqual(['first']);
    const last = Array.from(doc.querySelectorAll('#ai-thread .ai-turn')).pop()!;
    expect(last.querySelector('.search-note.err')!.textContent).toBe("The TV didn't respond. Try again.");

    // Past the last 20, a request that left the conversation is never sent.
    // Back online, a request checks the TV is there and goes out.
    online = true;
    sent.length = 0;
    for (let n = 0; n < 21; n += 1) send(`q${n}`);
    for (let i = 0; i < 80; i += 1) await tick();
    expect(doc.querySelectorAll('#ai-thread .ai-turn')).toHaveLength(20);
    expect(asked()).toEqual(Array.from({ length: 20 }, (_, n) => `q${n + 1}`));
    expect(sent[0]).toEqual({ type: 'hello' });
    dom.window.close();
  });

  it('offers the AI when the words find nothing', async () => {
    for (const ai of [true, false]) {
      const { dom, doc } = remotePage({ ...STATE, ai }, () => ({ ok: true, results: { channels: [], programs: [], titles: [] } }));
      doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
      await tick();
      await tick();
      const input = doc.querySelector<HTMLInputElement>('#search-input')!;
      input.value = 'something to watch tonight';
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      await new Promise(resolve => setTimeout(resolve, 400));
      await tick();
      expect(doc.querySelector('#search-note')!.textContent).toBe(ai ? 'No matches. Send to ask AI.' : 'No results found.');
      dom.window.close();
    }
  });

  it('brings the plain results into view below a conversation', async () => {
    const { dom, doc } = remotePage({ ...STATE, ai: true }, command => (
      command.type === 'ask' ? { ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } }
        : { ok: true, results: { channels: [{ key: 'ch2', name: 'Delta', detail: '' }], programs: [], titles: [] } }
    ));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    input.value = 'play charlie';
    doc.querySelector<HTMLFormElement>('#search-form')!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    for (let i = 0; i < 4; i += 1) await tick();
    const results = doc.querySelector<HTMLElement>('#search-results')!;
    const shown = vi.fn();
    results.scrollIntoView = shown;
    input.value = 'del';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 400));
    await tick();
    expect(results.textContent).toContain('Delta');
    expect(shown).toHaveBeenCalled();
    dom.window.close();
  });

  it('takes a request sent while the last is still answered, in order', async () => {
    const { dom, doc, sent } = remotePage({ ...STATE, ai: true }, command => (
      command.type === 'ask' ? { ok: true, done: { kind: 'tune', title: String(command.text), detail: '' } } : { ok: true }
    ));
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    for (const text of ['first', 'second']) {
      input.value = text;
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    }
    // Both show at once, the second still waiting its turn.
    expect(Array.from(doc.querySelectorAll('#ai-thread .ai-bubble')).map(b => b.textContent)).toEqual(['first', 'second']);
    expect(input.value).toBe('');
    for (let i = 0; i < 6; i += 1) await tick();
    expect(sent.filter(c => c.type === 'ask').map(c => c.text)).toEqual(['first', 'second']);
    expect(doc.querySelectorAll('#ai-thread .ai-reply')).toHaveLength(2);
    dom.window.close();
  });

  it('keeps the conversation as it goes, with the plain results under a failed request', async () => {
    let asks = 0;
    const { dom, doc } = remotePage({ ...STATE, ai: true }, (command) => {
      if (command.type === 'ask') {
        asks += 1;
        return asks === 1
          ? { ok: true, done: { kind: 'tune', title: 'Charlie', detail: '' } }
          : { ok: false, error: 'failed' };
      }
      if (command.type === 'search') {
        return { ok: true, results: { channels: [{ key: 'ch2', name: 'Delta', detail: '' }], programs: [], titles: [] } };
      }
      return { ok: true };
    });
    doc.querySelector<HTMLButtonElement>('[data-tab="search"]')!.click();
    await tick();
    await tick();
    const input = doc.querySelector<HTMLInputElement>('#search-input')!;
    const form = doc.querySelector<HTMLFormElement>('#search-form')!;
    const results = doc.querySelector('#search-results')!;
    const start = doc.querySelector('#search-start')!;
    expect(start.textContent).toContain('Charlie');
    const send = async (text: string) => {
      input.value = text;
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      // The keyboard's search key asks the AI when it is on.
      form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
      for (let i = 0; i < 4; i += 1) await tick();
    };
    await send('play charlie');
    await send('something odd');
    const turns = Array.from(doc.querySelectorAll('#ai-thread .ai-turn'));
    expect(turns.map(turn => turn.querySelector('.ai-bubble')!.textContent)).toEqual(['play charlie', 'something odd']);
    expect(turns[0].textContent).toContain('Done on TV');
    expect(turns[1].querySelector('.search-note.err')!.textContent).toBe('AI search failed. Showing all results.');
    expect(turns[1].textContent).toContain('Delta');
    // The recent channels stay above the conversation, a scroll up.
    expect(start.textContent).toContain('Charlie');
    expect(results.textContent).toBe('');
    // Typing again searches below the conversation, which stays.
    input.value = 'del';
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 400));
    await tick();
    expect(results.textContent).toContain('Delta');
    expect(doc.querySelectorAll('#ai-thread .ai-turn')).toHaveLength(2);
    expect(start.textContent).toContain('Charlie');
    dom.window.close();
  });
});

describe('phone page pairing memory', () => {
  const emptyState = { playlists: [], xtreamAccounts: [], manualEpgSources: [] };

  function open(url: string, fetchMock: (url: string) => Promise<unknown>, storedToken = ''): JSDOM {
    return new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url,
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        if (storedToken) window.localStorage.setItem('iptv_setup_token', storedToken);
        window.fetch = vi.fn(fetchMock) as unknown as typeof window.fetch;
      },
    });
  }

  it('keeps the QR token out of the address bar and remembers it', async () => {
    const dom = open('http://host/?token=abc123', (url) => {
      if (url === '/setup-state?token=abc123') return Promise.resolve(response(emptyState));
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      return new Promise(() => {});
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(dom.window.location.href).toBe('http://host/');
    expect(dom.window.localStorage.getItem('iptv_setup_token')).toBe('abc123');
    expect(dom.window.document.querySelector<HTMLElement>('#pair-card')!.hidden).toBe(true);
    dom.window.close();
  });

  it('opens paired from an earlier visit without a token in the address', async () => {
    const dom = open('http://host/', (url) => {
      if (url === '/setup-state?token=kept') return Promise.resolve(response(emptyState));
      if (url.indexOf('/uploads?token=') === 0) return Promise.resolve(response([]));
      return new Promise(() => {});
    }, 'kept');
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(dom.window.document.querySelector<HTMLElement>('#pair-card')!.hidden).toBe(true);
    expect(dom.window.document.querySelector<HTMLElement>('#app-tabs')!.hidden).toBe(false);
    dom.window.close();
  });

  it('asks for the pairing code again once the TV rejects a remembered token', async () => {
    const dom = open('http://host/', (url) => {
      if (url.indexOf('token=stale') >= 0) return Promise.resolve(response({ error: 'Invalid setup token' }, 403));
      return new Promise(() => {});
    }, 'stale');
    await new Promise(resolve => setTimeout(resolve, 0));

    const doc = dom.window.document;
    expect(doc.querySelector<HTMLElement>('#pair-card')!.hidden).toBe(false);
    expect(doc.querySelector<HTMLElement>('#app-tabs')!.hidden).toBe(true);
    expect(doc.querySelector<HTMLElement>('#setup-card')!.hidden).toBe(true);
    expect(dom.window.localStorage.getItem('iptv_setup_token')).toBeNull();
    dom.window.close();
  });
});

describe('phone page pairing across tabs', () => {
  const emptyState = { playlists: [], xtreamAccounts: [], manualEpgSources: [] };

  function open(url: string, fetchMock: (url: string) => Promise<unknown>, storedToken: string): JSDOM {
    return new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url,
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.localStorage.setItem('iptv_setup_token', storedToken);
        window.fetch = vi.fn(fetchMock) as unknown as typeof window.fetch;
      },
    });
  }

  const answer = (good: string) => (url: string): Promise<unknown> => {
    if (url.indexOf(`token=${good}`) < 0) return Promise.resolve(response({ error: 'Invalid setup token' }, 403));
    if (url.indexOf('/setup-state?') === 0) return Promise.resolve(response(emptyState));
    if (url.indexOf('/uploads?') === 0) return Promise.resolve(response([]));
    return new Promise(() => {});
  };

  it('keeps a token another tab saved when its own old one is refused', async () => {
    const dom = open('http://host/', answer('fresh'), 'stale');
    dom.window.localStorage.setItem('iptv_setup_token', 'fresh');
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(dom.window.localStorage.getItem('iptv_setup_token')).toBe('fresh');
    expect(dom.window.document.querySelector<HTMLElement>('#pair-card')!.hidden).toBe(true);
    dom.window.close();
  });

  it('falls back to the saved token when an old QR link is refused', async () => {
    const dom = open('http://host/?token=old', answer('kept'), 'kept');
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(dom.window.localStorage.getItem('iptv_setup_token')).toBe('kept');
    expect(dom.window.document.querySelector<HTMLElement>('#pair-card')!.hidden).toBe(true);
    dom.window.close();
  });
});

describe('phone page refused for an older token', () => {
  it('resends a command refused for the token the page has since replaced, staying connected', async () => {
    let refuseHello: () => void = () => {};
    let polls = 0;
    const fetchMock = vi.fn((url: string) => {
      if (url.indexOf('token=stale') >= 0) {
        if (url.indexOf('/companion/command') === 0) {
          return new Promise((resolve) => { refuseHello = () => resolve(response({ error: 'Invalid setup token' }, 403)); });
        }
        return Promise.resolve(response({ error: 'Invalid setup token' }, 403));
      }
      if (url.indexOf('/companion/state') === 0) {
        if (polls++ > 0) return new Promise(() => {});
        return Promise.resolve(response({ version: 1, state: { section: 'live', playing: null } }));
      }
      if (url.indexOf('/companion/command') === 0) return Promise.resolve(response({ ok: true }));
      if (url.indexOf('/setup-state?') === 0) return Promise.resolve(response({ playlists: [], xtreamAccounts: [], manualEpgSources: [] }));
      if (url.indexOf('/uploads?') === 0) return Promise.resolve(response([]));
      return new Promise(() => {});
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.document.cookie = 'iptv_setup_tab=remote; Path=/';
        window.localStorage.setItem('iptv_setup_token', 'stale');
        window.fetch = fetchMock as unknown as typeof window.fetch;
      },
    });
    // Another tab paired again.
    dom.window.localStorage.setItem('iptv_setup_token', 'fresh');
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    refuseHello();
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    const hellos = fetchMock.mock.calls.filter(call => call[0] === '/companion/command?token=fresh');
    expect(hellos.length).toBeGreaterThanOrEqual(2);
    expect(dom.window.document.querySelector<HTMLElement>('#remote-notice')!.hidden).toBe(true);
    dom.window.close();
  });

  it('polls again at once when a poll is refused for the token the page has since replaced', async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url.indexOf('/companion/command') === 0) return new Promise(() => {});
      if (url.indexOf('/companion/state?token=stale') === 0) return Promise.resolve(response({ error: 'Invalid setup token' }, 403));
      if (url.indexOf('/companion/state?token=fresh') === 0) {
        return Promise.resolve(response({ version: 1, state: { section: 'live', playing: null } }));
      }
      if (url.indexOf('/setup-state?') === 0) return Promise.resolve(response({ playlists: [], xtreamAccounts: [], manualEpgSources: [] }));
      if (url.indexOf('/uploads?') === 0) return Promise.resolve(response([]));
      return new Promise(() => {});
    });
    const dom = new JSDOM(PAGE_HTML, {
      runScripts: 'dangerously',
      url: 'http://host/',
      beforeParse(window) {
        Object.defineProperty(window.navigator, 'languages', { value: ['en'] });
        window.document.cookie = 'iptv_setup_tab=remote; Path=/';
        window.localStorage.setItem('iptv_setup_token', 'stale');
        window.fetch = fetchMock as unknown as typeof window.fetch;
      },
    });
    dom.window.localStorage.setItem('iptv_setup_token', 'fresh');
    await new Promise(resolve => setTimeout(resolve, 0));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(fetchMock.mock.calls.some(call => String(call[0]).indexOf('/companion/state?token=fresh') === 0)).toBe(true);
    expect(dom.window.document.querySelector<HTMLElement>('#remote-notice')!.hidden).toBe(true);
    dom.window.close();
  });
});
