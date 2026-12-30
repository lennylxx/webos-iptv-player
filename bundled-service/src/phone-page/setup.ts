// The Setup tab: pairing, sources, EPG, online subtitles, AI settings, and
// M3U uploads; also the language menu and the page's static strings.
import { uploadPath, type UploadListItem } from '../shared/upload';
import type { AiState, ManualEpgSource, OnlineSubtitleState, SetupActionPayload, SetupState } from '../shared/setup';
import { authenticatedUrl, onTokenRejected, onTokenReplaced, rejectSetupToken, setSetupToken, setupToken } from './auth';
import { isLocale, locale, LOCALE_CODES, localeName, setLocale, tr, trPlural, type Locale, type MessageKey } from './i18n';
import * as remote from './remote';
import { byId, clear, query } from './dom';
import { completeServerUrl, originOf } from '../shared/server-url';
import { ROUTES, setupActionPath } from '../shared/routes';
import {
  AUDIO_PRESETS, findAudioLanguage, findSubtitleLanguage, searchAudioLanguages, searchSubtitleLanguages, SUBTITLE_PRESETS,
} from '../shared/subtitle-languages';

type UploadedSource = SetupState['uploadedPlaylists'][number];
type Field = HTMLInputElement | HTMLSelectElement;

const CREDENTIAL_MASK = '********';

function field(form: HTMLFormElement, name: string): Field {
  return form.elements.namedItem(name) as Field;
}

const drop = byId<HTMLLabelElement>('drop');
const fileEl = byId<HTMLInputElement>('file');
const list = byId<HTMLUListElement>('list');
const configuredList = byId('configured-list');
const pairCard = byId('pair-card');
const pairForm = byId<HTMLFormElement>('pair-form');
const pairCode = byId<HTMLInputElement>('pair-code');
const pairSlots = pairForm.querySelectorAll<HTMLElement>('.pair-slot');
const pairStatus = query('.pair-status', pairForm);
export const setupCard = byId('setup-card');
const languageTrigger = byId<HTMLButtonElement>('language-trigger');
const languageMenu = byId('language-menu');
const languageCurrent = byId('language-current');
const subtitleForm = query<HTMLFormElement>('[data-action="online-subtitles"]');
const subtitleState = byId('subtitle-state');
const preferredLanguage = query<HTMLSelectElement>('[name="preferredLanguage"]', subtitleForm);
const audioLanguage = query<HTMLSelectElement>('[name="audioLanguage"]', subtitleForm);
const showSubtitles = query<HTMLSelectElement>('[name="showSubtitles"]', subtitleForm);
const languageEditor = byId('subtitle-language-editor');
const languageSearch = byId<HTMLInputElement>('subtitle-language-search');
const languageResults = byId('subtitle-language-results');
// The select whose "More languages…" the search below answers.
let searchingFor = preferredLanguage;
// Subtitles pick a script; audio picks a spoken language.
function languageList(select: HTMLSelectElement) {
  return select === audioLanguage
    ? { presets: AUDIO_PRESETS, find: findAudioLanguage, search: searchAudioLanguages }
    : { presets: SUBTITLE_PRESETS, find: findSubtitleLanguage, search: searchSubtitleLanguages };
}
for (const select of [audioLanguage, preferredLanguage]) {
  const more = query<HTMLOptionElement>('[value="more"]', select);
  for (const language of languageList(select).presets) select.add(new Option(language.label, language.code), more);
}

function showLanguage(select: HTMLSelectElement, value: string): void {
  const selected = languageList(select).find(value);
  const saved = select.querySelector<HTMLOptionElement>('[data-saved-language]');
  if (saved && saved.value !== value) saved.remove();
  if (selected && !selected.preset && saved?.value !== value) {
    const option = new Option(selected.label, selected.code);
    option.dataset.savedLanguage = '';
    select.add(option, query<HTMLOptionElement>('[value="more"]', select));
  }
  select.value = value;
  select.dataset.lastValue = value;
  if (select === searchingFor) languageEditor.hidden = true;
}

function renderLanguageResults(): void {
  const choices = languageList(searchingFor).search(languageSearch.value);
  clear(languageResults);
  if (!choices.length) languageResults.textContent = tr('noResults');
  for (const choice of choices) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.languageChoice = choice.code;
    button.textContent = choice.label;
    languageResults.appendChild(button);
  }
  languageResults.scrollTop = 0;
}

for (const select of [audioLanguage, preferredLanguage]) {
  select.addEventListener('change', () => {
    if (select.value !== 'more') select.dataset.lastValue = select.value;
    if (select.value !== 'more' && select !== searchingFor) return;
    // One search at a time: the select it leaves goes back to its language.
    const left = searchingFor;
    if (left !== select && left.value === 'more') showLanguage(left, left.dataset.lastValue || '');
    searchingFor = select;
    languageEditor.hidden = select.value !== 'more';
    if (!languageEditor.hidden) {
      // The search opens under the select it answers.
      select.parentElement!.after(languageEditor);
      languageSearch.value = '';
      renderLanguageResults();
    }
  });
}
languageSearch.addEventListener('input', renderLanguageResults);
languageSearch.addEventListener('keydown', event => {
  if (event.key !== 'Enter') return;
  event.preventDefault();
  languageResults.querySelector('button')?.focus();
});
languageResults.addEventListener('click', event => {
  const code = (event.target as HTMLElement).dataset.languageChoice;
  if (!code) return;
  showLanguage(searchingFor, code);
  searchingFor.dataset.dirty = 'true';
  // Focusing a select during a tap can reopen the phone's native picker.
  if (event.detail === 0) searchingFor.focus();
});

const aiForm = query<HTMLFormElement>('[data-action="ai"]');
const epgSourceList = byId('epg-source-list');
const addEpgSource = byId<HTMLButtonElement>('add-epg-source');

let uploadedSources: Record<string, UploadedSource> = {};
let manualEpgSources: ManualEpgSource[] = [];
let epgPlaylists: Array<{ id: string; name: string }> = [];
let epgDirty = false;
let lastState: Partial<SetupState> | null = null;

function closeLanguageMenu(): void {
  languageMenu.hidden = true;
  languageTrigger.setAttribute('aria-expanded', 'false');
}

function renderLanguageMenu(): void {
  clear(languageMenu);
  const current = locale();
  (Object.keys(LOCALE_CODES) as Locale[]).forEach((value) => {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = `language-option${value === current ? ' active' : ''}`;
    option.setAttribute('role', 'menuitemradio');
    option.setAttribute('aria-checked', value === current ? 'true' : 'false');
    option.dataset.locale = value;
    option.textContent = localeName(value);
    languageMenu.appendChild(option);
  });
  languageCurrent.textContent = LOCALE_CODES[current];
  languageTrigger.setAttribute('aria-label', `Language: ${localeName(current)}`);
  languageTrigger.setAttribute('title', localeName(current));
}

export function setStaticMessages(): void {
  document.documentElement.lang = locale();
  if (!languageEditor.hidden && !languageResults.childElementCount) renderLanguageResults();
  renderLanguageMenu();
  document.title = tr('title');
  query('meta[name="description"]').setAttribute('content', tr('subtitle'));
  query('.pair-title').textContent = tr('pairTitle');
  query('.pair-instructions').textContent = tr('pairInstructions');
  pairCode.setAttribute('aria-label', tr('pairCode'));
  query('.title').textContent = tr('title');
  query('.subtitle').textContent = tr('subtitle');
  document.querySelectorAll('[data-message]').forEach((el) => {
    el.textContent = tr(el.getAttribute('data-message') as MessageKey);
  });
  document.querySelectorAll('[data-placeholder-message]').forEach((el) => {
    el.setAttribute('placeholder', tr(el.getAttribute('data-placeholder-message') as MessageKey));
  });
  query('.primary').textContent = tr('drop');
  query('.or').textContent = tr('or');
  query('.browse').textContent = tr('browse');
  query('.section').textContent = tr('playlists');
  const empty = list.querySelector('.empty');
  if (empty) empty.textContent = tr('empty');
  document.querySelectorAll('[data-label-message]').forEach((el) => {
    const label = tr(el.getAttribute('data-label-message') as MessageKey);
    el.setAttribute('aria-label', label);
    el.setAttribute('title', label);
  });
  renderEpgSources();
  remote.render();
}

languageTrigger.addEventListener('click', () => {
  const opening = languageMenu.hidden;
  languageMenu.hidden = !opening;
  languageTrigger.setAttribute('aria-expanded', opening ? 'true' : 'false');
  if (opening) languageMenu.querySelector<HTMLElement>('.active')?.focus();
});

languageMenu.addEventListener('click', (event) => {
  const option = (event.target as Element).closest<HTMLElement>('[data-locale]');
  const value = option?.dataset.locale;
  if (!value || !isLocale(value)) return;
  setLocale(value);
  closeLanguageMenu();
  pairStatus.textContent = '';
  setStaticMessages();
  // Relabel now, rather than wait on a TV that may be busy.
  relabelSetup();
  languageTrigger.focus();
  if (!setupCard.hidden) void refreshSetupState();
});

// A touch anywhere else closes it, swipes included, which never click.
for (const type of ['click', 'touchstart']) {
  document.addEventListener(type, (event) => {
    if (!(event.target as Element).closest('.language-picker')) closeLanguageMenu();
  }, { passive: true });
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !languageMenu.hidden) {
    closeLanguageMenu();
    languageTrigger.focus();
  }
});

function showSetup(): void {
  pairCard.hidden = true;
  // The Setup tab reads the TV's state itself; another tab reads it once,
  // for a swipe to show.
  if (remote.show(() => void refreshSetupState(), hasAiServer) !== 'setup') void refreshSetupState();
  refresh();
}

function updatePairSlots(): void {
  const activeIndex = Math.min(pairCode.value.length, pairSlots.length - 1);
  pairSlots.forEach((slot, i) => {
    slot.textContent = pairCode.value.charAt(i);
    slot.classList.toggle('filled', i < pairCode.value.length);
    slot.classList.toggle('active', document.activeElement === pairCode && i === activeIndex);
  });
}

pairCode.addEventListener('input', () => {
  pairCode.value = pairCode.value.replace(/[^0-9]/g, '').slice(0, 4);
  updatePairSlots();
  if (pairCode.value.length === 4 && !pairCode.disabled) {
    pairForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  }
});
pairCode.addEventListener('focus', updatePairSlots);
pairCode.addEventListener('blur', updatePairSlots);

pairForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (pairCode.disabled || !pairForm.reportValidity()) return;
  pairCode.disabled = true;
  pairStatus.textContent = '';
  fetch(ROUTES.pair, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairCode.value }),
  }).then(response => response.json().then((data: { token: string }) => {
    if (!response.ok) throw new Error(response.status === 429 ? 'locked' : 'invalid');
    return data;
  })).then((data) => {
    setSetupToken(data.token);
    showSetup();
  }).catch((error: Error) => {
    pairStatus.textContent = tr(error.message === 'locked' ? 'pairLocked' : 'pairFailed');
    pairCode.disabled = false;
    pairCode.select();
  });
});

function requestSetupAction(payload: SetupActionPayload, onQueued?: () => void): Promise<void> {
  return fetch(authenticatedUrl(ROUTES.setupActions), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }).then(response => response.json().then((data: { id: number }) => {
    if (!response.ok) throw new Error('request');
    return data;
  })).then((data) => {
    if (onQueued) onQueued();
    return waitForSetup(data.id, 0);
  });
}

function epgControl(className: string, label: string, disabled: boolean, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `epg-source-control ${className}`;
  button.setAttribute('aria-label', label);
  button.title = label;
  button.disabled = disabled;
  button.onclick = onClick;
  return button;
}

function renderEpgScopeOptions(source: ManualEpgSource): HTMLDivElement {
  const scopeLabel = document.createElement('div');
  scopeLabel.className = 'epg-scope-label';
  scopeLabel.textContent = tr('appliesTo');
  const options = document.createElement('div');
  options.className = 'epg-scope-options';
  options.appendChild(scopeLabel);
  const all = document.createElement('button');
  all.type = 'button';
  all.className = `epg-scope-option${source.playlistIds.length === 0 ? ' selected' : ''}`;
  all.textContent = tr('allPlaylists');
  all.onclick = () => {
    source.playlistIds = [];
    epgDirty = true;
    renderEpgSources();
  };
  options.appendChild(all);
  for (const playlist of epgPlaylists) {
    const selected = source.playlistIds.indexOf(playlist.id) >= 0;
    const option = document.createElement('button');
    option.type = 'button';
    option.className = `epg-scope-option${selected ? ' selected' : ''}`;
    option.textContent = playlist.name;
    option.title = playlist.name;
    option.onclick = () => {
      const selectedIndex = source.playlistIds.indexOf(playlist.id);
      if (selectedIndex >= 0) source.playlistIds.splice(selectedIndex, 1);
      else source.playlistIds.push(playlist.id);
      epgDirty = true;
      renderEpgSources();
    };
    options.appendChild(option);
  }
  return options;
}

function renderEpgSources(): void {
  clear(epgSourceList);
  if (manualEpgSources.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'epg-source-empty';
    empty.textContent = tr('noProgramGuideSources');
    epgSourceList.appendChild(empty);
    return;
  }
  manualEpgSources.forEach((source, index) => {
    const row = document.createElement('div');
    row.className = 'epg-source-row';
    const head = document.createElement('div');
    head.className = 'epg-source-head';
    const priority = document.createElement('span');
    priority.className = 'epg-priority';
    priority.textContent = String(index + 1);
    const title = document.createElement('span');
    title.className = 'epg-source-title';
    title.textContent = tr('programGuideUrl');
    head.appendChild(priority);
    head.appendChild(title);
    head.appendChild(epgControl('up', tr('moveUp'), index === 0, () => {
      const previous = manualEpgSources[index - 1];
      manualEpgSources[index - 1] = manualEpgSources[index];
      manualEpgSources[index] = previous;
      epgDirty = true;
      renderEpgSources();
    }));
    head.appendChild(epgControl('down', tr('moveDown'), index === manualEpgSources.length - 1, () => {
      const next = manualEpgSources[index + 1];
      manualEpgSources[index + 1] = manualEpgSources[index];
      manualEpgSources[index] = next;
      epgDirty = true;
      renderEpgSources();
    }));
    head.appendChild(epgControl('remove', tr('remove'), false, () => {
      manualEpgSources.splice(index, 1);
      epgDirty = true;
      renderEpgSources();
    }));
    row.appendChild(head);

    const label = document.createElement('label');
    label.className = 'config-field';
    const labelText = document.createElement('span');
    labelText.textContent = tr('xmltvUrl');
    const input = document.createElement('input');
    input.className = 'config-input epg-url-input';
    input.type = 'url';
    input.required = true;
    input.placeholder = 'https://example.com/epg.xml';
    input.value = source.url;
    input.oninput = () => {
      source.url = input.value;
      epgDirty = true;
    };
    label.appendChild(labelText);
    label.appendChild(input);
    row.appendChild(label);

    row.appendChild(renderEpgScopeOptions(source));
    epgSourceList.appendChild(row);
  });
}

function refreshDirtyEpgScopes(): void {
  const rows = epgSourceList.querySelectorAll('.epg-source-row');
  manualEpgSources.forEach((source, index) => {
    source.playlistIds = source.playlistIds.filter(id => epgPlaylists.some(playlist => playlist.id === id));
    const current = rows[index] && rows[index].querySelector('.epg-scope-options');
    if (current && current.parentNode) current.parentNode.replaceChild(renderEpgScopeOptions(source), current);
  });
}

// Saves a form through the TV: saving, applying on the TV, then saved or failed.
function save(form: HTMLFormElement, payload: SetupActionPayload, afterQueued: () => void, onSaved?: () => void): void {
  const button = query<HTMLButtonElement>('.config-save', form);
  const status = query('.config-status', form);
  button.disabled = true;
  status.className = 'config-status';
  setMessage(status, 'saving');
  requestSetupAction(payload, () => {
    setMessage(status, 'applyingOnTv');
  }).then(() => {
    afterQueued();
    return refreshSetupState();
  }).then(() => {
    if (onSaved) onSaved();
    status.className = 'config-status ok';
    setMessage(status, 'savedToTv');
    button.disabled = false;
  }).catch((error: Error) => {
    status.className = 'config-status err';
    setMessage(status, error.message === 'timeout' ? 'setupTimedOut' : 'setupFailed');
    button.disabled = false;
  });
}

function submitEpgSetup(form: HTMLFormElement): void {
  if (!form.reportValidity()) return;
  const status = query('.config-status', form);
  const sources = manualEpgSources.map(source => ({ url: source.url.trim(), playlistIds: source.playlistIds.slice() }));
  const seenUrls: Record<string, true> = {};
  for (let i = 0; i < sources.length; i += 1) {
    if (seenUrls[sources[i].url]) {
      status.className = 'config-status err';
      setMessage(status, 'duplicateProgramGuideSource');
      epgSourceList.querySelectorAll<HTMLInputElement>('.epg-url-input')[i].focus();
      return;
    }
    seenUrls[sources[i].url] = true;
  }
  save(form, { type: 'manual-epg-sources', sources }, () => { epgDirty = false; });
}

function submitSetup(form: HTMLFormElement): void {
  const action = form.getAttribute('data-action');
  if (action === 'online-subtitles') {
    submitSubtitleSetup(form);
    return;
  }
  if (action === 'manual-epg-sources') {
    submitEpgSetup(form);
    return;
  }
  if (action === 'ai') {
    submitAiSetup(form);
    return;
  }
  if (!form.reportValidity()) return;
  const payload: Record<string, string> = { type: action || '' };
  form.querySelectorAll<Field>('[name]').forEach((input) => {
    payload[input.name] = input.value;
  });
  save(form, payload as unknown as SetupActionPayload, () => { /* the TV took it */ }, () => form.reset());
}

function clearMarks(form: HTMLFormElement, cleared: boolean): void {
  Array.from(form.elements).forEach((element) => {
    const input = element as HTMLElement;
    if (!input.dataset) return;
    input.dataset.dirty = '';
    if (cleared) input.dataset.cleared = '';
  });
}

// What a secret field sends: nothing when untouched or still masked, '' when
// cleared, else the new text.
function credentialUpdate(form: HTMLFormElement, name: string, keepCleared = false): string | undefined {
  const input = field(form, name);
  if (!input.dataset.dirty || input.value === CREDENTIAL_MASK) return undefined;
  // A mask this page hid for a new address is left to the TV, which keeps
  // or drops the key against the server it actually stores.
  if (keepCleared && input.dataset.cleared && !input.value) return undefined;
  if (/^\**$/.test(input.value)) return '';
  return input.value.trim();
}

function submitSubtitleSetup(form: HTMLFormElement): void {
  if (preferredLanguage.value === 'more' || audioLanguage.value === 'more') {
    languageSearch.focus();
    return;
  }
  const textUpdate = (name: string): string | undefined => {
    const input = field(form, name);
    return input.dataset.dirty ? input.value.trim() : undefined;
  };
  const payload: Extract<SetupActionPayload, { type: 'online-subtitles' }> = {
    type: 'online-subtitles',
    preferredLanguage: preferredLanguage.value,
    audioLanguage: audioLanguage.value,
    hideSameLanguageSubtitles: showSubtitles.value !== 'always',
  };
  const tmdbApiKey = credentialUpdate(form, 'tmdbApiKey');
  if (tmdbApiKey !== undefined) payload.tmdbApiKey = tmdbApiKey;
  const subdlApiKey = credentialUpdate(form, 'subdlApiKey');
  const assrtApiKey = credentialUpdate(form, 'assrtApiKey');
  if (subdlApiKey !== undefined) payload.subdlApiKey = subdlApiKey;
  if (assrtApiKey !== undefined) payload.assrtApiKey = assrtApiKey;
  const opensubtitles: Record<string, string> = {};
  const osFields: Array<[string, string | undefined]> = [
    ['apiKey', credentialUpdate(form, 'opensubtitlesApiKey')],
    ['username', textUpdate('opensubtitlesUsername')],
    ['password', credentialUpdate(form, 'opensubtitlesPassword')],
  ];
  for (const osField of osFields) if (osField[1] !== undefined) opensubtitles[osField[0]] = osField[1];
  if (Object.keys(opensubtitles).length > 0) payload.opensubtitles = opensubtitles;
  save(form, payload, () => clearMarks(form, false));
}

function submitAiSetup(form: HTMLFormElement): void {
  if (!form.reportValidity()) return;
  const baseUrl = completeServerUrl(field(form, 'baseUrl').value);
  const payload: Extract<SetupActionPayload, { type: 'ai' }> = {
    type: 'ai',
    baseUrl,
    model: field(form, 'aiModel').value.trim(),
  };
  const apiKey = credentialUpdate(form, 'aiApiKey', true);
  const extraHeaders = credentialUpdate(form, 'aiExtraHeaders', true);
  if (apiKey !== undefined) payload.apiKey = apiKey;
  if (extraHeaders !== undefined) payload.extraHeaders = extraHeaders;
  save(form, payload, () => clearMarks(form, true));
}

function sourceSwitch(sourceId: string, enabled: boolean): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `source-switch${enabled ? ' on' : ''}`;
  button.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  button.setAttribute('aria-label', tr(enabled ? 'enabled' : 'disabled'));
  button.title = tr(enabled ? 'enabled' : 'disabled');
  button.onclick = () => {
    button.disabled = true;
    requestSetupAction({ type: 'set-source-enabled', sourceId, enabled: !enabled })
      .then(refreshSetupState)
      .catch(() => { button.disabled = false; });
  };
  return button;
}

function configuredItem(kind: string, title: string, detail: string, sourceId: string, enabled: boolean): HTMLDivElement {
  const row = document.createElement('div');
  row.className = `configured-item${enabled ? '' : ' source-off'}`;
  const badge = document.createElement('span');
  badge.className = 'config-type';
  badge.textContent = kind;
  const content = document.createElement('div');
  content.className = 'configured-content';
  const name = document.createElement('div');
  name.className = 'configured-name';
  name.textContent = title;
  const info = document.createElement('div');
  info.className = 'configured-detail';
  info.textContent = detail;
  content.appendChild(name);
  content.appendChild(info);
  row.appendChild(badge);
  row.appendChild(content);
  if (sourceId) {
    row.appendChild(sourceSwitch(sourceId, enabled));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'configured-remove';
    remove.textContent = tr('remove');
    remove.onclick = () => {
      remove.disabled = true;
      remove.textContent = tr('removing');
      requestSetupAction({ type: 'remove-source', sourceId })
        .then(refreshSetupState)
        .catch(() => {
          remove.disabled = false;
          remove.textContent = tr('removeFailed');
        });
    };
    row.appendChild(remove);
  }
  return row;
}

function renderSources(state: Partial<SetupState>): void {
  clear(configuredList);
  let count = 0;
  for (const item of state.playlists || []) {
    configuredList.appendChild(configuredItem('URL', item.name, item.url, item.id, item.enabled !== false));
    count += 1;
  }
  for (const item of state.xtreamAccounts || []) {
    configuredList.appendChild(configuredItem(
      'XC', item.name, `${item.serverUrl} · ${item.username}`, item.id, item.enabled !== false));
    count += 1;
  }
  if (count === 0) {
    const empty = document.createElement('div');
    empty.className = 'configured-empty';
    empty.textContent = tr('noConfiguredSources');
    configuredList.appendChild(empty);
  }
}

// As the TV decides it: an AI server counts once it has an address and a model.
function hasAiServer(): boolean | null {
  if (!lastState) return null;
  const ai = lastState.ai;
  return !!ai && completeServerUrl(ai.baseUrl || '') !== '' && (ai.model || '').trim() !== '';
}

function renderSetupState(state: Partial<SetupState>): void {
  const hadAiServer = hasAiServer();
  lastState = state;
  // The Search tab's AI hint depends on it.
  if (hasAiServer() !== hadAiServer) remote.render();
  renderSources(state);
  epgPlaylists = [];
  for (const item of state.playlists || []) epgPlaylists.push({ id: item.id, name: item.name });
  for (const item of state.xtreamAccounts || []) epgPlaylists.push({ id: item.id, name: item.name });
  for (const item of state.uploadedPlaylists || []) epgPlaylists.push({ id: item.id, name: item.uploadId });
  if (!epgDirty) {
    manualEpgSources = (state.manualEpgSources || []).map(source => ({
      url: source.url,
      playlistIds: source.playlistIds.slice(),
    }));
    renderEpgSources();
  } else {
    refreshDirtyEpgScopes();
  }
  uploadedSources = {};
  for (const item of state.uploadedPlaylists || []) uploadedSources[item.uploadId] = item;
  refresh();
  renderSubtitleState(state.onlineSubtitles || ({} as OnlineSubtitleState));
  renderAiState(state.ai || ({} as AiState));
}

// New text for what the TV last sent, leaving the forms alone: the state may
// predate a save the TV has not confirmed yet.
// Shows a message that a language change rewrites: the key and any trailing
// detail, such as the server's reason, are kept on the node.
function setMessage(node: HTMLElement, key: MessageKey, detail = ''): void {
  node.dataset.messageKey = key;
  node.dataset.messageDetail = detail;
  node.textContent = tr(key) + detail;
}

function relabelSetup(): void {
  setupCard.querySelectorAll<HTMLElement>('[data-message-key]').forEach((node) => {
    node.textContent = tr(node.dataset.messageKey as MessageKey) + (node.dataset.messageDetail || '');
  });
  if (lastState) {
    renderSources(lastState);
    renderSubtitleStatus(lastState.onlineSubtitles || ({} as OnlineSubtitleState));
  }
  if (setupToken()) refresh();
}

function renderSubtitleState(state: OnlineSubtitleState): void {
  if (!preferredLanguage.dataset.dirty) showLanguage(preferredLanguage, state.preferredLanguage || '');
  if (!audioLanguage.dataset.dirty) showLanguage(audioLanguage, state.audioLanguage || '');
  if (!showSubtitles.dataset.dirty) showSubtitles.value = state.hideSameLanguageSubtitles === false ? 'always' : 'foreign';
  const setCredential = (name: string, configured: boolean | undefined): void => {
    const input = field(subtitleForm, name);
    if (!input.dataset.dirty) input.value = configured ? CREDENTIAL_MASK : '';
  };
  setCredential('tmdbApiKey', state.tmdbConfigured);
  setCredential('subdlApiKey', state.subdlConfigured);
  setCredential('assrtApiKey', state.assrtConfigured);
  setCredential('opensubtitlesApiKey', state.opensubtitlesApiKeyConfigured === undefined
    ? state.opensubtitlesConfigured : state.opensubtitlesApiKeyConfigured);
  setCredential('opensubtitlesPassword', state.opensubtitlesPasswordConfigured === undefined
    ? state.opensubtitlesConfigured : state.opensubtitlesPasswordConfigured);
  const username = field(subtitleForm, 'opensubtitlesUsername');
  if (!username.dataset.dirty) username.value = state.opensubtitlesUsername || '';
  renderSubtitleStatus(state);
}

function renderSubtitleStatus(state: OnlineSubtitleState): void {
  subtitleState.textContent = [
    `SubDL: ${tr(state.subdlConfigured ? 'configured' : 'notConfigured')}`,
    `Assrt: ${tr(state.assrtConfigured ? 'configured' : 'builtInAccess')}`,
    `OpenSubtitles: ${tr(state.opensubtitlesConfigured ? 'configured' : 'notConfigured')}`,
  ].join(' · ');
}

// A saved key stays on its server: once the address points elsewhere, the
// masked secrets clear so the TV drops them unless they are entered again.
function guardAiSecrets(): void {
  const sameServer = originOf(field(aiForm, 'baseUrl').value) === (aiForm.dataset.origin || '');
  for (const input of [field(aiForm, 'aiApiKey'), field(aiForm, 'aiExtraHeaders')]) {
    if (!sameServer && input.value === CREDENTIAL_MASK && !input.dataset.dirty) {
      input.value = '';
      input.dataset.dirty = 'true';
      input.dataset.cleared = 'true';
    } else if (sameServer && input.dataset.cleared && !input.value) {
      input.value = CREDENTIAL_MASK;
      input.dataset.dirty = '';
      input.dataset.cleared = '';
    }
  }
}

function renderAiState(state: AiState): void {
  const setText = (name: string, value: string | undefined): void => {
    const input = field(aiForm, name);
    if (!input.dataset.dirty) input.value = value || '';
  };
  const setCredential = (name: string, configured: boolean | undefined): void => {
    const input = field(aiForm, name);
    if (input.dataset.dirty) return;
    input.value = configured ? CREDENTIAL_MASK : '';
    // The TV's state now decides what the field shows; nothing to restore.
    input.dataset.cleared = '';
  };
  aiForm.dataset.origin = originOf(state.baseUrl || '');
  setText('baseUrl', state.baseUrl);
  setText('aiModel', state.model);
  setCredential('aiApiKey', state.apiKeyConfigured);
  setCredential('aiExtraHeaders', state.extraHeadersConfigured);
  // A refreshed server may differ from an address being typed.
  guardAiSecrets();
}

export function refreshSetupState(): Promise<void> {
  const sent = setupToken();
  return fetch(authenticatedUrl(ROUTES.setupState)).then((response) => {
    if (response.status === 403) rejectSetupToken(sent);
    if (!response.ok) throw new Error('state');
    return response.json() as Promise<Partial<SetupState>>;
  }).then(renderSetupState).catch(() => {
    // Keep the last synchronized state while the TV is temporarily busy.
  });
}

function waitForSetup(id: number, attempt: number): Promise<void> {
  return fetch(authenticatedUrl(setupActionPath(id)))
    .then(response => response.json().then((data: { pending: boolean }): Promise<void> | void => {
      if (!response.ok) throw new Error('request');
      if (!data.pending) return;
      if (attempt >= 40) throw new Error('timeout');
      return new Promise<void>(resolve => setTimeout(resolve, 250)).then(() => waitForSetup(id, attempt + 1));
    }));
}

document.querySelectorAll<HTMLFormElement>('.config-fields[data-action]').forEach((form) => {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submitSetup(form);
  });
});
addEpgSource.addEventListener('click', () => {
  manualEpgSources.push({ url: '', playlistIds: [] });
  epgDirty = true;
  renderEpgSources();
  const inputs = epgSourceList.querySelectorAll<HTMLInputElement>('.epg-url-input');
  inputs[inputs.length - 1].focus();
});
field(aiForm, 'baseUrl').addEventListener('input', guardAiSecrets);
for (const secretForm of [subtitleForm, aiForm]) {
  const markDirty = (event: Event): void => {
    (event.target as HTMLElement).dataset.dirty = 'true';
  };
  secretForm.addEventListener('input', markDirty);
  secretForm.addEventListener('change', markDirty);
  secretForm.addEventListener('focusin', (event) => {
    const input = event.target as HTMLInputElement;
    if (input.value === CREDENTIAL_MASK && input.select) input.select();
  });
  secretForm.addEventListener('keydown', (event) => {
    const input = event.target as HTMLInputElement;
    if (input.value === CREDENTIAL_MASK && (event.key === 'Backspace' || event.key === 'Delete')) {
      event.preventDefault();
      input.value = '';
      input.dataset.dirty = 'true';
    }
  });
  secretForm.addEventListener('beforeinput', (event) => {
    const input = event.target as HTMLInputElement;
    if (input.value === CREDENTIAL_MASK && event.inputType && event.inputType.indexOf('delete') === 0) {
      event.preventDefault();
      input.value = '';
      input.dataset.dirty = 'true';
    }
  });
}

// Drag-over highlight + drop handling. We listen on the whole document for
// dragover/dragleave so the highlight feels reactive across the page, but
// only the drop zone accepts the drop.
for (const type of ['dragenter', 'dragover']) {
  document.addEventListener(type, (event) => {
    event.preventDefault();
    drop.classList.add('drag');
  });
}
document.addEventListener('dragleave', (event) => {
  if (event.target === document || event.relatedTarget == null) drop.classList.remove('drag');
});
document.addEventListener('drop', (event) => {
  event.preventDefault();
  drop.classList.remove('drag');
  const files = event.dataTransfer && event.dataTransfer.files;
  if (files) Array.from(files).forEach(upload);
});
fileEl.addEventListener('change', () => {
  Array.from(fileEl.files || []).forEach(upload);
  fileEl.value = '';
});

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

interface RowOptions {
  name: string;
  sub?: string;
  msg?: string;
  msgClass?: string;
  cls?: string;
  sourceId?: string;
  enabled?: boolean;
  onCancel?: () => void;
}

// Build a single row. Returns the <li>. Layout:
//   [icon] [content: row1=name+size, row2=bar OR msg] [x]
function makeRow(opts: RowOptions): HTMLLIElement {
  const li = document.createElement('li');
  li.className = `item${opts.enabled === false ? ' source-off' : ''}`;
  if (opts.cls) li.classList.add(opts.cls);

  const icon = document.createElement('div');
  icon.className = 'icon';
  icon.textContent = 'M3U';

  const content = document.createElement('div');
  content.className = 'content';

  const row1 = document.createElement('div');
  row1.className = 'row1';
  const name = document.createElement('div');
  name.className = 'name';
  name.appendChild(document.createTextNode(opts.name));
  if (opts.sub) {
    const size = document.createElement('span');
    size.className = 'size';
    size.textContent = `(${opts.sub})`;
    name.appendChild(size);
  }
  row1.appendChild(name);

  const row2 = document.createElement('div');
  row2.className = 'row2';
  const bar = document.createElement('div');
  bar.className = 'bar';
  bar.appendChild(document.createElement('i'));
  const msg = document.createElement('div');
  msg.className = 'msg';
  if (opts.msg) msg.textContent = opts.msg;
  if (opts.msgClass) msg.classList.add(opts.msgClass);
  row2.appendChild(bar);
  row2.appendChild(msg);

  content.appendChild(row1);
  content.appendChild(row2);

  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'x';
  x.textContent = '✕';
  if (opts.onCancel) x.onclick = opts.onCancel;

  li.appendChild(icon);
  li.appendChild(content);
  if (opts.sourceId) li.appendChild(sourceSwitch(opts.sourceId, opts.enabled !== false));
  li.appendChild(x);
  return li;
}

// Refresh persisted rows from /uploads. Leaves in-progress and just-finished
// rows (data-id set after success) alone so a stale fetch doesn't wipe them.
function refresh(): void {
  fetch(authenticatedUrl(ROUTES.uploads)).then(response => response.json() as Promise<UploadListItem[]>).then((items) => {
    const existingIds: Record<string, HTMLElement> = {};
    list.querySelectorAll<HTMLElement>('li[data-id]').forEach((node) => {
      existingIds[node.dataset.id as string] = node;
    });
    const seen: Record<string, true> = {};
    for (const item of items) {
      seen[item.id] = true;
      const existing = existingIds[item.id];
      if (existing && !existing.classList.contains('persisted')) continue;
      if (existing) existing.remove();
      const source = uploadedSources[item.id];
      const li = makeRow({
        name: item.name,
        sub: trPlural('channelCount', item.count),
        msg: '✓',
        msgClass: 'ok',
        cls: 'persisted',
        sourceId: source && source.id,
        enabled: !source || source.enabled !== false,
        onCancel: () => {
          fetch(authenticatedUrl(uploadPath(item.id)), { method: 'DELETE' }).then(refresh);
        },
      });
      li.dataset.id = item.id;
      list.appendChild(li);
    }
    // Drop persisted rows whose ids no longer exist on the server.
    Object.keys(existingIds).forEach((id) => {
      if (!seen[id]) existingIds[id].remove();
    });
    maybeShowEmpty();
  }).catch(() => { /* keep stale list on network failure */ });
}

function maybeShowEmpty(): void {
  const rows = list.querySelectorAll('.item');
  const empty = list.querySelector('.empty');
  if (rows.length === 0 && !empty) {
    const placeholder = document.createElement('li');
    placeholder.className = 'empty';
    placeholder.textContent = tr('empty');
    list.appendChild(placeholder);
  } else if (rows.length > 0 && empty) {
    empty.remove();
  }
}

function upload(file: File): void {
  list.querySelector('.empty')?.remove();

  const xhr = new XMLHttpRequest();
  const li = makeRow({
    name: file.name,
    sub: fmtSize(file.size),
    onCancel: () => {
      xhr.abort();
      li.remove();
      maybeShowEmpty();
    },
  });
  list.insertBefore(li, list.firstChild);
  const bar = query('.bar > i', li);
  const msg = query('.msg', li);
  const xBtn = query<HTMLButtonElement>('.x', li);

  xhr.upload.onprogress = (event) => {
    if (!event.lengthComputable) return;
    bar.style.width = `${Math.round(event.loaded / event.total * 100)}%`;
  };
  xhr.onload = () => {
    let data: { id: string; error?: string } | null = null;
    try {
      data = JSON.parse(xhr.responseText);
    } catch {
      // Not JSON: an error page.
    }
    if (xhr.status >= 200 && xhr.status < 300 && data) {
      const id = data.id;
      li.classList.add('done');
      setMessage(msg, 'success');
      msg.classList.add('ok');
      li.dataset.id = id;
      xBtn.onclick = () => {
        fetch(authenticatedUrl(uploadPath(id)), { method: 'DELETE' }).then(refresh);
      };
      setTimeout(refresh, 300);
    } else {
      li.classList.add('err');
      setMessage(msg, 'failed', (data && data.error) || `HTTP ${xhr.status}`);
      msg.classList.add('err');
    }
  };
  xhr.onerror = () => {
    li.classList.add('err');
    setMessage(msg, 'networkError');
    msg.classList.add('err');
  };

  xhr.open('POST', authenticatedUrl(`${ROUTES.uploads}?name=${encodeURIComponent(file.name)}`));
  xhr.setRequestHeader('Content-Type', 'text/plain; charset=utf-8');
  xhr.send(file);
}

function showPairing(): void {
  remote.hide();
  pairCode.value = '';
  pairCode.disabled = false;
  pairStatus.textContent = '';
  updatePairSlots();
  pairCard.hidden = false;
  pairCode.focus();
}

/** Shows the page: paired already from the QR code or an earlier visit, else the pairing code. */
export function start(): void {
  setStaticMessages();
  onTokenRejected(showPairing);
  onTokenReplaced(showSetup);
  if (setupToken()) {
    showSetup();
  } else {
    showPairing();
  }
  setInterval(() => {
    if (!setupCard.hidden) void refreshSetupState();
  }, 5000);
}
