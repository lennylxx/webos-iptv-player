import { readdirSync, readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { suites, names } from './registry.ts';

const root = resolve(import.meta.dirname, '..');
const files = readdirSync(root, { recursive: true, encoding: 'utf8' });
const sources = files.filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'));
const read = (name: string) => readFileSync(join(root, name), 'utf8');

it('keeps benchmark modules directly executable by Node without generated declarations', () => {
  expect(files.filter(file => /\.(?:mjs|d\.mts)$/.test(file))).toEqual([]);
  for (const name of sources) {
    expect(() => stripTypeScriptTypes(read(name)), name).not.toThrow();
  }
});

it('registers every suite as a workload or a phase of core', () => {
  const modules = readdirSync(join(root, 'suites'))
    .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .map(file => file.slice(0, -3));
  expect(modules.sort()).toEqual([...names, ...suites.core.phases].sort());
});

it('keeps platform and CDP access out of suites and business logic out of the TV connector', () => {
  const violations: string[] = [];
  for (const name of sources) {
    const connector = name === join('platform', 'tv-runner.ts');
    if (!connector && !name.startsWith('suites/')) continue;
    const file = ts.createSourceFile(name, read(name), ts.ScriptTarget.Latest);
    const visit = (node: ts.Node) => {
      if (ts.isStringLiteralLike(node)) {
        const forbidden = connector
          ? /(?:^|\/)(?:suites|fixtures|metrics|probes|baseline|report|cli)\//
          : /(?:^|\/)(?:platform|cli|@playwright|playwright)\/|^(?:node:)?child_process$|tv\.sh|cdp-client|^(?:Runtime|Page|Network|Input|HeapProfiler|Profiler|Tracing|Target|Fetch|Emulation)\./;
        if (forbidden.test(node.text)) violations.push(`${name}: ${node.text}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  expect(violations).toEqual([]);
});
