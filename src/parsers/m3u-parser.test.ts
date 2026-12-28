import { describe, it, expect, vi } from 'vitest';
import {
  decodePlaylistBytes,
  detectPlaylistFormat,
  headerSuffixStart,
  M3UStreamParser,
  parseM3U,
  parseM3UBytes,
} from './m3u-parser';
import { UNCATEGORIZED_GROUP, type Channel } from '../types';
import { channelKey } from '../utils/channel';

describe('parseM3U', () => {
  it('parses a basic channel with URL', () => {
    const m3u = ['#EXTM3U', '#EXTINF:-1,Channel One', 'http://example.com/1.m3u8'].join('\n');
    const result = parseM3U(m3u);
    expect(result.channels).toHaveLength(1);
    expect(result.channels[0].name).toBe('Channel One');
    expect(result.channels[0].url).toBe('http://example.com/1.m3u8');
  });

  it('extracts tvg attributes and group-title', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="c1" tvg-name="News HD" tvg-logo="http://logo/1.png" group-title="News",News',
      'http://example.com/news.m3u8',
    ].join('\n');
    const ch = parseM3U(m3u).channels[0];
    expect(ch.id).toBe('c1');
    expect(ch.name).toBe('News HD'); // tvg-name takes precedence over the display title
    expect(ch.logo).toBe('http://logo/1.png');
    expect(ch.group).toBe('News');
    expect(ch.sourceGroups).toBeUndefined();
    expect(ch.sourceAttributes).toBeUndefined();
  });

  it('accepts single-quoted, unquoted and spaced attributes', () => {
    const m3u = [
      '#EXTM3U url-tvg = http://host/guide.xml',
      '#EXTINF:-1 tvg-id = \'ch1\' tvg-name=Alpha group-title = "Local" catchup-days = 7,Display',
      'http://host/a',
    ].join('\n');
    const result = parseM3U(m3u);
    expect(result.epgUrl).toBe('http://host/guide.xml');
    expect(result.channels[0]).toMatchObject({
      id: 'ch1',
      name: 'Alpha',
      group: 'Local',
      catchupDays: 7,
    });
  });

  it('keeps commas and equals inside quoted values and the display title', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="ch1" group-title="Alpha, Bravo" catchup-source=\'http://host/a?x=1,y=2\',Display, Name',
      'http://host/a',
    ].join('\n');
    const ch = parseM3U(m3u).channels[0];
    expect(ch.group).toBe('Alpha, Bravo');
    expect(ch.catchupSource).toBe('http://host/a?x=1,y=2');
    expect(ch.name).toBe('Display, Name');
  });

  it('infers Xtream catch-up candidates for catchup=xc', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 catchup="xc" catchup-days="3",Alpha',
      'http://host:8080/live/u1/p1/42.m3u8',
    ].join('\n');
    const channel = parseM3U(m3u).channels[0];
    expect(channel).toMatchObject({
      catchup: 'xtream',
      catchupDays: 3,
      catchupStreamId: '42',
      catchupSource: 'http://host:8080/timeshift/u1/p1/{duration}/{start}/42.m3u8',
    });
  });

  it('uses the Xtream timeshift form for catchup=xc with an explicit source', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 catchup="xc" catchup-source="http://host/archive/{utc}",Alpha',
      'http://host/live/u1/p1/42.ts',
    ].join('\n');
    const channel = parseM3U(m3u).channels[0];
    expect(channel.catchup).toBe('xtream');
    expect(channel.catchupSource).toBe('http://host/archive/{utc}');
    expect(channel.catchupStreamId).toBeUndefined();
  });

  it('applies header catch-up to every channel when none declares its own', () => {
    const m3u = [
      '#EXTM3U catchup="flussonic" catchup-days="7" catchup-correction="-2.5"',
      '#EXTINF:-1 tvg-id="ch1",Alpha',
      'http://host/ch1/index.m3u8',
      '#EXTINF:-1 tvg-id="ch2" catchup-enable="0",Bravo',
      'http://host/ch2/index.m3u8',
      'http://host/ch3/index.m3u8',
    ].join('\n');
    const [alpha, bravo, bare] = parseM3U(m3u).channels;
    expect(alpha).toMatchObject({
      catchup: 'flussonic', catchupSource: '', catchupDays: 7, catchupCorrection: -2.5,
    });
    expect(bravo).toMatchObject({ catchup: '', catchupSource: '' });
    expect(bravo.sourceAttributes).toBeUndefined();
    expect(bare).toMatchObject({ catchup: 'flussonic', catchupDays: 7 });
  });

  it('limits header catch-up to channels with their own catch-up attributes', () => {
    const m3u = [
      '#EXTM3U catchup="flussonic" catchup-days="7"',
      '#EXTINF:-1 tvg-id="ch0",Zulu',
      'http://host/ch0/index.m3u8',
      '#EXTINF:-1 tvg-id="ch1" catchup-days="3",Alpha',
      'http://host/ch1/index.m3u8',
      '#EXTINF:-1 tvg-id="ch2",Bravo',
      'http://host/ch2/index.m3u8',
      '#EXTINF:-1 tvg-id="ch3" catchup-days="0",Charlie',
      'http://host/ch3/index.m3u8',
    ].join('\n');
    const [zulu, alpha, bravo, charlie] = parseM3U(m3u).channels;
    expect(alpha).toMatchObject({ catchup: 'flussonic', catchupDays: 3 });
    expect(zulu).toMatchObject({ catchup: '', catchupSource: '', catchupDays: 0 });
    expect(bravo).toMatchObject({ catchup: '', catchupSource: '', catchupDays: 0 });
    expect(charlie).toMatchObject({ catchup: '', catchupDays: 0 });
  });

  it('takes archive length from catchup-days and catchup-time before timeshift and tvg-rec', () => {
    const days = (attrs: string) => parseM3U(`#EXTM3U\n#EXTINF:-1 ${attrs},A\nhttp://host/a`).channels[0].catchupDays;
    expect(days('catchup-time="3600" timeshift="7"')).toBe(1);
    expect(days('catchup-days="2" catchup-time="259200"')).toBe(3);
    expect(days('timeshift="4" tvg-rec="9"')).toBe(4);
    expect(days('tvg-rec="9"')).toBe(9);
    expect(parseM3U('#EXTM3U timeshift="5"\n#EXTINF:-1,A\nhttp://host/a').channels[0])
      .toMatchObject({ catchup: 'shift', catchupDays: 5 });
  });

  it('reads archive days as Xtream catch-up only on a /live/ URL, and xc on either form', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-rec="3",Alpha',
      'http://host/hls/ch1/index',
      '#EXTINF:-1 tvg-rec="3",Bravo',
      'http://host/live/u1/p1/2.ts',
      '#EXTINF:-1 catchup="xc",Charlie',
      'http://host/u1/p1/3',
      '#EXTINF:-1 catchup-days="3",Delta',
      'http://host/live/ch1/720p/index.m3u8',
    ].join('\n');
    expect(parseM3U(m3u).channels.map(c => [c.name, c.catchup, c.catchupStreamId])).toEqual([
      ['Alpha', 'shift', undefined],
      ['Bravo', 'xtream', '2'],
      ['Charlie', 'xtream', '3'],
      ['Delta', 'shift', undefined],
    ]);
  });

  it('keeps every string in place when header catch-up strings are shared', () => {
    const m3u = [
      '#EXTM3U catchup="default" catchup-source="http://host/a?u={utc}"',
      '#EXTINF:-1 tvg-id="ch0",Zulu',
      'http://host/ch0.m3u8',
      '#EXTINF:-1 tvg-id="ch1" catchup="default" catchup-source="http://host/a?u={utc}",Alpha',
      'http://host/ch1.m3u8',
      '#EXTINF:-1 tvg-id="ch2" catchup="append" catchup-source="?b={utc}",Bravo',
      'http://host/ch2.m3u8',
      '#EXTINF:-1 tvg-id="ch3" tvg-rec="2",Charlie',
      'http://host/live/u1/p1/3.ts',
      '#EXTINF:-1 tvg-id="ch4" tvg-rec="2",Delta',
      'http://host/ch4.m3u8',
    ].join('\n');
    expect(parseM3U(m3u).channels.map(c => [c.id, c.name, c.url, c.catchup, c.catchupSource])).toEqual([
      ['ch0', 'Zulu', 'http://host/ch0.m3u8', '', ''],
      ['ch1', 'Alpha', 'http://host/ch1.m3u8', 'default', 'http://host/a?u={utc}'],
      ['ch2', 'Bravo', 'http://host/ch2.m3u8', 'append', '?b={utc}'],
      // Archive days alone take the header's type and source.
      ['ch3', 'Charlie', 'http://host/live/u1/p1/3.ts', 'default', 'http://host/a?u={utc}'],
      ['ch4', 'Delta', 'http://host/ch4.m3u8', 'default', 'http://host/a?u={utc}'],
    ]);
    const derived = parseM3U(m3u.replace(/^#EXTM3U .*$/m, '#EXTM3U')).channels;
    expect(derived.slice(3).map(c => [c.id, c.name, c.url, c.catchup, c.catchupSource])).toEqual([
      ['ch3', 'Charlie', 'http://host/live/u1/p1/3.ts', 'xtream', expect.stringContaining('/timeshift/u1/p1/')],
      ['ch4', 'Delta', 'http://host/ch4.m3u8', 'shift', ''],
    ]);
  });

  it('never lets a later header take back a channel\'s own catch-up', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 catchup="default" catchup-source="http://host/a?s={utc}&e={utcend}",ch1',
      'http://host/a',
      '#EXTM3U catchup="shift" catchup-days="3"',
      '#EXTINF:-1,ch2',
      'http://host/b',
      '#EXTINF:-1 catchup-days="5",ch3',
      'http://host/c',
    ].join('\n');
    const revokes: number[] = [];
    const parser = new M3UStreamParser('', { onCatchupInheritanceRevoked: () => revokes.push(1) });
    parser.write(m3u);
    const channels = parser.finish().channels;
    expect(channels.map(c => [c.name, c.catchup, c.catchupDays])).toEqual([
      ['ch1', 'default', 0],
      // The first channel's own attribute ended the header defaults before they came.
      ['ch2', '', 0],
      ['ch3', 'shift', 5],
    ]);
    expect(revokes).toEqual([]);
  });

  it('revokes header catch-up for an own-attribute channel the filters drop', () => {
    const m3u = [
      '#EXTM3U catchup="shift" catchup-days="7"',
      '#EXTINF:-1,Alpha',
      'http://host/a.ts',
      '#EXTINF:-1 tvg-rec="2",Own',
      'http://host/own.ts',
      '#EXTINF:-1,Bravo',
      'http://host/b.ts',
    ].join('\n');
    const dropOwn = (location: string) => !location.includes('own');
    const byLocation = parseM3U(m3u, '', { streamLocationPrefilter: dropOwn }).channels;
    const byChannel = parseM3U(m3u, '', { channelPostfilter: channel => dropOwn(channel.url) }).channels;
    for (const channels of [byLocation, byChannel]) {
      expect(channels.map(c => [c.name, c.catchup, c.catchupDays])).toEqual([
        ['Alpha', '', 0],
        ['Bravo', '', 0],
      ]);
    }
    // Attribute names are case-insensitive whether or not the entry is kept.
    const upper = m3u.replace('tvg-rec="2"', 'CATCHUP-DAYS="2"');
    expect(parseM3U(upper, '', { streamLocationPrefilter: dropOwn }).channels.map(c => c.catchup))
      .toEqual(['', '']);
    expect(parseM3U(upper).channels.map(c => c.catchup)).toEqual(['', 'shift', '']);
    // A title that only mentions it is no attribute.
    const titled = m3u.replace('tvg-rec="2",Own', 'tvg-name="x",Own catchup timeshift');
    expect(parseM3U(titled, '', { streamLocationPrefilter: dropOwn }).channels.map(c => c.catchup))
      .toEqual(['shift', 'shift']);
  });

  it('flushes batches under header catch-up and reports a later revoke for the ones sent', () => {
    const batches: Channel[][] = [];
    const revokes: number[] = [];
    const parser = new M3UStreamParser('', {
      channelBatchSize: 2,
      onChannelBatch: channels => batches.push(channels.map(channel => ({ ...channel }))),
      onCatchupInheritanceRevoked: () => revokes.push(batches.flat().length),
    });
    parser.write([
      '#EXTM3U catchup="shift" catchup-days="7"',
      // Past the format-detection sample, so lines parse as they arrive.
      `#EXTPAD:${'x'.repeat(70_000)}`,
      '#EXTINF:-1,Alpha',
      'http://host/a.ts',
      '#EXTINF:-1,Bravo',
      'http://host/b.ts',
      '#EXTINF:-1,Charlie',
      'http://host/c.ts',
      '',
    ].join('\n'));
    // A full batch went out before the end, still carrying the header's catch-up.
    expect(batches.flat().map(channel => [channel.name, channel.catchup])).toEqual([
      ['Alpha', 'shift'],
      ['Bravo', 'shift'],
    ]);
    parser.write([
      '#EXTINF:-1 catchup-days="2",Delta',
      'http://host/d.ts',
      '#EXTINF:-1,Echo',
      'http://host/e.ts',
      '',
    ].join('\n'));
    const rest = parser.finish().channels;
    // Revoked once, after two channels were sent: the caller clears those.
    expect(revokes).toEqual([2]);
    expect([...batches.flat().slice(2), ...rest].map(channel => [channel.name, channel.catchup])).toEqual([
      ['Charlie', ''],
      ['Delta', 'shift'],
      ['Echo', ''],
    ]);
  });

  it('never sends a batch larger than the batch size', () => {
    const sizes: number[] = [];
    const parser = new M3UStreamParser('', {
      channelBatchSize: 3,
      onChannelBatch: channels => sizes.push(channels.length),
    });
    const lines = ['#EXTM3U'];
    for (let i = 0; i < 10; i++) lines.push(`#EXTINF:-1,C${String(i)}`, `http://host/${String(i)}.ts`);
    parser.write(lines.join('\n'));
    parser.finish();
    expect(Math.max(...sizes)).toBeLessThanOrEqual(3);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(10);
  });

  it('keeps rule-built catch-up off non-HTTP streams unless the channel names a type', () => {
    const m3u = [
      '#EXTM3U catchup="shift" catchup-days="3"',
      '#EXTINF:-1,Alpha',
      'udp://@239.0.0.1:1234',
      '#EXTINF:-1,Bravo',
      'rtsp://host/b',
    ].join('\n');
    const [alpha, bravo] = parseM3U(m3u).channels;
    expect(alpha).toMatchObject({ catchup: '', catchupDays: 0 });
    expect(bravo).toMatchObject({ catchup: '', catchupDays: 0 });

    const own = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1 tvg-rec="3",Alpha',
      'rtp://@239.0.0.1:1234',
      '#EXTINF:-1 catchup="shift",Bravo',
      'udp://@239.0.0.2:1234',
    ].join('\n')).channels;
    expect(own[0]).toMatchObject({ catchup: '', catchupDays: 0 });
    expect(own[1]).toMatchObject({ catchup: 'shift' });
  });

  it('reads legacy archive attributes as shift catch-up', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 timeshift="3",Alpha',
      'http://host/a.ts',
      '#EXTINF:-1 tvg-rec="2",Bravo',
      'http://host/b.ts',
      '#EXTINF:-1 catchup-time="7200",Charlie',
      'http://host/c.ts',
      '#EXTINF:-1 catchup-enable="1",Delta',
      'http://host/d.ts',
      '#EXTINF:-1 catchup="default" catchup-source="http://host/e/{utc}" catchup-days="0",Echo',
      'http://host/e.ts',
      '#EXTINF:-1 tvg-rec="0",Foxtrot',
      'http://host/f.ts',
    ].join('\n');
    const [alpha, bravo, charlie, delta, echo, foxtrot] = parseM3U(m3u).channels;
    expect(alpha).toMatchObject({ catchup: 'shift', catchupDays: 3, catchupDerived: true });
    expect(alpha.tvgShift).toBeUndefined();
    expect(bravo).toMatchObject({ catchup: 'shift', catchupDays: 2 });
    expect(charlie).toMatchObject({ catchup: 'shift', catchupDays: 1 });
    expect(delta).toMatchObject({ catchup: 'shift', catchupDays: 0 });
    expect(echo).toMatchObject({ catchup: '', catchupSource: '' });
    expect(foxtrot).toMatchObject({ catchup: '', catchupDays: 0 });
  });

  it('lets explicit catch-up attributes win over legacy timeshift and tvg-rec', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 catchup="append" catchup-source="?a={utc}" catchup-days="2" timeshift="7",A',
      'http://host/a.ts',
      '#EXTINF:-1 catchup-days="2" tvg-rec="9" timeshift="7",B',
      'http://host/b.ts',
      '#EXTINF:-1 tvg-rec="9" timeshift="7",C',
      'http://host/c.ts',
      '#EXTINF:-1 catchup="default" catchup-source="http://host/d/{utc}" tvg-rec="4",D',
      'http://host/d.ts',
    ].join('\n');
    const [a, b, c, d] = parseM3U(m3u).channels;
    expect(a).toMatchObject({ catchup: 'append', catchupDays: 2 });
    expect(b).toMatchObject({ catchup: 'shift', catchupDays: 2 });
    expect(c).toMatchObject({ catchup: 'shift', catchupDays: 7 });
    expect(d).toMatchObject({ catchup: 'default', catchupDays: 4 });
  });

  it('prefers Xtream catch-up over shift implied by archive days on an Xtream URL', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-rec="3",Alpha',
      'http://host:8080/live/u1/p1/42.ts',
      '#EXTINF:-1 catchup="shift" catchup-days="3",Bravo',
      'http://host:8080/live/u1/p1/43.ts',
    ].join('\n');
    const [alpha, bravo] = parseM3U(m3u).channels;
    expect(alpha).toMatchObject({
      catchup: 'xtream',
      catchupDays: 3,
      catchupStreamId: '42',
      catchupSource: 'http://host:8080/timeshift/u1/p1/{duration}/{start}/42.ts',
      catchupDerived: true,
    });
    expect(bravo).toMatchObject({ catchup: 'shift', catchupSource: '' });
  });

  it('reads catchup-time and catchup-correction on a channel', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 catchup="shift" catchup-days="1" catchup-time="172800" catchup-correction="3",Alpha',
      'http://host/a.ts',
      '#EXTINF:-1 catchup="shift",Bravo',
      'http://host/b.ts',
    ].join('\n');
    const [alpha, bravo] = parseM3U(m3u).channels;
    expect(alpha).toMatchObject({ catchup: 'shift', catchupDays: 2, catchupCorrection: 3 });
    expect(alpha.sourceAttributes).toBeUndefined();
    expect(bravo.catchupCorrection).toBeUndefined();
  });

  it('infers Xtream catch-up from a header catchup=xc', () => {
    const m3u = [
      '#EXTM3U catchup="xc"',
      '#EXTINF:-1,Alpha',
      'http://host:8080/live/u1/p1/42.ts',
    ].join('\n');
    expect(parseM3U(m3u).channels[0]).toMatchObject({
      catchup: 'xtream',
      catchupStreamId: '42',
    });
  });

  it('matches attribute names without regard to case', () => {
    const m3u = [
      '#EXTM3U X-TVG-URL="http://host/guide.xml"',
      '#EXTINF:-1 TVG-ID="ch1" TVG-NAME="Alpha" GROUP-TITLE="Bravo",Display',
      'http://host/a',
    ].join('\n');
    const result = parseM3U(m3u);
    expect(result.epgUrl).toBe('http://host/guide.xml');
    expect(result.channels[0]).toMatchObject({
      id: 'ch1',
      name: 'Alpha',
      group: 'Bravo',
    });
  });

  it('falls back to the display title and the ungrouped bucket', () => {
    const m3u = ['#EXTM3U', '#EXTINF:-1,Bare Channel', 'http://example.com/bare.m3u8'].join('\n');
    const ch = parseM3U(m3u).channels[0];
    expect(ch.name).toBe('Bare Channel');
    expect(ch.group).toBe(UNCATEGORIZED_GROUP);
  });

  it('keeps a provider group named "Uncategorized" separate from the ungrouped bucket', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 group-title="Uncategorized",One',
      'http://host/1',
      '#EXTINF:-1,Two',
      'http://host/2',
    ].join('\n');
    const parsed = parseM3U(m3u);
    expect(parsed.channels[0].group).toBe('Uncategorized');
    expect(parsed.channels[1].group).toBe(UNCATEGORIZED_GROUP);
    expect(parsed.groups).toEqual(['Uncategorized', UNCATEGORIZED_GROUP]);
  });

  it('collects the distinct set of groups', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 group-title="A",One',
      'http://e/1',
      '#EXTINF:-1 group-title="B",Two',
      'http://e/2',
      '#EXTINF:-1 group-title="A",Three',
      'http://e/3',
    ].join('\n');
    expect(parseM3U(m3u).groups).toEqual(['A', 'B']);
  });

  it('reads the embedded EPG url from #EXTM3U (url-tvg / x-tvg-url)', () => {
    expect(parseM3U('#EXTM3U url-tvg="http://epg/guide.xml"').epgUrl).toBe('http://epg/guide.xml');
    expect(parseM3U('#EXTM3U x-tvg-url="http://epg/alt.xml"').epgUrl).toBe('http://epg/alt.xml');
  });

  it('collects multiple EPG URLs and preserves all header attributes', () => {
    const result = parseM3U(
      '#EXTM3U url-tvg="http://host/a.xml,http://host/b.xml" '
      + 'tvg-url="http://host/c.xml" max-conn="2" custom-header="v"',
    );
    expect(result.epgUrls).toEqual([
      'http://host/a.xml',
      'http://host/b.xml',
      'http://host/c.xml',
    ]);
    expect(result.epgUrl).toBe('http://host/a.xml');
    expect(result.maxConnections).toBe(2);
    expect(result.headerAttributes['custom-header']).toBe('v');
  });

  it('lets #EXTGRP override the group-title', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 group-title="Old",Ch',
      '#EXTGRP:Movies',
      'http://e/1',
    ].join('\n');
    expect(parseM3U(m3u).channels[0].group).toBe('Movies');
  });

  it('captures #EXTVLCOPT and #KODIPROP as extras', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1,Ch',
      '#EXTVLCOPT:http-user-agent=Mozilla',
      '#KODIPROP:inputstream.adaptive.license_type=clearkey',
      'http://e/1',
    ].join('\n');
    const ch = parseM3U(m3u).channels[0];
    expect(ch.extras).toMatchObject({
      'http-user-agent': 'Mozilla',
      'inputstream.adaptive.license_type': 'clearkey',
    });
  });

  it('reads the seek_preview template as a channel field', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="ch1" seek_preview="http://host/p/{utc}.jpg",Channel',
      'http://host/a',
    ].join('\n');
    const ch = parseM3U(m3u).channels[0];
    expect(ch.seekPreview).toBe('http://host/p/{utc}.jpg');
    expect(ch.sourceAttributes).toBeUndefined();
  });

  it('preserves unknown attributes and extended channel metadata', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1 tvg-id="ch1" group-title="Alpha;Bravo" custom-field="v" '
        + 'tvg-chno="12" tvg-shift="-1.5" radio="true",Channel',
      'http://host/a',
    ].join('\n');
    const ch = parseM3U(m3u).channels[0];
    expect(ch.sourceAttributes).toEqual({ 'custom-field': 'v' });
    expect(ch.sourceGroups).toEqual(['Alpha', 'Bravo']);
    expect(ch.group).toBe('Alpha');
    expect(ch.channelNumber).toBe(12);
    expect(ch.tvgShift).toBe(-1.5);
    expect(ch.radio).toBe(true);
  });

  it('parses EXTHTTP headers and maps common playback headers', () => {
    const m3u = [
      '#EXTM3U',
      '#EXTINF:-1,Channel',
      '#EXTHTTP:{"User-Agent":"Agent","Referer":"http://host/a","X-Test":"v"}',
      'http://host/a',
    ].join('\n');
    const ch = parseM3U(m3u).channels[0];
    expect(ch.httpHeaders).toEqual({
      'User-Agent': 'Agent',
      Referer: 'http://host/a',
      'X-Test': 'v',
    });
    expect(ch.extras).toMatchObject({
      'http-user-agent': 'Agent',
      'http-referrer': 'http://host/a',
    });
  });

  it('splits a pipe header suffix off the stream URL', () => {
    const ch = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1,Channel',
      'http://host/a.m3u8?x=1|Referer=http%3A%2F%2Fhost%2F&User-Agent=Agent+1.0'
        + '&!X-Test=v%26w&Cookie=a=b',
    ].join('\n')).channels[0];
    expect(ch.url).toBe('http://host/a.m3u8?x=1');
    expect(ch.httpHeaders).toEqual({
      Referer: 'http://host/',
      'User-Agent': 'Agent 1.0',
      'X-Test': 'v&w',
      Cookie: 'a=b',
    });
    expect(ch.extras).toEqual({
      'http-referrer': 'http://host/',
      'http-user-agent': 'Agent 1.0',
    });
  });

  it('hands the location prefilter the URL without its header suffix', () => {
    const seen: string[] = [];
    const parser = new M3UStreamParser('', {
      streamLocationPrefilter: location => {
        seen.push(location);
        return true;
      },
    });
    parser.write('#EXTM3U\n#EXTINF:-1,A\nhttp://host/a.m3u8|Referer=http://host/\n');
    const channels = parser.finish().channels;
    expect(seen).toEqual(['http://host/a.m3u8']);
    expect(channels[0].httpHeaders).toEqual({ Referer: 'http://host/' });
  });

  it('keeps a pipe that is not a header suffix in the URL', () => {
    const urls = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1,A',
      'http://host/a|b',
      '#EXTINF:-1,B',
      'http://host/b?q=x|y',
    ].join('\n')).channels.map(channel => channel.url);
    expect(urls).toEqual(['http://host/a|b', 'http://host/b?q=x|y']);
  });

  it('needs a known header name before a pipe counts as a header suffix', () => {
    const channels = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1,A',
      'http://host/a.m3u8?a=1|b=2',
      '#EXTINF:-1,B',
      'http://host/a|b/c.m3u8|Referer=http://host/',
      '#EXTINF:-1,C',
      'http://host/c.m3u8|User-Agent=Agent|1',
    ].join('\n')).channels;
    expect(channels.map(channel => channel.url)).toEqual([
      'http://host/a.m3u8?a=1|b=2',
      'http://host/a|b/c.m3u8',
      'http://host/c.m3u8',
    ]);
    expect(channels[0].httpHeaders).toBeUndefined();
    expect(channels[1].httpHeaders).toEqual({ Referer: 'http://host/' });
    expect(channels[2].httpHeaders).toEqual({ 'User-Agent': 'Agent|1' });
  });

  describe('a pipe suffix with custom headers', () => {
    const parse = (...lines: string[]) => parseM3U(['#EXTM3U', '#EXTINF:-1,A', ...lines].join('\n')).channels[0];

    it('keeps a URL without a suffix as it is', () => {
      const ch = parse('http://host/a.mpd');
      expect(ch.url).toBe('http://host/a.mpd');
      expect(ch.httpHeaders).toBeUndefined();
      expect(ch.urlSuffix).toBeUndefined();
    });

    it('splits off one custom header and keeps the channel identity', () => {
      const line = 'http://host/a.mpd|X-Some-Token=abc123';
      const ch = parse(line);
      expect(ch.url).toBe('http://host/a.mpd');
      expect(ch.httpHeaders).toEqual({ 'X-Some-Token': 'abc123' });
      expect(channelKey(ch)).toBe(channelKey({ url: line } as Channel));
    });

    it('splits off several headers, custom and known', () => {
      const ch = parse('http://host/a.mpd?x=1|X-Some-Token=abc123&X-Other-Id=v2&User-Agent=Agent%201');
      expect(ch.url).toBe('http://host/a.mpd?x=1');
      expect(ch.httpHeaders).toEqual({ 'X-Some-Token': 'abc123', 'X-Other-Id': 'v2', 'User-Agent': 'Agent 1' });
    });

    it('URL-decodes the values', () => {
      const ch = parse('http://host/a.mpd|X-Some-Token=a%20b%26c%3Dd+e&X-Other-Id=v%7C2');
      expect(ch.url).toBe('http://host/a.mpd');
      expect(ch.httpHeaders).toEqual({ 'X-Some-Token': 'a b&c=d e', 'X-Other-Id': 'v|2' });
    });

    it('splits a suffix whose pipe the playlist encoded as %7C', () => {
      for (const line of ['http://host/a.mpd%7CX-Some-Token=abc123', 'http://host/a.mpd%7cX-Some-Token=abc123']) {
        const ch = parse(line);
        expect(ch.url).toBe('http://host/a.mpd');
        expect(ch.httpHeaders).toEqual({ 'X-Some-Token': 'abc123' });
        expect(channelKey(ch)).toBe(channelKey({ url: line } as Channel));
      }
    });

    it('keeps an encoded pipe that starts no header suffix in the URL', () => {
      expect(parse('http://host/a.mpd?ids=1%7C2').url).toBe('http://host/a.mpd?ids=1%7C2');
      expect(parse('http://host/a.mpd?a=1%7Cb=2').url).toBe('http://host/a.mpd?a=1%7Cb=2');
    });

    it('keeps a query pipe before a plain name in the URL', () => {
      for (const url of ['http://host/a.mpd?a=1|b=2&c=3', 'http://host/a.mpd?a=1|b=2&c-d=3']) {
        const ch = parse(url);
        expect(ch.url).toBe(url);
        expect(ch.httpHeaders).toBeUndefined();
      }
    });

    it('merges a custom suffix with EXTVLCOPT and KODIPROP headers, the suffix winning', () => {
      const ch = parse(
        '#EXTVLCOPT:http-user-agent=Agent 1',
        '#EXTVLCOPT:http-referrer=http://host/',
        '#KODIPROP:inputstream.adaptive.stream_headers=X-Some-Token=old&X-Other-Id=v2',
        '#KODIPROP:inputstream.adaptive.manifest_headers=Authorization=Bearer%20t1',
        'http://host/a.mpd|X-Some-Token=abc123',
      );
      expect(ch.url).toBe('http://host/a.mpd');
      expect(ch.httpHeaders).toEqual({
        'User-Agent': 'Agent 1',
        Referer: 'http://host/',
        'X-Some-Token': 'abc123',
        'X-Other-Id': 'v2',
        Authorization: 'Bearer t1',
      });
    });
  });

  it('finds the outermost pipe whose pairs are all Name=value and one names a known header', () => {
    expect(headerSuffixStart('http://host/a|x=1&!Referer=r')).toBe(13);
    expect(headerSuffixStart('http://host/a|Cookie=c|x=1&b c=2')).toBe(-1);
    expect(headerSuffixStart('http://host/a|Cookie=c&x=1|y=2')).toBe(13);
    expect(headerSuffixStart('http://host/a|origin=o|x=1')).toBe(13);
    expect(headerSuffixStart('http://host/a|x=1|!=2')).toBe(-1);
    expect(headerSuffixStart('|Referer=r')).toBe(-1);
    expect(headerSuffixStart('http://host/a|X-Some-Token=t')).toBe(13);
    expect(headerSuffixStart('http://host/a|X-Some-Token=t&x=1')).toBe(13);
    expect(headerSuffixStart('http://host/a|X-Some-Token=t|x=1')).toBe(13);
    expect(headerSuffixStart('http://host/a?a=1|b=2')).toBe(-1);
    expect(headerSuffixStart('http://host/a|-x=1')).toBe(-1);
    // Only a known name vouches for a plain one before it.
    expect(headerSuffixStart('http://host/a?ch=1|mode=x&client-id=c')).toBe(-1);
    expect(headerSuffixStart('http://host/a|x=1&Referer=r')).toBe(13);
  });

  it('finds a header suffix among many pipes in linear time', () => {
    const line = 'http://host/a' + '|x='.repeat(80000);
    const started = Date.now();
    expect(headerSuffixStart(line)).toBe(-1);
    expect(headerSuffixStart(line + '&Referer=r')).toBe(line.lastIndexOf('|'));
    const pairs = 'http://host/a?' + 'x=1&'.repeat(100000) + 'x=1';
    expect(headerSuffixStart(pairs)).toBe(-1);
    expect(headerSuffixStart('|' + pairs)).toBe(-1);
    expect(headerSuffixStart('http://host/a|' + 'x=1&'.repeat(100000) + 'Referer=r')).toBe(13);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('keeps an unencoded query inside a pipe Referer intact', () => {
    const ch = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1,A',
      'http://host/a.m3u8|Referer=http://host/?p=1&q=2&User-Agent=Agent',
    ].join('\n')).channels[0];
    expect(ch.httpHeaders).toEqual({ Referer: 'http://host/?p=1&q=2', 'User-Agent': 'Agent' });
  });

  it('drops header values that break lines and names that are unsafe', () => {
    const ch = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1,A',
      '#EXTHTTP:{"Host":"h","Content-Length":"1","Bad Name":"v","X-Ok":"v",'
        + '"X-Line":"a\\r\\nX-Evil: 1"}',
      'http://host/a.m3u8|Referer=http://host/%0D%0AX-Evil:1&Cookie=c%00d&Origin=http://host',
    ].join('\n')).channels[0];
    expect(ch.httpHeaders).toEqual({ 'X-Ok': 'v', Origin: 'http://host' });
    expect(ch.extras?.['http-referrer']).toBeUndefined();
  });

  it('keeps the channel identity of a line with a header suffix', () => {
    const line = 'http://host/a.m3u8?x=1|Referer=http%3A%2F%2Fhost%2F';
    const ch = parseM3U(['#EXTM3U', '#EXTINF:-1,A', line].join('\n')).channels[0];
    expect(ch.url).toBe('http://host/a.m3u8?x=1');
    const before = { url: line } as Channel;
    expect(channelKey(ch)).toBe(channelKey(before));
  });

  it('parses KODIPROP inputstream.adaptive header properties', () => {
    const ch = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1,Channel',
      '#KODIPROP:inputstream.adaptive.manifest_headers=Authorization=Bearer%20t1',
      '#KODIPROP:inputstream.adaptive.stream_headers=referrer=http%3A%2F%2Fhost%2F',
      'http://host/a.m3u8',
    ].join('\n')).channels[0];
    expect(ch.httpHeaders).toEqual({
      Authorization: 'Bearer t1',
      Referer: 'http://host/',
    });
    expect(ch.extras?.['http-referrer']).toBe('http://host/');
  });

  it('merges header sources by precedence regardless of tag order', () => {
    const ch = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1 user-agent="Agent 0" referrer="http://host/0" http-referrer="http://host/0",Ch',
      '#EXTHTTP:{"referer":"http://host/2","Cookie":"c=2"}',
      '#EXTVLCOPT:http-referrer=http://host/1',
      '#EXTVLCOPT:http-cookie=c=1',
      '#EXTVLCOPT:http-origin=http://host',
      '#KODIPROP:inputstream.adaptive.stream_headers=user-agent=Agent%201',
      'http://host/a.m3u8|Cookie=c%3D3',
    ].join('\n')).channels[0];
    expect(ch.httpHeaders).toEqual({
      Referer: 'http://host/2',
      'user-agent': 'Agent 1',
      Origin: 'http://host',
      Cookie: 'c=3',
    });
    expect(ch.extras).toMatchObject({
      'http-referrer': 'http://host/2',
      'http-user-agent': 'Agent 1',
    });
  });

  it('reports malformed EXTHTTP without dropping the channel', () => {
    const result = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1,Channel',
      '#EXTHTTP:{bad',
      'http://host/a',
    ].join('\n'));
    expect(result.channels).toHaveLength(1);
    expect(result.issues).toContainEqual(expect.objectContaining({
      code: 'bad-exthttp',
      line: 3,
    }));
  });

  it('ignores blank lines and CRLF line endings', () => {
    const m3u = '#EXTM3U\r\n\r\n#EXTINF:-1,Ch\r\nhttp://e/1\r\n';
    expect(parseM3U(m3u).channels).toHaveLength(1);
  });

  it('preserves parser semantics across arbitrary chunk boundaries', () => {
    const m3u = [
      '#EXTM3U url-tvg="http://host/guide.xml"',
      '#EXTINF:-1 tvg-id="ch1" group-title="Alpha;Bravo" custom="v",Channel',
      '#EXTVLCOPT:http-user-agent=Agent',
      '#KODIPROP:inputstream.adaptive.license_type=clearkey',
      '#EXTHTTP:{"Referer":"http://host/a"}',
      'http://host/live/u1/p1/42.ts',
    ].join('\r\n');
    const parser = new M3UStreamParser();
    for (let index = 0; index < m3u.length; index++) {
      parser.write(m3u.slice(index, index + 1));
    }

    expect(parser.finish()).toEqual(parseM3U(m3u));
  });

  it('splits mixed line endings the same way for any chunk size', () => {
    const m3u = '#EXTM3U\n#EXTINF:-1,A\r\nhttp://host/a\r#EXTINF:-1,B\r\r\n'
      + 'http://host/b\n\n#EXTINF:-1,C\rhttp://host/c\r\n#EXTINF:-1,D\r\n'
      + '#EXTINF:-1,E\r\nhttp://host/e';
    const expected = parseM3U(m3u);
    expect(expected.channels.map(channel => channel.url))
      .toEqual(['http://host/a', 'http://host/b', 'http://host/c', 'http://host/e']);
    // The orphan's line number shows every CRLF counted as one line end.
    expect(expected.issues).toContainEqual(
      expect.objectContaining({ code: 'orphan-extinf', line: 10 }),
    );
    for (const size of [2, 3, 5, 8, m3u.length]) {
      const parser = new M3UStreamParser();
      for (let index = 0; index < m3u.length; index += size) {
        parser.write(m3u.slice(index, index + size));
      }
      expect(parser.finish()).toEqual(expected);
    }
  });

  it('reads a long line that arrives in many chunks in linear time', () => {
    const parser = new M3UStreamParser();
    const chunk = 'x'.repeat(4096);
    const started = Date.now();
    for (let index = 0; index < 2048; index++) parser.write(chunk);
    parser.write('\n#EXTINF:-1,Alpha\r');
    parser.write('\nhttp://host/a');
    expect(parser.finish().channels.map(channel => channel.url)).toEqual(['http://host/a']);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('is done as soon as the input proves to be another document', () => {
    for (const [text, format] of [
      ['{"a":1}', 'json'], ['<html></html>', 'html'], ['<tv></tv>', 'xmltv'], ['<MPD></MPD>', 'dash'],
    ]) {
      const parser = new M3UStreamParser('http://host/a');
      parser.write(text);
      expect(parser.done).toBe(false);
      parser.write(' '.repeat(64 * 1024));
      expect(parser.done).toBe(true);
      expect(parser.finish()).toEqual(parseM3U(text, 'http://host/a'));
      expect(parseM3U(text).format).toBe(format);
    }
    const playlist = new M3UStreamParser();
    playlist.write('#EXTM3U\n' + '#EXTINF:-1,Alpha\nhttp://host/a\n'.repeat(3000));
    expect(playlist.done).toBe(false);
  });

  it('filters a completed entry before retaining its groups', () => {
    const parser = new M3UStreamParser('', {
      channelPostfilter: channel => channel.url.endsWith('/keep'),
    });
    parser.write([
      '#EXTM3U',
      '#EXTINF:-1 group-title="Dropped",Drop',
      'http://host/drop',
      '#EXTINF:-1 group-title="Kept",Keep',
      'http://host/keep',
    ].join('\n'));

    const result = parser.finish();
    expect(result.channels.map(channel => channel.name)).toEqual(['Keep']);
    expect(result.groups).toEqual(['Kept']);
  });

  it('can reject a location before materializing channel metadata', () => {
    const channelPostfilter = vi.fn(() => true);
    const parser = new M3UStreamParser('', {
      streamLocationPrefilter: location => !location.includes('/movie/'),
      channelPostfilter,
    });
    parser.write([
      '#EXTM3U',
      '#EXTINF:-1 group-title="Dropped" custom-field="value",Movie',
      '#EXTHTTP:{bad',
      'http://host/movie/u1/p1/201.mp4',
      '#EXTINF:-1 group-title="Live",Alpha',
      '#EXTHTTP:{"User-Agent":"Agent"}',
      'http://host/live/u1/p1/101.ts',
    ].join('\n'));

    const result = parser.finish();

    expect(channelPostfilter).toHaveBeenCalledTimes(1);
    expect(result.channels).toEqual([
      expect.objectContaining({
        name: 'Alpha',
        group: 'Live',
        extras: { 'http-user-agent': 'Agent' },
      }),
    ]);
    expect(result.groups).toEqual(['Live']);
    expect(result.issues).not.toContainEqual(
      expect.objectContaining({ code: 'bad-exthttp' }),
    );
  });

  it('keeps ordinary M3U parsing unchanged without a location hook', () => {
    const result = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1 group-title="Movies" custom-field="value",Movie',
      '#EXTHTTP:{bad',
      'http://host/movie/u1/p1/201.mp4',
    ].join('\n'));

    expect(result.channels).toEqual([
      expect.objectContaining({
        name: 'Movie',
        group: 'Movies',
        sourceAttributes: { 'custom-field': 'value' },
      }),
    ]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({ code: 'bad-exthttp' }),
    );
  });

  it('accepts lone CR line endings', () => {
    const m3u = '#EXTM3U\r#EXTINF:-1,Ch\rhttp://host/a\r';
    expect(parseM3U(m3u).channels).toHaveLength(1);
  });

  it('returns an empty result for input with no entries', () => {
    const result = parseM3U('#EXTM3U');
    expect(result.channels).toEqual([]);
    expect(result.groups).toEqual([]);
  });

  it('accepts a bare URL playlist and reports the missing header', () => {
    const result = parseM3U('http://host/alpha.ts\nhttp://host/bravo.ts');
    expect(result.format).toBe('simple-m3u');
    expect(result.channels.map(channel => channel.name)).toEqual(['alpha', 'bravo']);
    expect(result.issues).toContainEqual(expect.objectContaining({
      code: 'missing-extm3u',
    }));
  });

  it('does not turn arbitrary text into a channel', () => {
    const result = parseM3U('Access denied');
    expect(result.channels).toEqual([]);
    expect(result.issues).toContainEqual(expect.objectContaining({
      code: 'unrecognized-line',
      line: 1,
    }));
  });

  it('bounds channels and retained issues', () => {
    const result = parseM3U([
      '#EXTM3U',
      '#EXTINF:-1,Missing',
      '#EXTINF:-1,Alpha',
      'http://host/a',
      '#EXTINF:-1,Bravo',
      'http://host/b',
    ].join('\n'), '', { maxChannels: 1, maxIssues: 2 });
    expect(result.channels).toHaveLength(1);
    expect(result.issues).toHaveLength(2);
    expect(result.issues.map(issue => issue.code)).toEqual([
      'orphan-extinf',
      'channel-limit',
    ]);
  });

  it('wraps a bare HLS stream (HLS tags, no #EXTINF) as a single channel from the source URL', () => {
    const hls = [
      '#EXTM3U url-tvg="http://host/guide.xml" custom="v"',
      '#PLAYLIST:Alpha',
      '#EXT-X-VERSION:3',
      '#EXT-X-STREAM-INF:BANDWIDTH=1000000',
      'https://cdn/inner.m3u8',
    ].join('\n');
    const result = parseM3U(hls, 'https://example.com/hls/news.m3u8');
    expect(result.channels).toHaveLength(1);
    expect(result.channels[0].url).toBe('https://example.com/hls/news.m3u8'); // the stream URL itself, not the inner variant
    expect(result.channels[0].name).toBe('news');
    expect(result.groups).toEqual([UNCATEGORIZED_GROUP]);
    expect(result.epgUrls).toEqual(['http://host/guide.xml']);
    expect(result.headerAttributes.custom).toBe('v');
    expect(result.name).toBe('Alpha');
  });

  it('wraps a bare HLS *media* playlist (segments, not channels) as one channel — no "no desc" rows', () => {
    const media = [
      '#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:100', '#EXT-X-TARGETDURATION:10',
      '#EXTINF:10.000, no desc', 'seg-100.ts',
      '#EXTINF:10.000, no desc', 'seg-101.ts',
      '#EXTINF:10.000, no desc', 'seg-102.ts',
    ].join('\n');
    const result = parseM3U(media, 'https://example.com/live/stream_hd.m3u8');
    expect(result.channels).toHaveLength(1); // the whole stream, not one channel per segment
    expect(result.channels[0].name).toBe('stream_hd');
    expect(result.channels[0].url).toBe('https://example.com/live/stream_hd.m3u8');
  });

  it('does not wrap an HLS stream when no source URL is supplied', () => {
    const hls = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=1', 'https://cdn/inner.m3u8'].join('\n');
    expect(parseM3U(hls).channels).toEqual([]);
  });

  it('wraps a bare DASH MPD as a single channel from the source URL', () => {
    const mpd = [
      '<?xml version="1.0"?>',
      '<!-- manifest -->',
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic"></MPD>',
    ].join('\n');
    const result = parseM3U(mpd, 'http://host/live.mpd?token=1');
    expect(result.channels).toHaveLength(1);
    expect(result.channels[0].name).toBe('live');
    expect(result.channels[0].url).toBe('http://host/live.mpd?token=1');
    expect(result.groups).toEqual([UNCATEGORIZED_GROUP]);
    expect(result.format).toBe('dash');
    expect(result.issues).toEqual([]);
  });

  it('does not wrap a DASH MPD when no source URL is supplied', () => {
    const result = parseM3U('<MPD type="static"></MPD>');
    expect(result.channels).toEqual([]);
    expect(result.issues).toEqual([expect.objectContaining({
      level: 'error',
      code: 'dash-without-source',
      line: 1,
    })]);
  });

  it('does not wrap a normal channel list (no HLS tags) even with a source URL', () => {
    const m3u = ['#EXTM3U', '#EXTINF:-1,Ch', 'http://e/1'].join('\n');
    const result = parseM3U(m3u, 'http://host/list.m3u');
    expect(result.channels).toHaveLength(1);
    expect(result.channels[0].name).toBe('Ch');
  });

  it('detects playlist, HLS and common wrong-document formats', () => {
    expect(detectPlaylistFormat('#EXTM3U\n#EXTINF:-1,Ch\nhttp://host/a').format)
      .toBe('extended-m3u');
    expect(detectPlaylistFormat('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1').format)
      .toBe('hls-master');
    expect(detectPlaylistFormat('#EXTM3U\n#EXT-X-TARGETDURATION:5').format)
      .toBe('hls-media');
    expect(detectPlaylistFormat('#extm3u\n#ext-x-endlist').format)
      .toBe('hls-media');
    expect(detectPlaylistFormat('<?xml version="1.0"?><MPD/>').format)
      .toBe('dash');
    expect(detectPlaylistFormat('<tv></tv>').format).toBe('xmltv');
    expect(detectPlaylistFormat('<html></html>').format).toBe('html');
    expect(detectPlaylistFormat('{"error":true}').format).toBe('json');
  });

  it('rejects a recognized non-playlist document with a structured issue', () => {
    const result = parseM3U('<html><body>Denied</body></html>');
    expect(result.channels).toEqual([]);
    expect(result.issues).toEqual([expect.objectContaining({
      level: 'error',
      code: 'wrong-format',
      line: 1,
    })]);
  });

  it('decodes UTF-8 BOM and UTF-16 byte playlists', () => {
    const source = '#EXTM3U\n#EXTINF:-1,Alpha\nhttp://host/a';
    const utf8 = new TextEncoder().encode(source);
    const utf8Bom = new Uint8Array(utf8.length + 3);
    utf8Bom.set([0xef, 0xbb, 0xbf]);
    utf8Bom.set(utf8, 3);
    expect(decodePlaylistBytes(utf8Bom)).toBe(source);

    const utf16Le = encodeUtf16(source, true);
    const utf16Be = encodeUtf16(source, false);
    expect(parseM3UBytes(utf16Le).channels[0].name).toBe('Alpha');
    expect(parseM3UBytes(utf16Be).channels[0].name).toBe('Alpha');
  });
});

function encodeUtf16(value: string, littleEndian: boolean): Uint8Array {
  const bytes = new Uint8Array(value.length * 2 + 2);
  bytes.set(littleEndian ? [0xff, 0xfe] : [0xfe, 0xff]);
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    const offset = index * 2 + 2;
    bytes[offset] = littleEndian ? code & 0xff : code >> 8;
    bytes[offset + 1] = littleEndian ? code >> 8 : code & 0xff;
  }
  return bytes;
}
