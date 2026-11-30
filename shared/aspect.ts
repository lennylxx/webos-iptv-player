// The app's per-app aspect ratio request to the bundled service.

export const ASPECT_METHOD = 'setAspectRatio';

// The TV's arcPerApp values the app offers.
export const TV_ASPECT_VALUES = ['original', '16x9', '4x3', 'allDirZoom'] as const;
export type TvAspectValue = typeof TV_ASPECT_VALUES[number];

// The backend named in a reply once settingsservice refused the key.
export const VIDEO_BACKEND = 'videooutput';

// Every errorCode a failed request answers with.
export type AspectFailure =
  | 'denied'
  | 'bad_value'
  | 'no_bus'
  | 'bad_display'
  | 'superseded'
  | 'timeout'
  | 'bus_error'
  | 'video_failed'
  | 'video_pending'
  | 'settings_failed';

export function isTvAspectValue(value: unknown): value is TvAspectValue {
  return (TV_ASPECT_VALUES as readonly unknown[]).indexOf(value) !== -1;
}
