const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
};

export function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity, name) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X'
        ? parseInt(name.slice(2), 16)
        : parseInt(name.slice(1), 10);
      return String.fromCodePoint(code);
    }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
}

export function escapeAttribute(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

// The README's first paragraph under its <h1> doubles as the page description.
export function taglineDescription(markdown) {
  const tagline = markdown.match(/<h1>[^<]*<\/h1>\s*<p>([\s\S]*?)<\/p>/)?.[1];
  if (!tagline) return null;
  return decodeEntities(tagline.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
}

// The Markdown API omits heading ids (github.com adds them client-side), so
// in-page links such as the README's version badge need them added here,
// slugged the way github.com does.
export function addHeadingIds(html) {
  const used = new Map();
  return html.replace(/<h([1-6])((?:\s[^>]*)?)>([\s\S]*?)<\/h\1>/gi, (heading, level, attributes, content) => {
    if (/\sid=/i.test(attributes)) return heading;
    const base = decodeEntities(content.replace(/<[^>]+>/g, ''))
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '')
      .replace(/ /g, '-');
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    const id = count ? `${base}-${count}` : base;
    return `<h${level} id="${escapeAttribute(id)}"${attributes}>${content}</h${level}>`;
  });
}
