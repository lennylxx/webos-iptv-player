import { playbackMemory } from '../services/playback-memory';

const TMDB_SIZE = /^(https?:\/\/image\.tmdb\.org\/t\/p\/)(?:original|w(\d+))\//;

// The 220px tiles use the next larger poster size. Leave signed URLs intact.
export function posterThumbnailUrl(url: string): string {
  const match = TMDB_SIZE.exec(url);
  if (!match || (match[2] && Number(match[2]) <= 342)) return url;
  const file = url.slice(match[0].length);
  if (!/^[\w-]+\.(?:jpg|jpeg|png|webp)$/i.test(file)) return url;
  return `${match[1]}w342/${file}`;
}

// TMDB serves every size from one path. A compact backdrop is 1280px wide:
// webOS 4 and 5 always get it, as a 4K original would cost about 33 MB of
// decoded memory; newer TVs get the original unless asked for compact.
export function backdropUrl(url: string, compact = playbackMemory.compact()): string {
  return url.replace(TMDB_SIZE, `$1${compact ? 'w1280' : 'original'}/`);
}
