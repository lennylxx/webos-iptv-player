import { accountInfo, type AccountOptions } from './account';
import { guideListings, legacyListings, xmlGuide, type EpgOptions } from './epg';
import { categories, legacyStreams, liveStreams, playlist, type XtreamReferenceProfile } from './live';
import type { CatalogOptions } from './media-info';
import { movieCatalog } from './movies';
import { seriesCatalog } from './series';

export interface FullPanelOptions {
  profile: 'full';
  account?: AccountOptions;
  catalog?: CatalogOptions;
  playback?: { redirect?: boolean };
  epg?: EpgOptions;
}

function fullPanel(origin: string, options: FullPanelOptions) {
  const movies = movieCatalog(origin, options.catalog);
  const series = seriesCatalog(origin, options.catalog);
  const media = new Set(movies.movies.map(m => '/movie/u1/p1/' + m.stream_id + '.' + m.container_extension));
  for (const season of Object.values(series.episodes)) {
    for (const episode of season) media.add('/series/u1/p1/' + episode.id + '.' + episode.container_extension);
  }
  return { ...movies, ...series, media, live: liveStreams(origin) };
}

export class XtreamPanel {
  readonly profile: XtreamReferenceProfile;
  readonly options?: FullPanelOptions;
  readonly catalog?: ReturnType<typeof fullPanel>;

  constructor(private readonly origin: string, config: XtreamReferenceProfile | FullPanelOptions) {
    this.profile = typeof config === 'string' ? config : config.profile;
    if (this.profile === 'full') {
      this.options = typeof config === 'string' ? { profile: 'full' } : config;
      this.catalog = fullPanel(origin, this.options);
    }
  }

  response(url: URL, overrides?: Map<string, { status: number; body: string }>) {
    const query = url.searchParams;
    if (url.origin !== this.origin || !['/player_api.php', '/get.php', '/xmltv.php'].includes(url.pathname)) {
      return undefined;
    }
    if (this.catalog && (query.get('username') !== 'u1' || query.get('password') !== 'p1')) {
      return { status: 401, contentType: 'application/json', body: '{"user_info":{"auth":0}}' };
    }
    if (url.pathname === '/get.php') {
      return this.profile === 'player-api-only'
        ? { status: 404, contentType: 'text/plain', body: 'Not found' }
        : { status: 200, contentType: 'application/x-mpegurl', body: playlist(this.origin, this.profile, query.get('output')) };
    }
    if (url.pathname === '/xmltv.php') {
      return this.options?.epg?.xmltv === false
        ? { status: 404, contentType: 'text/plain', body: 'Not found' }
        : { status: 200, contentType: 'application/xml', body: xmlGuide(!!this.catalog) };
    }
    const action = query.get('action') || 'account_info';
    const override = overrides?.get(action);
    if (override) {
      overrides?.delete(action);
      return { ...override, contentType: 'application/json' };
    }
    const result = this.apiResult(action, query);
    return result === undefined
      ? { status: 404, contentType: 'application/json', body: '{"error":"Not found"}' }
      : { status: 200, contentType: 'application/json', body: JSON.stringify(result) };
  }

  private apiResult(action: string, query: URLSearchParams): unknown {
    const panel = this.catalog;
    const category = query.get('category_id');
    const matches = (item: { category_ids: string[] }) => !category || item.category_ids.includes(category);
    switch (action) {
      case 'account_info': return accountInfo(this.origin, panel ? this.options?.account ?? {} : undefined);
      case 'get_live_categories':
        if (this.profile === 'uncategorized-hls') return undefined;
        return panel ? categories(1) : [{ category_id: '1', category_name: 'Group 1' }];
      case 'get_live_streams':
        return panel ? panel.live.filter(matches) : legacyStreams(this.origin, this.profile);
      case 'get_simple_data_table':
      case 'get_simple_date_table':
        if (this.profile === 'legacy-xc' && action === 'get_simple_data_table') return {};
        return panel ? guideListings(action, query, this.options?.epg) : legacyListings();
    }
    if (!panel) return [];
    switch (action) {
      case 'get_short_epg': return guideListings(action, query, this.options?.epg);
      case 'get_vod_categories': return categories(1);
      case 'get_series_categories': return categories(2);
      case 'get_vod_streams': return panel.movies.filter(matches);
      case 'get_series': return [panel.series].filter(matches);
      case 'get_vod_info': {
        const movie = panel.movies.find(m => String(m.stream_id) === query.get('vod_id'));
        return movie ? panel.movieInfo(movie) : undefined;
      }
      case 'get_series_info':
        return query.get('series_id') === String(panel.series.series_id) ? panel.seriesInfo : undefined;
      default: return undefined;
    }
  }
}
