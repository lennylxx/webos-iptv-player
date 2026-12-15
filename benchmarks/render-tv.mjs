export const TV_KEYS_PER_ROUND = Object.freeze({ live: 60, groups: 30, settings: 15, sidebar: 30, guide: 30 });
const variants = ['base', 'opt'];
const sha256 = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value);
const measured = value => Number.isFinite(value) && value >= 0;

function requireField(ok, field) {
  if (!ok) throw new Error(`Invalid TV report: ${field}`);
}

function readScene(scene, name, keys, legacy) {
  requireField(Array.isArray(scene?.parts) && scene.parts.length > 0
    && (['groups', 'settings'].includes(name) || scene.parts.length === 1), 'bursts');
  for (const part of scene.parts) {
    const n = part?.n;
    requireField(Number.isInteger(n) && n > 0 && n <= keys && Array.isArray(part.intervals) && part.intervals.length === n - 1
      && part.intervals.every(measured), 'key hits');
  }
  requireField(scene.parts.reduce((sum, p) => sum + p.n, 0) === keys, 'key hits');
  function perKey(metric, counter) {
    const value = scene.metrics?.[metric];
    const values = scene.parts.map(counter);
    if (value == null || values.some(v => v == null)) return null;
    requireField(measured(value) && values.every(measured)
      && value === values.reduce((a, b) => a + b) / keys, 'per-key metric');
    return value;
  }
  const renderer = perKey('rendererMsPerKey', p => p.byRole?.renderer);
  const gpu = perKey('gpuMsPerKey', p => p.byRole?.gpu);
  // Only legacy reports had this diagnostic sum. The GPU serves multiple apps.
  const total = !legacy || renderer === null || gpu === null ? null : renderer + gpu;
  requireField(total === null || measured(total), 'total CPU');
  return {
    rendererCpuMsPerKey: renderer,
    gpuCpuMsPerKey: gpu,
    totalCpuMsPerKey: total,
    drawFramesPerKey: perKey('rendererDrawFramesPerKey', p => p.frames),
  };
}

export function importTv(input, variant) {
  requireField(variants.includes(variant), 'variant');
  if (typeof input === 'string') {
    try { input = JSON.parse(input); } catch { throw new Error('Invalid TV report: JSON'); }
  }
  requireField(input?.mode === 'compare' && input.status === 'complete'
    && input.dryRun?.status === 'complete', 'completion');
  requireField(Array.isArray(input.packages) && input.packages.length === 2
    && input.packages.every(p => sha256(p?.appJsSha256) && sha256(p.ipkSha256))
    && input.packages[0].appJsSha256 !== input.packages[1].appJsSha256, 'packages');
  requireField(Array.isArray(input.rounds) && input.rounds.length === 6, 'rounds');
  const legacy = input.formatVersion === undefined;
  const fingerprint = legacy ? null : input.dryRun.fingerprint;
  requireField(legacy || input.formatVersion === 2, 'format version');
  requireField(legacy
    ? input.dryRun.fingerprint === undefined && input.rounds.every(r => r?.fingerprint === undefined)
    : sha256(fingerprint) && input.rounds.every(r => r?.fingerprint === fingerprint), 'fingerprint');
  let result;
  for (const [i, label] of variants.entries()) {
    const rounds = input.rounds.filter(r => r?.label === label);
    requireField(rounds.length === 3 && [1, 2, 3].every(n => rounds.some(r => r.round === n)), 'rounds');
    const { ipkSha256, appJsSha256 } = input.packages[i];
    const { version } = rounds[0];
    requireField(typeof version === 'string' && /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)
      && rounds.every(r => r.version === version && r.appJsSha256 === appJsSha256), 'build identity');
    const scenes = {};
    for (const [name, keys] of Object.entries(TV_KEYS_PER_ROUND)) {
      const samples = rounds.map(r => readScene(r.scenes?.[name], name, keys, legacy));
      scenes[name] = Object.fromEntries(Object.keys(samples[0]).map(key => {
        const values = samples.map(s => s[key]);
        return [key, values.includes(null) ? null : values.sort((a, b) => a - b)[1]];
      }));
    }
    if (label === variant) {
      const keysPerRound = { ...TV_KEYS_PER_ROUND };
      result = { target: 'tv', profile: { rounds: 3, keysPerRound, fingerprint }, build: { variant, version, appJsSha256, ipkSha256 }, scenes };
    }
  }
  return result;
}
