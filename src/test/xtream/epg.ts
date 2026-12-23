export interface EpgOptions {
  plainText?: boolean;
  xmltv?: boolean;
}

const programs = [
  { title: 'Earlier Show', start: 1709978400, stop: 1709982000 },
  { title: 'Live Show', start: 1709982000, stop: 1709989200 },
  { title: 'Next Show', start: 1709989200, stop: 1709992800 },
];

function date(seconds: number): string {
  return new Date(seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

export function xmlGuide(includeNext: boolean): string {
  const stamp = (seconds: number) => date(seconds).replace(/[- :]/g, '') + ' +0000';
  const rows = programs.slice(0, includeNext ? 3 : 2).map(p =>
    `<programme channel="ch1" start="${stamp(p.start)}" stop="${stamp(p.stop)}"><title>${p.title}</title></programme>`);
  return `<?xml version="1.0" encoding="UTF-8"?><tv>
<channel id="ch1"><display-name>Alpha</display-name></channel>
${rows.join('\n')}
</tv>`;
}

export function guideListings(action: string, query: URLSearchParams, options: EpgOptions = {}) {
  const encode = (s: string) => options.plainText ? s : btoa(String.fromCharCode(...new TextEncoder().encode(s)));
  const listings = programs.map(({ title, start, stop }, index) => ({
    id: String(index + 1), stream_id: 101, channel_id: 'ch1',
    title: encode(title), description: encode('Description ' + (index + 1)),
    start_timestamp: start, stop_timestamp: stop, start: date(start), end: date(stop),
    now_playing: index === 1 ? 1 : 0, has_archive: index === 0 ? 1 : 0,
  }));
  const rows = query.get('stream_id') === '101' ? listings : [];
  const limit = Number(query.get('limit'));
  return { epg_listings: action === 'get_short_epg'
    ? rows.slice(1, Number.isInteger(limit) && limit > 0 ? limit + 1 : undefined) : rows };
}

export function legacyListings() {
  return { epg_listings: [{
    start_timestamp: programs[0].start, stop_timestamp: programs[0].stop, has_archive: 1,
  }] };
}
