// Genre icons for channel groups; utils/group-genre.ts detects the genre.
//
// Icons are Twemoji artwork (https://github.com/jdecked/twemoji), licensed
// under CC-BY 4.0 (https://creativecommons.org/licenses/by/4.0/); assets live
// in assets/group-icons/ and assets/icons/.

import { groupGenre } from '../utils/group-genre';
import type { Genre } from '../utils/group-genre-lexicon';
import type { SupportedLocale } from '../i18n';
import { TRIANGLE_ICON } from './icons';

const GROUP_ICON_DIR = 'assets/group-icons';

const GENRE_ICONS: Record<Genre, string> = {
  kids: 'teddy_bear',
  sports: 'soccer_ball',
  gaming: 'gaming',
  news: 'newspaper',
  music: 'musical_note',
  cooking: 'cooking',
  shopping: 'shopping',
  adult: 'no_one_under_eighteen',
  documentary: 'world_map',
  religion: 'church',
  movies: 'clapper_board',
  series: 'television',
  weather: 'sun_behind_cloud',
  business: 'chart_increasing',
  public: 'classical_building',
  classic: 'film_frames',
  outdoor: 'camping',
  auto: 'automobile',
  culture: 'amphora',
  lifestyle: 'couch_and_lamp',
  relax: 'person_in_lotus_position',
  entertainment: 'entertainment',
};

/**
 * Map a group title to an icon file name (without extension), or null
 * when nothing matches (the caller falls back to a generic glyph).
 */
const MATCH_CACHE_LIMIT = 5000;
const matchCache = new Map<string, string | null>();

export function matchGroupIcon(group: string, playlistLang?: SupportedLocale | null): string | null {
  const key = `${playlistLang ?? ''}\n${group}`;
  const cached = matchCache.get(key);
  if (cached !== undefined) return cached;
  if (matchCache.size >= MATCH_CACHE_LIMIT) matchCache.clear();
  const icon = iconFor(groupGenre(group, playlistLang));
  matchCache.set(key, icon);
  return icon;
}

function iconFor(genre: Genre | null): string | null {
  return genre ? GENRE_ICONS[genre] : null;
}

function iconImg(name: string): string {
  return `<img class="group-logo" src="${GROUP_ICON_DIR}/${name}.svg" alt="">`;
}

/**
 * Render the group-list icon as an HTML string: a matched `<img>`
 * pointing at its asset path, the dedicated All/Favorites icons, or a generic
 * play-triangle icon for unmatched groups. (Inserted via the caller's `raw()`
 * helper.)
 */
export function groupIcon(
  group: string,
  builtin?: 'all' | 'favorites' | 'recently-watched',
  playlistLang?: SupportedLocale | null,
): string {
  if (builtin === 'all') return iconImg('all');
  if (builtin === 'favorites') return iconImg('star');
  if (builtin === 'recently-watched') return iconImg('three_oclock');
  const icon = matchGroupIcon(group, playlistLang);
  return icon ? iconImg(icon) : TRIANGLE_ICON;
}
