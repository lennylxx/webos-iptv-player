import { INTERACTIVE_FLOWS, INTERACTIVE_NETWORKS } from '../fixtures/interactive.ts';
import { guideCases, memoryGrowthCases, selectedGrowthCases } from '../fixtures/profiles.ts';
import { scenes } from '../fixtures/render.ts';
import { phases } from '../shared/phases.ts';
import { AFTER_LEAVE_SCENARIOS } from '../suites/after-leave.ts';
import { suites, type Suite } from './registry.ts';

const profiles = Array.from(new Set([
  ...memoryGrowthCases(), ...selectedGrowthCases(suites['memory-growth'].cases),
].map(point => point.label)));

export const sceneNames: Record<Suite, readonly string[]> = {
  core: [...phases.filter(name => name !== 'core'), 'parental.live', 'parental.vod'],
  footprint: ['heap', 'm3u', 'xmltv', 'poster'],
  'memory-growth': [...profiles, 'live-columns', ...guideCases.map(point => point.label)],
  'cache-writes': profiles,
  interactive: INTERACTIVE_FLOWS,
  catalog: ['pages', 'renewals'],
  'after-leave': AFTER_LEAVE_SCENARIOS,
  'large-playlist': ['full', 'filtered', 'refresh'],
  logos: ['live', 'sidebar', 'schedule', 'timeline'],
  render: scenes,
};

export const networkNames = Object.keys(INTERACTIVE_NETWORKS);

export function selectionList(value: string, allowed: readonly string[], label: string) {
  const items = value.split(',').map(item => item.trim());
  if (new Set(items).size !== items.length || items.some(item => !allowed.includes(item))) {
    throw new Error(`Invalid ${label}: ${value}. Select unique names from ${allowed.join(', ')}`);
  }
  return allowed.filter(name => items.includes(name)).join(',');
}
