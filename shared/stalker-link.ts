/**
 * Some portals list each channel with a cmd that already is a full address
 * (`...live.php?mac=..&stream=1234&extension=ts&play_token=..`) and answer
 * create_link for it with the same address with the channel left blank
 * (`stream=`), which names no stream. Such a link is worse than the address it
 * came from.
 */

function queryOf(url: string): Record<string, string> {
  const query: Record<string, string> = {};
  const start = url.indexOf('?');
  if (start < 0) return query;
  const end = url.indexOf('#', start);
  const raw = end < 0 ? url.slice(start + 1) : url.slice(start + 1, end);
  raw.split('&').forEach((pair) => {
    if (!pair) return;
    const at = pair.indexOf('=');
    query[at < 0 ? pair : pair.slice(0, at)] = at < 0 ? '' : pair.slice(at + 1);
  });
  return query;
}

/**
 * Whether `link` carries a query parameter empty that `address` had filled in.
 * A parameter the link leaves out, or fills with another value (a fresh
 * token), is not blanked.
 */
export function linkBlanksAddress(address: string, link: string): boolean {
  const had = queryOf(address);
  const got = queryOf(link);
  return Object.keys(had).some(name =>
    had[name] !== '' && Object.prototype.hasOwnProperty.call(got, name) && got[name] === '');
}
