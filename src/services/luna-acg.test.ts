import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

// webOS 26+ denies a Luna call whose Access Control Group is missing from
// appinfo.json `requiredACG`; the bundled service's calls count too.
// Groups follow https://webostv.developer.lge.com/develop/guides/acg-guide.
const SERVICE_ACGS: Record<string, string[]> = {
  'com.webos.service.activitymanager': ['activity.operation'],
  'com.palm.activitymanager': ['activity.operation'],
  // launch for reminders and trailers; getAppLoadStatus to find YouTube.
  'com.webos.applicationManager': ['application.launcher', 'application.query'],
  'com.webos.service.drm': ['drm.operation', 'drm.query'],
  // Phone remote volume and mute (getVolume is not in LG's table).
  'com.webos.audio': ['audio.operation'],
  // Not in LG's ACG table, so there is no group to declare.
  'com.webos.media': [],
  'com.webos.service.videooutput': [],
  'com.webos.notification': [],
  // The aspect service falls back to videooutput when this denies a write.
  'com.webos.settingsservice': [],
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [path] : [];
  });
}

function calledServices(): Set<string> {
  const services = new Set<string>();
  for (const file of [...sourceFiles('src'), ...sourceFiles('bundled-service/src')]) {
    for (const match of readFileSync(file, 'utf8').matchAll(/luna:\/\/([A-Za-z][\w.]*)/g)) {
      services.add(match[1]);
    }
  }
  return services;
}

describe('appinfo.json requiredACG', () => {
  const declared = (JSON.parse(readFileSync('appinfo.json', 'utf8')) as { requiredACG?: string[] }).requiredACG;
  const services = calledServices();

  it('classifies every Luna service the code calls', () => {
    const unknown = [...services].filter(service => !(service in SERVICE_ACGS));
    expect(unknown, 'add the service and its ACG groups to SERVICE_ACGS').toEqual([]);
  });

  it('declares exactly the groups those services need', () => {
    const needed = new Set([...services].flatMap(service => SERVICE_ACGS[service] ?? []));
    expect([...(declared ?? [])].sort()).toEqual([...needed].sort());
  });
});
