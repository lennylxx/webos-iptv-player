# Audio and subtitle languages

Settings → **Audio & Subtitles** picks the audio and subtitle tracks a stream starts with, for
channels, movies, and episodes alike. The phone page offers the same settings
(`docs/lan-service.md`).

| Setting | Values | Stored in |
| --- | --- | --- |
| Preferred audio language | Default track (`''`), Original language (`original`), or a language | `iptv_track_languages.audioLanguage` |
| Preferred subtitle language | Off (`''`) or a language | `iptv_online_subtitles.preferredLanguage` |
| Show subtitles | Foreign audio only (default) or Always | `iptv_track_languages.hideSameLanguageSubtitles` |
| TMDB API key | A v3 API key or a read access token | `iptv_track_languages.tmdbApiKey` |

## What wins

1. **A pick the viewer made.** Choosing a track in the player saves it, as before
   (`docs/audio-track-selection.md`, `docs/vod-subtitles.md`). An episode's pick now covers its
   whole series (`vod:<account-id>:series:<series-id>`, the key the aspect ratio already used); an
   episode's own pick from before still counts when its series has none. A subtitle the viewer
   turned on in the audio's language stays on. The subtitle offset stays per episode.
2. **The settings.** With no saved pick, or one the stream no longer offers, the audio goes to
   the preferred audio language and the subtitles to the preferred subtitle language. With
   **Foreign audio only**, subtitles stay off while the audio already speaks the subtitle
   language. An audio change with no saved subtitle pick re-applies this, on a channel too.
3. **The stream.** Otherwise the default audio track plays, and only a forced subtitle track in the
   audio's language shows (any forced track on a channel), as before.

`resolveAudioIndex` and `resolveSubtitleIndex` (`src/utils/track-language.ts`) make the choice
for every path: native `<video>`, Luna, hls.js/Shaka, self-rendered manifest subtitles, and VOD
sidecars and MKV tracks. On Luna, when the manifest pairs names with tracks only by position, the
setting matches the languages UMS itself reports.

## Matching a language

The audio list offers spoken languages: Mandarin (`zh`) and Cantonese (`yue`) take the place of
the subtitle list's Simplified and Traditional Chinese, which are scripts
(`AUDIO_PRESETS` and `findAudioLanguage` in `shared/subtitle-languages.ts`).

A language matches whatever its code length or region: `fre`, `fra`, `fr`, and `fr-FR` are all
French. Within the language, a track in the named region wins, then one with no region, then one
from another region, so Brazilian Portuguese takes `pt-BR`, then `por`, then `pt-PT`. Among
equals, the stream's default track wins. A subtitle setting prefers a full track to a forced one
and takes a forced one only when it is the only track in the language.

## Original language

Files often make a dub the default track, so the default is not the original. With
**Original language** and a TMDB key (`src/services/tmdb.ts`):

- a movie asks `/movie/{id}`, an episode its series' `/tv/{id}`, by the panel's TMDB id;
- a title the panel gives no id for searches `/search/movie` or `/search/tv` by its name, in the
  app's language, and takes the most popular result whose name or original name is the title,
  accents and case aside, in the year the name gives (±1). No such result is no answer;
- TMDB gives the language without a region (`pt`) and production countries (`BR`), which stand in
  for the region; Latin American Spanish maps to `es-419`. TMDB's `cn` is Cantonese and `br`
  Breton;
- each answer, and a title TMDB doesn't know, is kept in `iptv_tmdb_languages` (the newest 300),
  so a series is asked once. A failed request is asked again next time;
- playback never waits: a lookup times out after 4 seconds, and a late answer moves the audio
  only while no pick is saved.

Without a key, or when TMDB can't tell, the default track plays. A failed lookup logs
`event=tmdb.language.failed kind=<movie|tv> reason=<key|not_found|http|network> status=<n>`.

TMDB's terms ask for the notice the setting shows: "This product uses the TMDB API but is not
endorsed or certified by TMDB."
