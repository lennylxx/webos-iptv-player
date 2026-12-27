import type { FetchSession } from './fetch-session';

// Cross-origin responses can hide Content-Range. Check what is exposed,
// but never rely on a server-supplied size to bound a read.
export async function readMediaRange(session: FetchSession, response: Response, start: number, limit: number) {
  const partial = response.status === 206;
  if (!partial && (start !== 0 || response.status !== 200)) return null;
  const length = response.headers.get('Content-Length');
  const range = response.headers.get('Content-Range');
  let expected: number | undefined;
  let total = 0;
  if (length !== null) {
    if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) return null;
    expected = Number(length);
  }
  if (range !== null) {
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(range);
    if (!partial || !match || Number(match[1]) !== start) return null;
    const end = Number(match[2]);
    if (!Number.isSafeInteger(end) || end < start || !Number.isSafeInteger(end + 1)) return null;
    if (match[3] !== '*') {
      total = Number(match[3]);
      if (!Number.isSafeInteger(total) || total <= end) return null;
    }
    const size = end - start + 1;
    if (expected !== undefined && expected !== size) return null;
    expected = size;
  }
  const bytes = await session.readPrefix(limit);
  if (!bytes.length || (expected !== undefined && bytes.length !== Math.min(limit, expected))) return null;
  return { bytes, total };
}
