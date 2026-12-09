import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { addHeadingIds, escapeAttribute, taglineDescription } from './github-pages-html.mjs';

const outputDirectory = '_site';
const repository = process.env.GITHUB_REPOSITORY || 'lennylxx/webos-iptv-player';
const branch = process.env.GITHUB_REF_NAME || 'main';
const pagesBaseUrl = (
  process.env.GITHUB_PAGES_BASE_URL
  || `https://${repository.split('/')[0]}.github.io/${repository.split('/')[1]}/`
).replace(/\/?$/, '/');
const token = process.env.GITHUB_TOKEN;

const { version, license } = JSON.parse(await readFile('package.json', 'utf8'));

const pages = [
  {
    source: 'README.md',
    path: '',
    lang: 'en',
    locale: 'en_US',
    title: 'webOS IPTV Player – IPTV app for LG webOS TVs',
  },
  {
    source: 'README.zh-CN.md',
    path: 'zh-CN/',
    lang: 'zh-CN',
    locale: 'zh_CN',
    title: 'webOS IPTV Player – LG webOS 电视 IPTV 播放器',
  },
];
const previewImage = 'channel-list';

// Name each screenshot after its English alt text so its published URL stays
// the same when the image behind it is replaced; external listings link to
// these URLs. Every page shares the one published copy.
const screenshotNames = new Map();
const englishMarkdown = await readFile(pages[0].source, 'utf8');
for (const [, alt, id] of englishMarkdown.matchAll(
  /!\[([^\]]*)\]\(https:\/\/github\.com\/user-attachments\/assets\/([a-z0-9-]+)\)/gi,
)) {
  const name = alt.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (name && !screenshotNames.has(id)) screenshotNames.set(id, name);
}
const usedNames = new Map();
for (const [id, name] of screenshotNames) {
  if (usedNames.has(name)) {
    throw new Error(`Screenshots ${usedNames.get(name)} and ${id} share the name "${name}"`);
  }
  usedNames.set(name, id);
}

const screenshotsDirectory = `${outputDirectory}/screenshots`;
await mkdir(screenshotsDirectory, { recursive: true });
const publishedScreenshots = new Map();

await copyFile('assets/icon.svg', `${outputDirectory}/favicon.svg`);
await copyFile('assets/icon130.png', `${outputDirectory}/apple-touch-icon.png`);

const alternateLinks = pages
  .map((page) => `  <link rel="alternate" hreflang="${page.lang}" href="${pagesBaseUrl}${page.path}">`)
  .concat(`  <link rel="alternate" hreflang="x-default" href="${pagesBaseUrl}">`)
  .join('\n');

for (const page of pages) {
  await renderPage(page);
}

async function renderPage({ source, path, lang, locale, title }) {
  const markdown = await readFile(source, 'utf8');
  const description = taglineDescription(markdown);
  if (!description) throw new Error(`Tagline paragraph not found in ${source}`);
  const attachmentUrls = Array.from(new Set(
    markdown.match(/https:\/\/github\.com\/user-attachments\/assets\/[a-z0-9-]+/gi) || [],
  ));

  const response = await fetch('https://api.github.com/markdown', {
    method: 'POST',
    headers: {
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: JSON.stringify({
      text: markdown,
      mode: 'gfm',
      context: repository,
    }),
  });

  if (!response.ok) {
    throw new Error(`GitHub Markdown API returned ${response.status}: ${await response.text()}`);
  }

  let pageHtml = addHeadingIds(await response.text());

  for (const other of pages) {
    pageHtml = pageHtml.replaceAll(`href="${other.source}"`, `href="${pagesBaseUrl}${other.path}"`);
  }

  pageHtml = pageHtml
    .replaceAll('<br>\n', '\n')
    .replaceAll(
      '<table role="table">',
      '<table role="table" style="width:100%;table-layout:fixed">',
    )
    .replace(
      /href="(?![a-z][a-z0-9+.-]*:|#|\/)([^"]+)"/gi,
      `href="https://github.com/${repository}/blob/${branch}/$1"`,
    )
    .replace(
      /src="(?![a-z][a-z0-9+.-]*:|\/)([^"]+)"/gi,
      `src="https://raw.githubusercontent.com/${repository}/${branch}/$1"`,
    );

  for (const attachmentUrl of attachmentUrls) {
    const id = attachmentUrl.slice(attachmentUrl.lastIndexOf('/') + 1);
    const matches = Array.from(new Set(
      Array.from(
        pageHtml.matchAll(new RegExp(`https://private-user-images\\.githubusercontent\\.com/[^"\\s<]*${id}[^"\\s<]*`, 'gi')),
        (match) => match[0],
      ),
    ));

    if (matches.length === 0) {
      throw new Error(`Rendered screenshot URL not found for ${id}`);
    }

    let publishedUrl = publishedScreenshots.get(id);
    if (!publishedUrl) {
      const downloadUrl = matches[0].replaceAll('&amp;', '&');
      const imageResponse = await fetch(downloadUrl);
      if (!imageResponse.ok) {
        throw new Error(`Screenshot download returned ${imageResponse.status} for ${id}`);
      }

      const extension = downloadUrl.match(new RegExp(`${id}\\.([a-z0-9]+)(?:\\?|&|$)`, 'i'))?.[1] || 'png';
      const relativePath = `screenshots/${screenshotNames.get(id) || id}.${extension}`;
      publishedUrl = `${pagesBaseUrl}${relativePath}`;
      await writeFile(`${outputDirectory}/${relativePath}`, Buffer.from(await imageResponse.arrayBuffer()));
      publishedScreenshots.set(id, publishedUrl);
    }

    for (const renderedUrl of matches) {
      pageHtml = pageHtml.replaceAll(renderedUrl, publishedUrl);
    }
  }

  const pageUrl = `${pagesBaseUrl}${path}`;
  const previewImageUrl = Array.from(publishedScreenshots.values())
    .find((url) => url.includes(`/screenshots/${previewImage}.`));
  if (!previewImageUrl) throw new Error(`Preview screenshot "${previewImage}" not published`);
  const alternateLocales = pages
    .filter((other) => other.locale !== locale)
    .map((other) => `  <meta property="og:locale:alternate" content="${other.locale}">`)
    .join('\n');
  const structuredData = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'SoftwareApplication',
    name: 'webOS IPTV Player',
    description,
    url: pageUrl,
    inLanguage: lang,
    image: previewImageUrl,
    screenshot: previewImageUrl,
    applicationCategory: 'MultimediaApplication',
    operatingSystem: 'LG webOS 4+',
    softwareVersion: version,
    license: `https://spdx.org/licenses/${license}`,
    downloadUrl: `https://github.com/${repository}/releases/latest`,
    offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
  }).replaceAll('<', '\\u003c');

  const pageDocument = `<!doctype html>
<html lang="${lang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeAttribute(title)}</title>
  <meta name="description" content="${escapeAttribute(description)}">
  <link rel="icon" type="image/svg+xml" href="${pagesBaseUrl}favicon.svg">
  <link rel="apple-touch-icon" href="${pagesBaseUrl}apple-touch-icon.png">
  <link rel="canonical" href="${pageUrl}">
${alternateLinks}
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="webOS IPTV Player">
  <meta property="og:title" content="${escapeAttribute(title)}">
  <meta property="og:description" content="${escapeAttribute(description)}">
  <meta property="og:url" content="${pageUrl}">
  <meta property="og:image" content="${previewImageUrl}">
  <meta property="og:locale" content="${locale}">
${alternateLocales}
  <meta name="twitter:card" content="summary_large_image">
  <script type="application/ld+json">${structuredData}</script>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      color: #1f2328;
      background: #fff;
      font: 16px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    main {
      width: 100%;
      max-width: 1056px;
      margin: 0 auto;
      padding: 32px 24px;
    }
    h1, h2 {
      padding-bottom: .3em;
      border-bottom: 1px solid #d0d7de;
    }
    a { color: #0969da; }
    code, pre, kbd, samp {
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
      font-size: 85%;
    }
    pre {
      max-width: 100%;
      padding: 16px;
      overflow-x: auto;
      line-height: 1.45;
      background: #f6f8fa;
      border-radius: 6px;
    }
    code {
      padding: .2em .4em;
      background: #eff1f3;
      border-radius: 6px;
    }
    pre code {
      padding: 0;
      font-size: 100%;
      background: transparent;
    }
    markdown-accessiblity-table {
      display: block;
      max-width: 100%;
      overflow-x: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
    }
    th, td {
      padding: 6px 13px;
      border: 1px solid #d0d7de;
    }
    tr:nth-child(2n) { background: #f6f8fa; }
    @media (max-width: 600px) {
      main { padding: 20px 16px; }
    }
  </style>
</head>
<body>
  <main>
${pageHtml}
  </main>
</body>
</html>
`;

  await mkdir(`${outputDirectory}/${path}`, { recursive: true });
  await writeFile(`${outputDirectory}/${path}index.html`, pageDocument);
}
