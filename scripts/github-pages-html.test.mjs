import { describe, expect, it } from 'vitest';
import { addHeadingIds, taglineDescription } from './github-pages-html.mjs';

describe('addHeadingIds', () => {
  it('slugs headings the way github.com does, so in-page links resolve', () => {
    const html = addHeadingIds([
      '<h2 dir="auto">Supported webOS versions</h2>',
      '<h2 dir="auto">支持的 webOS 版本</h2>',
      '<h3>Ch1: Alpha &amp; <code>Bravo</code>!</h3>',
    ].join('\n'));

    expect(html).toContain('<h2 id="supported-webos-versions" dir="auto">Supported webOS versions</h2>');
    expect(html).toContain('<h2 id="支持的-webos-版本" dir="auto">');
    expect(html).toContain('<h3 id="ch1-alpha--bravo">');
  });

  it('numbers repeated headings and keeps an existing id', () => {
    const html = addHeadingIds('<h2>Setup</h2><h2>Setup</h2><h2 id="own">Setup</h2>');

    expect(html).toBe('<h2 id="setup">Setup</h2><h2 id="setup-1">Setup</h2><h2 id="own">Setup</h2>');
  });
});

describe('taglineDescription', () => {
  it('returns the paragraph under the h1 as plain text with entities decoded', () => {
    const markdown = '<div>\n  <h1>App</h1>\n  <p>Plays <b>ch1</b> &amp; ch2 &#39;live&#39;.</p>\n</div>';

    expect(taglineDescription(markdown)).toBe("Plays ch1 & ch2 'live'.");
  });

  it('returns null without a tagline', () => {
    expect(taglineDescription('# App\n\nText')).toBeNull();
  });
});
