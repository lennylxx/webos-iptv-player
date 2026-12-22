export const phases = [
  'startup', 'hover', 'rawParsers', 'core', 'navigation', 'timeline', 'pointer', 'reopen', 'xmltv', 'xmltvCatalog',
  'parental', 'm3uSearch', 'groups', 'coldLoad', 'largePlaylist', 'derivedIndexes',
  'afterLeave', 'settledSearch',
] as const;

export type Phase = typeof phases[number];

export function selectedPhases(value?: string) {
  if (value === undefined) return null;
  const names = value.split(',').map(item => item.trim()).filter(Boolean);
  const selected = phases.filter(name => names.includes(name));
  const unknown = names.find(name => !phases.some(phase => phase === name));
  if (!selected.length || unknown) throw new Error(`Unknown phase ${unknown ?? value}; expected ${phases.join(',')}`);
  return selected.length === phases.length ? null : selected;
}
