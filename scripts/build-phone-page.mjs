// Builds the phone page the bundled service serves: bundled-service/src/phone-page
// as one self-contained HTML file. Each stylesheet link and script tag in
// index.html is replaced by its file inlined: a .ts script bundled by
// esbuild. A stylesheet is inlined twice, as written and mirrored for a
// right-to-left language; the page turns on the set for its direction.
//
//   node scripts/build-phone-page.mjs <out.html>
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import { mirrorStylesheet } from './css-transforms.mjs';

// The remote's D-pad, color keys, and volume and channel rockers keep the
// layout of the TV's remote.
const PHONE_LTR_ISLAND_RE = /\.(?:dpad|color-key|rocker)/;

// Phone browsers, not the TV: no webOS 4 limits here.
const TARGET = ['es2017', 'safari12', 'chrome70'];

export const PHONE_PAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'bundled-service', 'src', 'phone-page');

/** Every locale's messages, keyed by locale: English first, then by name. */
export function loadMessages(dir = PHONE_PAGE_DIR) {
  const locales = readdirSync(join(dir, 'messages'))
    .filter(name => name.endsWith('.json'))
    .map(name => name.slice(0, -'.json'.length))
    .sort((a, b) => (a === 'en' ? -1 : b === 'en' ? 1 : a.localeCompare(b)));
  const messages = {};
  for (const locale of locales) {
    messages[locale] = JSON.parse(readFileSync(join(dir, 'messages', `${locale}.json`), 'utf8'));
  }
  return messages;
}

function bundle(dir, file) {
  const result = buildSync({
    entryPoints: [join(dir, file)],
    bundle: true,
    format: 'iife',
    target: TARGET,
    write: false,
    legalComments: 'none',
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}

function inline(dir, file) {
  const text = file.endsWith('.ts') ? bundle(dir, file) : readFileSync(join(dir, file), 'utf8');
  if (/<\/(script|style)/i.test(text)) throw new Error(`${file} would close its inline element`);
  return text;
}

/** The phone page as one HTML string. */
export function buildPhonePage(dir = PHONE_PAGE_DIR) {
  const html = readFileSync(join(dir, 'index.html'), 'utf8')
    .replace(/<link rel="stylesheet" href="([\w.-]+)">\n/g, (_tag, file) => {
      const css = inline(dir, file);
      return `<style data-dir="ltr">\n${css}</style>\n<style data-dir="rtl" media="not all">\n${mirrorStylesheet(css, PHONE_LTR_ISLAND_RE)}</style>\n`;
    })
    .replace(/<script src="([\w.-]+)"><\/script>\n/g, (_tag, file) => `<script>\n${inline(dir, file)}</script>\n`);
  if (/<link rel="stylesheet"|<script src=/.test(html)) throw new Error('index.html has a resource the build does not inline');
  return html;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const out = process.argv[2];
  if (!out) throw new Error('Usage: node scripts/build-phone-page.mjs <out.html>');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, buildPhonePage());
}
