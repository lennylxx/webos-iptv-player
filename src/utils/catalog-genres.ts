// Provider genre fields list several genres in one string.
export function splitGenres(value: string | undefined): string[] {
  if (!value) return [];
  const genres: string[] = [];
  for (const part of value.split(/\s*[,/|;]\s*/)) {
    const genre = part.trim();
    if (genre && genres.indexOf(genre) < 0) genres.push(genre);
  }
  return genres;
}

export function catalogGenres(rows: unknown[]): string[] {
  const genres = new Set<string>();
  for (const row of rows) {
    if (row && typeof row === 'object' && 'genre' in row && typeof row.genre === 'string') {
      for (const genre of splitGenres(row.genre)) genres.add(genre);
    }
  }
  return Array.from(genres);
}
