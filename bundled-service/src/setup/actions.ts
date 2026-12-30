import type { ManualEpgSource, OpenSubtitlesCredentials, SetupAction, SetupActionPayload } from '../shared/setup';
import {
  audioLanguage,
  booleanValue,
  completeHttpUrl,
  httpUrl,
  objectValue,
  stringValue,
  subtitleLanguage,
} from './validation';

export type { SetupAction, SetupActionPayload } from '../shared/setup';

function passwordValue(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new Error('Invalid password');
  }
  return value;
}

function optionalApiKey(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 256) throw new Error(`Invalid ${field}`);
  return value.trim();
}

function optionalSecret(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > maxLength) throw new Error(`Invalid ${field}`);
  return value.trim();
}

function parseManualEpgSources(value: unknown): ManualEpgSource[] {
  if (!Array.isArray(value) || value.length > 100) {
    throw new Error('Invalid program guide sources');
  }
  const seen: Record<string, boolean> = {};
  return value.map(source => {
    const item = objectValue(source);
    if (!Array.isArray(item.playlistIds) || item.playlistIds.length > 100) {
      throw new Error('Invalid program guide playlist scope');
    }
    const url = httpUrl(item.url, 'program guide URL');
    const playlistIds = item.playlistIds.map(id =>
      stringValue(id, 'playlist id', 120));
    if (seen[url]) throw new Error('Duplicate program guide source URL');
    seen[url] = true;
    return { url, playlistIds };
  });
}

export function parseSetupAction(value: unknown): SetupActionPayload {
  const input = objectValue(value);
  if (input.type === 'playlist') {
    return {
      type: 'playlist',
      name: stringValue(input.name, 'playlist name', 120, false),
      url: httpUrl(input.url, 'playlist URL'),
    };
  }
  if (input.type === 'xtream') {
    return {
      type: 'xtream',
      serverUrl: httpUrl(input.serverUrl, 'server URL'),
      username: stringValue(input.username, 'username', 256),
      password: passwordValue(input.password),
    };
  }
  if (input.type === 'manual-epg-sources') {
    return {
      type: 'manual-epg-sources',
      sources: parseManualEpgSources(input.sources),
    };
  }
  if (input.type === 'remove-source') {
    return {
      type: 'remove-source',
      sourceId: stringValue(input.sourceId, 'source id', 120),
    };
  }
  if (input.type === 'set-source-enabled') {
    return {
      type: 'set-source-enabled',
      sourceId: stringValue(input.sourceId, 'source id', 120),
      enabled: booleanValue(input.enabled, 'source enabled state'),
    };
  }
  if (input.type === 'online-subtitles') {
    const subdlApiKey = optionalApiKey(input.subdlApiKey, 'SubDL API key');
    const tmdbApiKey = optionalSecret(input.tmdbApiKey, 'TMDB API key', 1024);
    const audio = input.audioLanguage === undefined ? undefined : audioLanguage(input.audioLanguage);
    const hideSame = input.hideSameLanguageSubtitles === undefined
      ? undefined
      : booleanValue(input.hideSameLanguageSubtitles, 'subtitle display');
    const assrtApiKey = optionalApiKey(input.assrtApiKey, 'Assrt token');
    let opensubtitles: OpenSubtitlesCredentials | null | undefined;
    if (input.opensubtitles === null) {
      opensubtitles = null;
    } else if (input.opensubtitles !== undefined) {
      const credentials = objectValue(input.opensubtitles);
      const apiKey = optionalApiKey(credentials.apiKey, 'OpenSubtitles API key');
      const username = optionalApiKey(credentials.username, 'OpenSubtitles username');
      const password = credentials.password === undefined
        ? undefined
        : credentials.password === ''
          ? ''
          : passwordValue(credentials.password);
      if (apiKey === undefined && username === undefined && password === undefined) {
        throw new Error('Invalid OpenSubtitles credentials');
      }
      opensubtitles = {
        ...(apiKey === undefined ? {} : { apiKey }),
        ...(username === undefined ? {} : { username }),
        ...(password === undefined ? {} : { password }),
      };
    }
    return {
      type: 'online-subtitles',
      preferredLanguage: subtitleLanguage(input.preferredLanguage),
      ...(audio === undefined ? {} : { audioLanguage: audio }),
      ...(hideSame === undefined ? {} : { hideSameLanguageSubtitles: hideSame }),
      ...(tmdbApiKey === undefined ? {} : { tmdbApiKey }),
      ...(subdlApiKey === undefined ? {} : { subdlApiKey }),
      ...(assrtApiKey === undefined ? {} : { assrtApiKey }),
      ...(opensubtitles === undefined ? {} : { opensubtitles }),
    };
  }
  if (input.type === 'ai') {
    const apiKey = optionalSecret(input.apiKey, 'AI API key', 1024);
    const extraHeaders = optionalSecret(input.extraHeaders, 'AI HTTP headers', 4096);
    const baseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() === ''
      ? ''
      : httpUrl(completeHttpUrl(input.baseUrl), 'AI server URL');
    return {
      type: 'ai',
      baseUrl,
      model: stringValue(input.model, 'AI model', 200, false),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(extraHeaders === undefined ? {} : { extraHeaders }),
    };
  }
  throw new Error('Invalid setup action type');
}

export class SetupActionStore {
  private actions: SetupAction[] = [];
  private nextId = 1;

  add(payload: SetupActionPayload): SetupAction {
    if (this.actions.length >= 100) throw new Error('Too many pending setup actions');
    const action = { ...payload, id: this.nextId++ } as SetupAction;
    this.actions.push(action);
    return action;
  }

  list(): SetupAction[] {
    return this.actions.map(action => ({ ...action }));
  }

  remove(id: number): boolean {
    let index = -1;
    for (let i = 0; i < this.actions.length; i++) {
      if (this.actions[i].id === id) {
        index = i;
        break;
      }
    }
    if (index < 0) return false;
    this.actions.splice(index, 1);
    return true;
  }
}
