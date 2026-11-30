// Uploaded playlists as the bundled service lists and serves them.

export interface UploadMeta {
  id: string;
  name: string;
  count: number;
  createdAt: number;
}

// An entry of GET /uploads: the stored metadata plus where to fetch it.
export interface UploadListItem extends UploadMeta {
  url: string;
}

export function uploadPath(id: string): string {
  return '/uploads/' + encodeURIComponent(id) + '.m3u';
}

// The upload id in a /uploads/<id>.m3u path or URL, or '' for anything else,
// a deeper path that merely ends in one included.
export function uploadIdFromUrl(url: string): string {
  const m = url.match(/^(?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?\/uploads\/([^/]+?)(?:\.m3u)?$/i);
  return m ? decodeURIComponent(m[1]) : '';
}
