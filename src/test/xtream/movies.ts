import { catalogMetadata, mediaInfo, type CatalogOptions } from './media-info';

export const movieOne = {
  stream_id: 10, name: 'Movie One', stream_icon: '', container_extension: 'mp4', category_id: '1',
};

export function movieCatalog(origin: string, options: CatalogOptions = {}) {
  const poster = origin + '/art/poster.svg';
  const common = catalogMetadata(origin, options);
  const movies = Array.from({ length: 6 }, (_, index) => {
    const id = movieOne.stream_id + index;
    const category = index < 3 ? '1' : '3';
    return {
      ...movieOne, ...common, stream_id: id, num: index + 1, stream_type: 'movie',
      name: index ? 'Movie ' + (index + 1) : movieOne.name, stream_icon: poster,
      stream_url: origin + '/movie/u1/p1/' + id + '.mp4',
      category_id: category, category_ids: index ? [category] : ['1', '3'],
      is_adult: index === 5 ? '1' : '0', custom_sid: null, direct_source: '',
      year: '2023', duration_secs: 3600, plot: 'Movie plot ' + id,
    };
  });
  return {
    movies,
    movieInfo(movie: typeof movies[number]) {
      if (options.movieDataOnly) {
        return { movie_data: { ...movie, plot: 'Alternate movie plot ' + movie.stream_id, release_date: '2023-01-01' } };
      }
      return {
        movie_data: movie,
        info: {
          ...common, movie_image: poster, cover_big: poster, plot: 'Full movie plot ' + movie.stream_id,
          cast: 'Cast 1', director: 'Director 1', releasedate: '2023-01-01',
          imdb_id: 'tt0000001', tmdb_id: '1', youtube_trailer: 'abcDEF12_-z',
          original_name: movie.name, country: 'Country 1', age: '12', mpaa_rating: '12',
          duration: '01:00:00', duration_secs: movie.duration_secs,
          subtitles: [{ subtitle_id: '1', title: 'Track 1', language: 'l1', url: origin + '/sub1.srt' }],
          ...(options.mediaInfo === false ? {} : mediaInfo(movie.stream_id)),
        },
      };
    },
  };
}
