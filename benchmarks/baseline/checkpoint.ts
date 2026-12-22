import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { parseBaseline } from './format.ts';

export const checkpointFile = 'test-output/benchmarks/desktop-render-checkpoint.json';
const digest = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

// Keep the validated candidate, not pointers to latest reports that a
// subsequent focused run could overwrite.
export async function prepareRender(candidate: string, build: string, resume: boolean,
  file = checkpointFile, baseline = 'benchmarks/baseline.json') {
  const reference = await readFile(baseline).then(digest,
    error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
  if (resume) {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (saved.build !== build || saved.reference !== reference) {
      throw new Error('Build or reference changed since the checkpoint; run update all without --resume');
    }
    if (typeof saved.candidate !== 'string' || saved.digest !== digest(saved.candidate)) {
      throw new Error('Render checkpoint damaged; run update all without --resume');
    }
    const report = parseBaseline(saved.candidate);
    if (report.target !== 'desktop-chromium' || report.render) throw new Error('Invalid desktop checkpoint');
    await writeFile(candidate, saved.candidate, { flag: 'wx' });
  } else {
    const text = await readFile(candidate, 'utf8');
    await writeFile(`${file}.tmp`, JSON.stringify({ build, reference, candidate: text, digest: digest(text) }));
    await rename(`${file}.tmp`, file);
  }
}
