// @vitest-environment jsdom
import { describe, it, expect, vi, onTestFinished } from 'vitest';
import { parseMpd, parseMpdImageTrack } from './mpd-manifest';

const ROLE = 'urn:mpeg:dash:role:2011';
const CICP = 'urn:mpeg:mpegB:cicp:TransferCharacteristics';
const CEA608 = 'urn:scte:dash:cc:cea-608:2015';
const CEA708 = 'urn:scte:dash:cc:cea-708:2015';
const DOLBY_JOC = 'tag:dolby.com,2018:dash:EC3_ExtensionType:2018';

function mpd(body: string, attrs = 'type="static"'): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" ${attrs}>${body}</MPD>`;
}

const LIVE = 'type="dynamic" availabilityStartTime="2020-01-01T00:00:00Z"';

const VIDEO_SET = `
  <AdaptationSet contentType="video" mimeType="video/mp4">
    <Representation id="v1" width="1920" height="1080" codecs="avc1.640028" frameRate="30000/1001"/>
    <Representation id="v2" width="1280" height="720" codecs="avc1.4d401f" frameRate="25"/>
  </AdaptationSet>`;

describe('parseMpd', () => {
  it('reads presentation type and content protection from a static manifest', () => {
    const r = parseMpd(mpd(`<Period>${VIDEO_SET}</Period>`));
    expect(r.isLive).toBe(false);
    expect(r.hasContentProtection).toBe(false);
    expect(r.drm).toBeNull();
  });

  it('flags a dynamic manifest as live', () => {
    const r = parseMpd(mpd(`<Period>${VIDEO_SET}</Period>`, 'type="dynamic"'));
    expect(r.isLive).toBe(true);
  });

  it('flags a DRM ContentProtection scheme', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:uuid:00000000-0000-0000-0000-000000000000"/>
        <Representation id="v1" width="1920" height="1080" codecs="avc1.640028"/>
      </AdaptationSet></Period>`));
    expect(r.hasContentProtection).toBe(true);
    expect(r.drm).toEqual({
      type: 'unsupported',
      scheme: 'urn:uuid:00000000-0000-0000-0000-000000000000',
    });
  });

  it('identifies PlayReady ContentProtection', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <ContentProtection
          schemeIdUri="urn:uuid:9A04F079-9840-4286-AB92-E65BE0885F95"/>
        <Representation id="v1" width="1920" height="1080" codecs="avc1.640028"/>
      </AdaptationSet></Period>`));
    expect(r.drm).toEqual({
      type: 'playready',
      scheme: 'urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95',
    });
  });

  it('identifies Widevine ContentProtection', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <ContentProtection
          schemeIdUri="urn:uuid:EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED"/>
        <Representation id="v1" width="1920" height="1080" codecs="avc1.640028"/>
      </AdaptationSet></Period>`));
    expect(r.drm).toEqual({
      type: 'widevine',
      scheme: 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed',
    });
  });

  it('identifies ClearKey ContentProtection without confusing the common PSSH UUID', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:uuid:E2719D58-A985-B3C9-781A-B030AF78D30E"/>
        <Representation id="v1" codecs="avc1.640028"/>
      </AdaptationSet></Period>`));
    expect(r.drm).toEqual({
      type: 'clearkey',
      scheme: 'urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e',
    });
    const common = parseMpd(mpd('<ContentProtection schemeIdUri="urn:uuid:1077efecc0b24d02ace33c1e52e2fb4b"/>'));
    expect(common.drm?.type).toBe('unsupported');
  });

  it('does not treat the generic MP4 protection descriptor as DRM by itself', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"
          value="cenc"/>
        <Representation id="v1" width="1920" height="1080" codecs="avc1.640028"/>
      </AdaptationSet></Period>`));
    expect(r.hasContentProtection).toBe(false);
  });

  it('names multi-language audio from Label, @label and the language code', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="audio" lang="l1" codecs="mp4a.40.2">
        <Label>Track 1</Label>
        <Role schemeIdUri="${ROLE}" value="main"/>
        <Representation id="a1"/>
      </AdaptationSet>
      <AdaptationSet contentType="audio" lang="l2" label="Track 2">
        <Representation id="a2" codecs="ec-3"/>
      </AdaptationSet>
      <AdaptationSet contentType="audio" lang="l3">
        <Representation id="a3" codecs="mp4a.40.2"/>
      </AdaptationSet></Period>`));
    expect(r.audio).toEqual([
      { name: 'Track 1', lang: 'l1', isDefault: true },
      { name: 'Track 2', lang: 'l2', isDefault: false },
      { name: '', lang: 'l3', isDefault: false },
    ]);
  });

  it('falls back to the highest selectionPriority when no Role is main', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="audio" lang="l1" selectionPriority="1">
        <Representation id="a1" codecs="mp4a.40.2"/>
      </AdaptationSet>
      <AdaptationSet contentType="audio" lang="l2" selectionPriority="5">
        <Representation id="a2" codecs="mp4a.40.2"/>
      </AdaptationSet></Period>`));
    expect(r.audio.map(a => a.isDefault)).toEqual([false, true]);
  });

  it('marks no audio default when nothing signals one', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="audio" lang="l1">
        <Representation id="a1" codecs="mp4a.40.2"/>
      </AdaptationSet>
      <AdaptationSet contentType="audio" lang="l2">
        <Representation id="a2" codecs="mp4a.40.2"/>
      </AdaptationSet></Period>`));
    expect(r.audio.map(a => a.isDefault)).toEqual([false, false]);
  });

  it('classifies text WebVTT separately from native TTML, stpp and wvtt', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1" label="Track 1">
        <Representation id="s1"/>
      </AdaptationSet>
      <AdaptationSet mimeType="application/ttml+xml" lang="l2">
        <Label>Track 2</Label>
        <Representation id="s2"/>
      </AdaptationSet>
      <AdaptationSet mimeType="application/mp4" lang="l3" codecs="stpp.ttml.im1t">
        <Representation id="s3"/>
      </AdaptationSet>
      <AdaptationSet mimeType="application/mp4" lang="l4" codecs="wvtt">
        <Representation id="s4"/>
      </AdaptationSet></Period>`));
    expect(r.subtitles.map(s => `${s.name}|${s.lang}`))
      .toEqual(['Track 1|l1', 'Track 2|l2', '|l3', '|l4']);
    expect(r.subtitles.map(s => s.dash?.kind))
      .toEqual(['webvtt', 'native', 'native', 'native']);
  });

  it('resolves a single-file DASH WebVTT rendition through inherited BaseURLs', () => {
    const r = parseMpd(mpd(`<BaseURL>media/</BaseURL><Period>
      <BaseURL>period/</BaseURL>
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <Representation id="s1"><BaseURL>sub.vtt</BaseURL></Representation>
      </AdaptationSet></Period>`), 'http://host/path/stream.mpd');
    expect(r.subtitles[0].dash).toEqual({
      kind: 'webvtt',
      url: 'http://host/path/media/period/sub.vtt',
    });
  });

  it('expands a DASH WebVTT SegmentTimeline and template placeholders', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="text" mimeType="application/x-subtitle-vtt" lang="l1">
        <SegmentTemplate media="subs/$RepresentationID$/$Number%05d$-$Time$.vtt"
          timescale="1000" startNumber="7">
          <SegmentTimeline><S t="2000" d="1500" r="1"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1"/>
      </AdaptationSet></Period>`), 'http://host/path/stream.mpd');
    expect(r.subtitles[0].dash).toEqual({
      kind: 'webvtt',
      segments: [
        { url: 'http://host/path/subs/s1/00007-2000.vtt', start: 2, duration: 1.5 },
        { url: 'http://host/path/subs/s1/00008-3500.vtt', start: 3.5, duration: 1.5 },
      ],
    });
  });

  it.each([
    ['0', ['00000', '00001']],
    ['', ['00001', '00002']],
  ])('numbers template segments from startNumber="%s"', (startNumber, numbers) => {
    const segments = (template: string) => parseMpd(mpd(`<Period duration="PT4S">
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Number%05d$.vtt" startNumber="${startNumber}" ${template}
        <Representation id="s1"/>
      </AdaptationSet></Period>`), 'http://host/stream.mpd').subtitles[0].dash?.segments;
    const expected = numbers.map((number, i) => ({ url: `http://host/sub-${number}.vtt`, start: i * 2, duration: 2 }));

    expect(segments('duration="2"/>')).toEqual(expected);
    expect(segments('><SegmentTimeline><S t="0" d="2" r="1"/></SegmentTimeline></SegmentTemplate>')).toEqual(expected);
  });

  it('formats DASH template identifiers and preserves escaped dollars', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate
          media="sub-$$Time$$-$Time%06d$-$Bandwidth%08d$-$Number%05d$.vtt"
          timescale="1000" startNumber="7">
          <SegmentTimeline><S t="2000" d="1500"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1" bandwidth="1200"/>
      </AdaptationSet></Period>`), 'http://host/stream.mpd');
    expect(r.subtitles[0].dash?.segments).toEqual([{
      url: 'http://host/sub-$Time$-002000-00001200-00007.vtt',
      start: 2,
      duration: 1.5,
    }]);
  });

  it('maps SegmentTimeline through Period start and presentationTimeOffset', () => {
    const r = parseMpd(mpd(`<Period start="PT10S" duration="PT4S">
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Time$.vtt" timescale="1000"
          presentationTimeOffset="5000">
          <SegmentTimeline><S t="5000" d="2000" r="1"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1"/>
      </AdaptationSet></Period>`), 'http://host/stream.mpd');
    expect(r.subtitles[0].dash?.segments).toEqual([
      { url: 'http://host/sub-5000.vtt', start: 10, duration: 2 },
      { url: 'http://host/sub-7000.vtt', start: 12, duration: 2 },
    ]);
  });

  it('inherits a SegmentTimeline when a Representation overrides template attributes', () => {
    const r = parseMpd(mpd(`<Period duration="PT4S">
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate timescale="1000">
          <SegmentTimeline><S t="0" d="2000" r="1"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1">
          <SegmentTemplate media="sub-$Time$.vtt"/>
        </Representation>
      </AdaptationSet></Period>`), 'http://host/stream.mpd');
    expect(r.subtitles[0].dash?.segments).toEqual([
      { url: 'http://host/sub-0.vtt', start: 0, duration: 2 },
      { url: 'http://host/sub-2000.vtt', start: 2, duration: 2 },
    ]);
  });

  it('inherits fixed duration when a Representation overrides the media template', () => {
    const r = parseMpd(mpd(`<Period duration="PT4S">
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate timescale="1000" duration="2000"/>
        <Representation id="s1">
          <SegmentTemplate media="sub-$Number$.vtt"/>
        </Representation>
      </AdaptationSet></Period>`), 'http://host/stream.mpd');
    expect(r.subtitles[0].dash?.segments).toEqual([
      { url: 'http://host/sub-1.vtt', start: 0, duration: 2 },
      { url: 'http://host/sub-2.vtt', start: 2, duration: 2 },
    ]);
  });

  it('expands an open SegmentTimeline repeat to the Period boundary', () => {
    const r = parseMpd(mpd(`<Period duration="PT6S">
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Number$.vtt" timescale="1">
          <SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline>
        </SegmentTemplate>
        <Representation id="s1"/>
      </AdaptationSet></Period>`), 'http://host/stream.mpd');
    expect(r.subtitles[0].dash?.segments).toEqual([
      { url: 'http://host/sub-1.vtt', start: 0, duration: 2 },
      { url: 'http://host/sub-2.vtt', start: 2, duration: 2 },
      { url: 'http://host/sub-3.vtt', start: 4, duration: 2 },
    ]);
  });

  it.each([
    ['a static SegmentTimeline', 'type="static"',
      '<SegmentTemplate media="s-$Time$.vtt"><SegmentTimeline><S t="0" d="2" r="2"/></SegmentTimeline></SegmentTemplate>',
      false],
    ['a closed dynamic SegmentTimeline', LIVE,
      '<SegmentTemplate media="s-$Time$.vtt"><SegmentTimeline><S t="0" d="2" r="2"/></SegmentTimeline></SegmentTemplate>',
      true],
    ['a dynamic SegmentTimeline ending r="-1"', LIVE,
      '<SegmentTemplate media="s-$Time$.vtt"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate>',
      false],
    ['a dynamic SegmentTimeline ending r="-1" without availabilityStartTime', 'type="dynamic"',
      '<SegmentTemplate media="s-$Time$.vtt"><SegmentTimeline><S t="0" d="2" r="-1"/></SegmentTimeline></SegmentTemplate>',
      true],
    ['a dynamic SegmentList', LIVE,
      '<SegmentList duration="2"><SegmentURL media="a.vtt"/><SegmentURL media="b.vtt"/></SegmentList>',
      true],
    ['a dynamic $Number$ template with a duration', LIVE,
      '<SegmentTemplate media="s-$Number$.vtt" duration="2"/>',
      false],
  ])('flags WebVTT that needs a manifest re-read for %s', (_name, attrs, segments, flagged) => {
    const r = parseMpd(mpd(`<Period start="PT0S">
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">${segments}
        <Representation id="s1"/>
      </AdaptationSet></Period>`, attrs), 'http://host/stream.mpd', 10);
    expect(r.subtitles[0].dash?.segments?.length).toBeGreaterThan(0);
    expect(r.subtitles[0].dash?.needsManifestRefresh === true).toBe(flagged);
  });

  it('reports the live edge on the media timeline, not relative to the Period', () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(Date.parse('2020-01-01T00:01:00Z'));
    const period = '<Period start="PT10S"/>';
    expect(parseMpd(mpd(period, LIVE), 'http://host/a').liveEdge).toBe(60);
    expect(parseMpd(mpd(period, 'type="dynamic"'), 'http://host/a').liveEdge).toBeUndefined();
  });

  it('resolves SegmentList URLs and timeline timing', () => {
    const r = parseMpd(mpd(`<Period start="PT10S">
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <BaseURL>subs/</BaseURL>
        <SegmentList timescale="1000" presentationTimeOffset="1000">
          <SegmentTimeline><S t="1000" d="2000" r="-1"/></SegmentTimeline>
          <SegmentURL media="a.vtt" mediaRange="0-99"/>
          <SegmentURL media="b.vtt"/>
        </SegmentList>
        <Representation id="s1"/>
      </AdaptationSet></Period>`), 'http://host/path/stream.mpd');
    expect(r.subtitles[0].dash?.segments).toEqual([
      {
        url: 'http://host/path/subs/a.vtt',
        start: 10,
        duration: 2,
        range: '0-99',
      },
      { url: 'http://host/path/subs/b.vtt', start: 12, duration: 2 },
    ]);
  });

  it('expands fixed-duration templates around the current playback time', () => {
    const r = parseMpd(mpd(`<Period duration="PT1000S">
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <SegmentTemplate media="sub-$Number$.vtt" timescale="1"
          duration="2" startNumber="1"/>
        <Representation id="s1"/>
      </AdaptationSet></Period>`), 'http://host/stream.mpd', 505);
    const segments = r.subtitles[0].dash?.segments || [];
    expect(segments[0]).toEqual({
      url: 'http://host/sub-251.vtt',
      start: 500,
      duration: 2,
    });
    expect(segments).toHaveLength(200);
  });

  it('reads forced and default subtitle roles', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l1">
        <Role schemeIdUri="${ROLE}" value="forced-subtitle"/>
        <Representation id="s1"/>
      </AdaptationSet>
      <AdaptationSet contentType="text" mimeType="text/vtt" lang="l2">
        <Role schemeIdUri="${ROLE}" value="main"/>
        <Representation id="s2"/>
      </AdaptationSet></Period>`));
    expect(r.subtitles.map(s => [s.isForced, s.isDefault]))
      .toEqual([[true, false], [false, true]]);
  });

  it('reads CEA-608 and CEA-708 accessibility descriptors as closed captions', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <Accessibility schemeIdUri="${CEA608}" value="CC1=l1;CC3=l2"/>
        <Representation id="v1" width="1920" height="1080" codecs="avc1.640028"/>
      </AdaptationSet>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <Accessibility schemeIdUri="${CEA708}" value="1=lang:l3"/>
        <Representation id="v2" width="1280" height="720" codecs="avc1.4d401f"/>
      </AdaptationSet></Period>`));
    expect(r.closedCaptions.map(c => `${c.instreamId}|${c.lang}`))
      .toEqual(['CC1|l1', 'CC3|l2', 'SERVICE1|l3']);
  });

  it('builds one variant per video Representation with a converted frame rate', () => {
    const r = parseMpd(mpd(`<Period>${VIDEO_SET}
      <AdaptationSet contentType="audio" lang="l1">
        <Representation id="a1" codecs="mp4a.40.2"/>
      </AdaptationSet></Period>`));
    expect(r.variants).toEqual([
      { width: 1920, height: 1080, videoCodec: 'avc1.640028', audioCodec: 'mp4a.40.2',
        atmos: false, videoRange: '', frameRate: 30000 / 1001, bandwidth: 0 },
      { width: 1280, height: 720, videoCodec: 'avc1.4d401f', audioCodec: 'mp4a.40.2',
        atmos: false, videoRange: '', frameRate: 25, bandwidth: 0 },
    ]);
  });

  it('leaves a trick-mode AdaptationSet out of the variants', () => {
    const r = parseMpd(mpd(`<Period>${VIDEO_SET}
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>
        <Representation id="t1" width="320" height="180" codecs="avc1.42c00d" bandwidth="50000"/>
      </AdaptationSet></Period>`));
    expect(r.variants.map(v => v.height)).toEqual([1080, 720]);
  });

  it('inherits Representation attributes declared on the AdaptationSet', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4"
                     width="3840" height="2160" codecs="hvc1.2.4.L153.B0" frameRate="50">
        <Representation id="v1" bandwidth="8000000"/>
      </AdaptationSet></Period>`));
    expect(r.variants).toEqual([
      { width: 3840, height: 2160, videoCodec: 'hvc1.2.4.L153.B0', audioCodec: '',
        atmos: false, videoRange: '', frameRate: 50, bandwidth: 8000000 },
    ]);
  });

  it('reads HDR from a CICP transfer-characteristics descriptor', () => {
    const pq = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <EssentialProperty schemeIdUri="${CICP}" value="16"/>
        <Representation id="v1" width="3840" height="2160" codecs="hvc1.2.4.L153.B0"/>
      </AdaptationSet></Period>`));
    expect(pq.variants[0].videoRange).toBe('PQ');

    const hlg = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <SupplementalProperty schemeIdUri="${CICP}" value="18"/>
        <Representation id="v1" width="3840" height="2160" codecs="hvc1.2.4.L153.B0"/>
      </AdaptationSet></Period>`));
    expect(hlg.variants[0].videoRange).toBe('HLG');
  });

  it('infers PQ from a Dolby Vision codec when no CICP descriptor is present', () => {
    const r = parseMpd(mpd(`<Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <Representation id="v1" width="3840" height="2160" codecs="dvh1.05.06"/>
      </AdaptationSet></Period>`));
    expect(r.variants[0].videoRange).toBe('PQ');
  });

  it('flags Atmos from a Dolby JOC supplemental property on the audio set', () => {
    const r = parseMpd(mpd(`<Period>${VIDEO_SET}
      <AdaptationSet contentType="audio" lang="l1">
        <SupplementalProperty schemeIdUri="${DOLBY_JOC}" value="JOC"/>
        <Representation id="a1" codecs="ec-3"/>
      </AdaptationSet></Period>`));
    expect(r.variants.every(v => v.atmos)).toBe(true);
    expect(r.variants[0].audioCodec).toBe('ec-3');
    expect(r.audio[0].atmos).toBe(true);
  });

  it('only marks a DASH track when every representation carries JOC', () => {
    const joc = `<SupplementalProperty schemeIdUri="${DOLBY_JOC}" value="JOC"/>`;
    const r = parseMpd(mpd(`<Period>${VIDEO_SET}
      <AdaptationSet contentType="audio" lang="l1" codecs="ec-3">
        <Representation id="a1">${joc}</Representation>
        <Representation id="a2"/>
      </AdaptationSet>
      <AdaptationSet contentType="audio" lang="l2" codecs="ec-3">
        <Representation id="a3">${joc}</Representation>
        <Representation id="a4">${joc}</Representation>
      </AdaptationSet></Period>`));
    expect(r.audio[0].atmos).toBeFalsy();
    expect(r.audio[1].atmos).toBe(true);
  });

  it('reads only the first period of a multi-period manifest', () => {
    const r = parseMpd(mpd(`
      <Period id="p0">
        <AdaptationSet contentType="audio" lang="l1"><Representation id="a1" codecs="mp4a.40.2"/></AdaptationSet>
      </Period>
      <Period id="p1">
        <AdaptationSet contentType="audio" lang="l2"><Representation id="a2" codecs="mp4a.40.2"/></AdaptationSet>
      </Period>`));
    expect(r.audio.map(a => a.lang)).toEqual(['l1']);
  });

  it('handles a namespace-prefixed manifest', () => {
    const r = parseMpd(`<?xml version="1.0"?>
<d:MPD xmlns:d="urn:mpeg:dash:schema:mpd:2011" type="dynamic">
  <d:Period>
    <d:AdaptationSet contentType="audio" lang="l1" label="Track 1">
      <d:Representation id="a1" codecs="mp4a.40.2"/>
    </d:AdaptationSet>
  </d:Period>
</d:MPD>`);
    expect(r.isLive).toBe(true);
    expect(r.audio).toEqual([{ name: 'Track 1', lang: 'l1', isDefault: false }]);
  });

  it('collects the default KIDs and whether ClearKey is named', () => {
    const mpd = (protection: string) => `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" xmlns:k="urn:mpeg:cenc:2013">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      ${protection}
      <Representation id="v1" width="1280" height="720" codecs="avc1.4d401f"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4">
      <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"
        k:default_KID="00112233-4455-6677-8899-AABBCCDDEEFF"/>
      <Representation id="a1" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;
    const other = parseMpd(mpd(
      '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"'
        + ' cenc:default_KID="ffeeddcc-bbaa-9988-7766-554433221100"/>'
        + '<ContentProtection schemeIdUri="urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95"/>'));
    expect(other.keyIds).toEqual(['ffeeddccbbaa99887766554433221100', '00112233445566778899aabbccddeeff']);
    expect(other.clearKeyDeclared).toBe(false);
    for (const scheme of ['e2719d58-a985-b3c9-781a-b030af78d30e', '1077efec-c0b2-4d02-ace3-3c1e52e2fb4b']) {
      expect(parseMpd(mpd(`<ContentProtection schemeIdUri="urn:uuid:${scheme}"/>`)).clearKeyDeclared).toBe(true);
    }
  });

  it('returns an empty result for malformed, truncated and non-MPD XML', () => {
    const empty = { audio: [], subtitles: [], closedCaptions: [], variants: [],
      isLive: false, hasContentProtection: false, drm: null, keyIds: [], clearKeyDeclared: false };
    expect(parseMpd('<MPD><Period><AdaptationSet')).toEqual(empty);
    expect(parseMpd('')).toEqual(empty);
    expect(parseMpd('<html><body>error</body></html>')).toEqual(empty);
    expect(parseMpd('#EXTM3U\n#EXT-X-VERSION:3')).toEqual(empty);
  });
});

describe('parseMpdImageTrack', () => {
  const mpd = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT10M">
    <Period start="PT30S">
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <Representation id="v1" bandwidth="1000"/>
      </AdaptationSet>
      <AdaptationSet contentType="image" mimeType="image/jpeg">
        <SegmentTemplate media="thumbs/$RepresentationID$/$Number$.jpg" timescale="1000" duration="60000" startNumber="1"/>
        <Representation id="small" bandwidth="1" width="400" height="90">
          <EssentialProperty schemeIdUri="http://dashif.org/guidelines/thumbnail_tile" value="5x2"/>
        </Representation>
        <Representation id="big" bandwidth="2" width="800" height="180">
          <EssentialProperty schemeIdUri="http://dashif.org/thumbnail_tile" value="5x2"/>
        </Representation>
      </AdaptationSet>
    </Period>
  </MPD>`;

  it('picks the tile size nearest the preview under either tile scheme', () => {
    const track = parseMpdImageTrack(mpd, 'http://host/v1/index.mpd', 160)!;
    expect(track).toMatchObject({ cols: 5, rows: 2, width: 800, height: 180 });
    const sheets = track.sheetsAt(100);
    expect(sheets[0]).toEqual({ url: 'http://host/v1/thumbs/big/2.jpg', start: 90, duration: 60 });
  });

  it('finds nothing in a manifest without an image set', () => {
    expect(parseMpdImageTrack(
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period/></MPD>', 'http://host/v1/index.mpd', 160,
    )).toBeNull();
  });
});
