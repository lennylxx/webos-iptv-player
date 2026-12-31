import type { Tx3gRun, Tx3gStyle } from '../../shared/inspection';

export function escapeCueText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function styled(text: string, style: Tx3gStyle | undefined, baseSize: number): string {
  let result = escapeCueText(text);
  if (!style || !text) return result;
  if (style.face & 4) result = `<u>${result}</u>`;
  if (style.face & 2) result = `<i>${result}</i>`;
  if (style.face & 1) result = `<b>${result}</b>`;
  const scale = baseSize && style.size ? Math.round(style.size * 100 / baseSize) : 100;
  const color = ('00000000' + (style.rgba >>> 0).toString(16)).slice(-8);
  if (color === 'ffffffff' && scale === 100) return result;
  return `<c.tx-${color}-${Math.max(70, Math.min(200, scale))}>${result}</c>`;
}

export function tx3gText(text: string, base?: Tx3gStyle, runs?: Tx3gRun[]): string {
  const size = base?.size ?? 0;
  if (!runs?.length) return styled(text.replace(/\r\n?/g, '\n'), base, size);
  // Character offsets exclude the BOM and count a surrogate pair once.
  const chars = Array.from(text);
  // Keep both source indices even when a style boundary splits CRLF.
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] === '\r') chars[i] = chars[i + 1] === '\n' ? '' : '\n';
  }
  let at = 0;
  let out = '';
  for (const run of runs) {
    if (run.from < at || run.to <= run.from || run.to > chars.length) continue;
    out += styled(chars.slice(at, run.from).join(''), base, size);
    out += styled(chars.slice(run.from, run.to).join(''), run, size);
    at = run.to;
  }
  return out + styled(chars.slice(at).join(''), base, size);
}

// Only numeric colors and bounded sizes enter CSS, never file-supplied CSS or fonts.
export class Tx3gStyles {
  constructor(private onLimit?: () => void) {}

  private rules = new Map<string, string>();
  private sheet?: HTMLStyleElement;

  add(text: string): void {
    if (text.indexOf('<c.tx-') < 0 || typeof document === 'undefined') return;
    const pattern = /<c\.(tx-([a-f0-9]{8})-(\d{2,3}))>/g;
    const before = this.rules.size;
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      const [, name, hex, scale] = match;
      if (this.rules.has(name) || +scale < 70 || +scale > 200) continue;
      if (this.rules.size >= 128) {
        this.onLimit?.();
        break;
      }
      const rgba = parseInt(hex, 16);
      const color = `rgba(${rgba >>> 24},${(rgba >>> 16) & 255},${(rgba >>> 8) & 255},${(rgba & 255) / 255})`;
      this.rules.set(name, `#video-player::cue(.${name}){color:${color};font-size:${scale}%}`);
    }
    if (this.rules.size === before) return;
    if (!this.sheet) this.sheet = document.head.appendChild(document.createElement('style'));
    this.sheet.textContent = Array.from(this.rules.values()).join('\n');
  }

  clear(): void {
    this.sheet?.remove();
    this.sheet = undefined;
    this.rules.clear();
  }
}
