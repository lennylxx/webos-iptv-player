import { catalogMetadata, mediaInfo, type CatalogOptions } from './media-info';

export const seriesOne = { series_id: 20, name: 'Series One', cover: '', category_id: '2' };
export const episodeOne = {
  id: '11', title: 'Episode 1', season: 1, episode_num: 1,
  container_extension: 'mp4', info: { duration_secs: 600, plot: 'An episode.' },
};

export function seriesCatalog(origin: string, options: CatalogOptions = {}) {
  const poster = origin + '/art/poster.svg';
  const common = catalogMetadata(origin, options);
  const series = {
    ...seriesOne, ...common, num: 1, cover: poster, category_ids: ['2', '4'],
    plot: 'A series plot.', cast: 'Cast 1', director: 'Director 1', releaseDate: '2023-01-01',
    last_modified: '1709978400', episode_run_time: '10', youtube_trailer: 'abcDEF12_-z',
    imdb_id: 'tt0000002', tmdb_id: '2',
  };
  const seasons = [1, 2].map(n => ({
    id: n, season_number: n, name: 'Season ' + n, overview: 'Season plot ' + n,
    cover: poster, cover_big: poster, air_date: '2023-0' + n + '-01', episode_count: 2,
  }));
  const episodes: Record<string, typeof episodeOne[]> = {};
  for (const { season_number, air_date } of seasons) {
    episodes[season_number] = [1, 2].map(n => ({
      ...episodeOne, id: String(season_number * 10 + n), episode_num: n, season: season_number,
      title: 'Episode ' + n, added: common.added, custom_sid: '', direct_source: '',
      stream_url: origin + '/series/u1/p1/' + (season_number * 10 + n) + '.mp4',
      info: {
        ...episodeOne.info, movie_image: poster, cover_big: poster, backdrop_path: common.backdrop_path,
        releasedate: air_date, language: 'l1', rating: '8', duration: '00:10:00',
        subtitles: [{ id: '1', name: 'Track 1', lang: 'l1', subtitle_url: origin + '/sub1.srt' }],
        ...(options.mediaInfo === false ? {} : mediaInfo(10)),
      },
    }));
  }
  return {
    series, episodes,
    seriesInfo: { info: series, episodes, ...(options.seasons === false ? {} : { seasons }) },
  };
}
