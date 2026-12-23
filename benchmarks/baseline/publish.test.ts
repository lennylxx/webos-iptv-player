import { mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { publishBaseline } from './publish.ts';
import { prepareRender } from './checkpoint.ts';
import { suites } from '../cli/registry.ts';

it('reuses only a matching render checkpoint without overwriting the current reference', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-resume-'));
  const base = join(dir, 'baseline.json');
  const file = join(dir, 'checkpoint.json');
  const candidate = join(dir, 'candidate.json');
  const data = JSON.stringify({ version: 2, target: 'desktop-chromium', suites: { startup: { readyMs: 180 } } });
  try {
    writeFileSync(base, 'original');
    writeFileSync(candidate, data);
    await prepareRender(candidate, 'build1', false, file, base);
    unlinkSync(candidate);
    const saved = readFileSync(file, 'utf8');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), candidate: data.replace('180', '999') }));
    await expect(prepareRender(candidate, 'build1', true, file, base)).rejects.toThrow(/damaged/);
    writeFileSync(file, saved);
    await expect(prepareRender(candidate, 'build2', true, file, base)).rejects.toThrow(/changed/);
    await prepareRender(candidate, 'build1', true, file, base);
    expect(readFileSync(candidate, 'utf8')).toBe(data);
    expect(readFileSync(base, 'utf8')).toBe('original');
    unlinkSync(candidate);
    writeFileSync(base, 'new');
    await expect(prepareRender(candidate, 'build1', true, file, base)).rejects.toThrow(/changed/);
    expect(readdirSync(dir)).not.toContain('candidate.json');
  } finally {
    for (const entry of readdirSync(dir)) unlinkSync(join(dir, entry));
    rmdirSync(dir);
  }
});

it.each(['desktop-chromium', 'webos-tv'])('publishes only a complete %s update and removes temporary files', target => {
  const dir = mkdtempSync(join(tmpdir(), 'benchmark-publish-'));
  const file = join(dir, 'baseline.json');
  writeFileSync(file, 'original');
  try {
    publishBaseline(file, target, candidate => {
      writeFileSync(candidate, 'partial');
      return false;
    });
    expect(readFileSync(file, 'utf8')).toBe('original');
    expect(() => publishBaseline(file, target, candidate => {
      writeFileSync(candidate, JSON.stringify({ version: 2, target, suites: {} }));
      return true;
    })).toThrow('Incomplete full baseline');
    expect(readFileSync(file, 'utf8')).toBe('original');
    const profiles = (labels: string) => Object.fromEntries(labels.split(',').map(label => [label, { profile: { liveEntries: 5 } }]));
    const ready = JSON.stringify({
      version: 2, target,
      suites: {
        startup: { readyMs: 2 }, coldLoad: { readyMs: 4 }, groups: { startupMs: 5 },
        memory: { footprint: { pageHeapMiB: 1, workerHeapMiB: 1 } }, interactive: { link: {} }, logos: { live: {} },
      },
      memoryGrowth: profiles(suites['memory-growth'].cases), cacheWrites: profiles(suites['cache-writes'].cases),
      catalog: profiles('movies'), render: { version: 2, scenes: { live: {} } },
    });
    for (const key of ['catalog', 'interactive', 'logos']) {
      expect(() => publishBaseline(file, target, candidate => {
        writeFileSync(candidate, ready.replace(`"${key}"`, '"missing"'));
        return true;
      })).toThrow('Incomplete full baseline');
    }
    expect(() => publishBaseline(file, target, candidate => {
      writeFileSync(candidate, ready);
      writeFileSync(file, 'different');
      return true;
    })).toThrow(/reference changed/);
    expect(readFileSync(file, 'utf8')).toBe('different');
    publishBaseline(file, target, candidate => {
      writeFileSync(candidate, ready);
      return true;
    });
    expect(readFileSync(file, 'utf8')).toBe(ready);
    expect(readdirSync(dir)).toEqual(['baseline.json']);
  } finally {
    unlinkSync(file);
    rmdirSync(dir);
  }
});
