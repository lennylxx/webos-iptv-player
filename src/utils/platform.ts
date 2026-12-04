export function isWebOS(): boolean {
  return typeof navigator !== 'undefined' && /webOS|Web0S/i.test(navigator.userAgent);
}

// The Chromium major each webOS release ships, newest first (the README's
// Supported webOS versions table).
const WEBOS_RELEASES: ReadonlyArray<{ chromium: number; release: number }> = [
  { chromium: 132, release: 26 },
  { chromium: 120, release: 25 },
  { chromium: 108, release: 24 },
  { chromium: 94, release: 23 },
  { chromium: 87, release: 22 },
  { chromium: 79, release: 6 },
  { chromium: 68, release: 5 },
  { chromium: 53, release: 4 },
];

// The webOS release, read from the engine: a Chromium newer than the table
// knows counts as its newest release, an older one as webOS 4. 0 off webOS.
export function webOSRelease(): number {
  if (!isWebOS()) return 0;
  const chrome = /Chrome\/(\d+)/.exec(navigator.userAgent);
  if (!chrome) return 0;
  const major = parseInt(chrome[1], 10);
  for (const entry of WEBOS_RELEASES) {
    if (major >= entry.chromium) return entry.release;
  }
  return 4;
}

// webOS 4 and 5 run on the weakest SoCs.
export function isWebOSBefore6(): boolean {
  const release = webOSRelease();
  return release > 0 && release < 6;
}

export function isWebOS26OrLater(): boolean {
  return webOSRelease() >= 26;
}

// webOS 4's media pipeline starts an adaptive stream on the first variant at
// or above the start bitrate, where later versions take the highest one at or
// below it.
export function isWebOS4(): boolean {
  return webOSRelease() === 4;
}
