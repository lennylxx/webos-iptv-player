import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { rendererPidCommand } from './tv-memory.ts';

it('selects only a unique renderer for the exact app, even when a utility comes first', () => {
  const other = [
    'user 11 1 WebAppMgr --type=utility --app-id=target',
    'user 12 1 WebAppMgr --type=renderer --app-id=target.other',
  ];
  const renderer = 'user 13 1 WebAppMgr --app-id=target --type=renderer';
  const select = (...rows: string[]) => execFileSync('sh', ['-c',
    `ps() { cat; }; ${rendererPidCommand('target')} printf '%s' "$pid"`],
  { input: [...other, ...rows].join('\n') + '\n', encoding: 'utf8' });
  expect(select(renderer)).toBe('13');
  expect(select()).toBe('');
  expect(select(renderer, renderer.replace('13', '14'))).toBe('');
});
