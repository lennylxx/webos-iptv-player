export type XtreamReferenceProfile =
  | 'player-api-only'
  | 'uncategorized-hls'
  | 'legacy-xc'
  | 'catchup-variants'
  | 'full';

export function categories(first: number) {
  return [first, first + 2].map(id => ({
    category_id: String(id), category_name: 'Group ' + id, parent_id: id === first ? 0 : first,
  }));
}

export function liveStreams(origin: string) {
  return ['Alpha', 'Bravo'].map((name, index) => ({
    name, num: index + 1, stream_id: 101 + index, stream_type: 'live',
    container_extension: 'ts', stream_url: origin + '/live/u1/p1/' + (101 + index) + '.ts',
    stream_icon: origin + '/art/poster.svg', epg_channel_id: index ? null : 'ch1',
    category_id: index ? '3' : '1', category_ids: index ? ['3'] : ['1', '3'],
    tv_archive: index ? 0 : 1, tv_archive_duration: index ? 0 : 7,
    added: '1709900000', is_adult: index ? '1' : '0', custom_sid: null, direct_source: '',
    language: 'l1', plot: 'Channel ' + (index + 1),
  }));
}

export function playlist(origin: string, profile: XtreamReferenceProfile, output: string | null) {
  if (profile === 'uncategorized-hls') return '#EXTM3U';
  if (profile === 'full') {
    const ext = output === 'm3u8' ? 'm3u8' : 'ts';
    return '#EXTM3U\n' + liveStreams(origin).map(s =>
      `#EXTINF:-1 tvg-id="${s.epg_channel_id || ''}" group-title="Group ${s.category_id}",${s.name}\n` +
      `${origin}/live/u1/p1/${s.stream_id}.${ext}`).join('\n');
  }
  const extension = profile === 'legacy-xc' ? 'm3u8' : 'ts';
  const catchup = profile === 'legacy-xc' ? ' catchup="xc" catchup-days="7"' : '';
  return `#EXTM3U
#EXTINF:-1 tvg-id="ch1" group-title="Group 1"${catchup},Alpha
${origin}/live/u1/p1/101.${extension}`;
}

export function legacyStreams(origin: string, profile: XtreamReferenceProfile) {
  const base = { name: 'Alpha', category_id: '1', direct_source: '', tv_archive: 0, tv_archive_duration: 0 };
  if (profile === 'player-api-only') {
    return [
      { ...base, stream_id: 201, stream_icon: '', epg_channel_id: 'ch1', direct_source: origin + '/direct/201.m3u8' },
      { ...base, stream_id: 202, stream_icon: '', epg_channel_id: 'ch2', name: 'Bravo', category_id: '9' },
    ];
  }
  return profile === 'uncategorized-hls'
    ? [{ ...base, stream_id: 201 }]
    : [{ ...base, stream_id: 101, tv_archive: 1, tv_archive_duration: 7 }];
}
