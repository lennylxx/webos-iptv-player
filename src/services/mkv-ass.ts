import type { VttCue } from '../utils/webvtt';
import { splitAssText, reassemble } from './ass-translation';
import type { ProgressiveCueSource } from './vod-subtitles';
import type { AssSubtitles } from './ass-subtitles';
import { MAX_INSPECTION_CUES, MAX_INSPECTION_TEXT } from '../../shared/inspection';

const EVENTS = '\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
export type EmbeddedAssRenderer = Pick<AssSubtitles, 'showEmbedded' | 'hide'>;

// Matroska replaces Start/End with ReadOrder. Only Text may contain commas.
function packet(text: string) {
  const match = /^(\d+),(?:Marked=)?(-?\d+),((?:[^,\r\n]*,){2}(?:[ \t]*\d*[ \t]*,){3}[^,\r\n]*,)([^\r\n]*)$/i.exec(text);
  if (!match) return null;
  return { order: Number(match[1]), layer: match[2], fields: match[3], body: match[4] };
}

function timestamp(cs: number): string {
  const two = (n: number) => ('0' + Math.floor(n)).slice(-2);
  return `${Math.floor(cs / 360000)}:${two(cs / 6000 % 60)}:${two(cs / 100 % 60)}.${two(cs % 100)}`;
}

// A border and its fill may arrive in different blocks. Share only the
// model's words, never another layer's style, timing or override tags.
export class AssPacketTranslations {
  private recent = new Map<string, string>();
  private size = 0;

  private remember(key: string, value: string): void {
    this.recent.set(key, value);
    this.size += key.length + value.length;
    while (this.recent.size > MAX_INSPECTION_CUES || this.size > MAX_INSPECTION_TEXT) {
      const first = this.recent.keys().next().value!;
      this.size -= first.length + this.recent.get(first)!.length;
      this.recent.delete(first);
    }
  }

  prepare(cues: VttCue[], write: (index: number, text: string) => void) {
    const units: VttCue[] = [];
    const byText = new Map<string, number>();
    const layers: Array<Array<(text: string) => void>> = [];
    cues.forEach((cue, index) => {
      const event = packet(cue.text);
      if (!event) return;
      const split = splitAssText(event.body);
      if (!split) return;
      const prefix = cue.text.slice(0, cue.text.length - event.body.length);
      const apply = (text: string) => write(index, prefix + reassemble(split, text).text);
      const cached = this.recent.get(split.sent);
      if (cached !== undefined) return apply(cached);
      let unit = byText.get(split.sent);
      if (unit === undefined) {
        unit = units.length;
        byText.set(split.sent, unit);
        units.push({ start: cue.start, end: cue.end, text: split.sent });
        layers.push([]);
      }
      layers[unit].push(apply);
    });
    return {
      units,
      apply: (indices: number[], texts: string[]) => {
        indices.forEach((unit, i) => {
          this.remember(units[unit].text, texts[i]);
          layers[unit].forEach(update => update(texts[i]));
        });
      },
    };
  }
}

// assjs compiles a whole script. Coalesce arrivals and compile only the
// playback window, not every block retained for backward seeks.
export class MkvAssWindow {
  private timer?: ReturnType<typeof setTimeout>;
  private from = Infinity;
  private until = -Infinity;
  private previous = '';
  private included = new Set<VttCue>();

  constructor(private source: ProgressiveCueSource, private renderer: EmbeddedAssRenderer, private onInvalid?: () => void) {}

  advance(time: number): void {
    if (time >= this.from && time < this.until - 10) return;
    this.from = time - 5;
    this.until = time + 30;
    this.schedule();
  }

  update = (added: VttCue[], removed?: VttCue): void => {
    // A corrected end time can move an already compiled event out of range.
    if ((removed && this.included.has(removed))
      || added.some(cue => this.included.has(cue) || (cue.start < this.until && cue.end > this.from))) this.schedule();
  };

  private schedule(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.included.clear();
      const events: { order: number; line: string }[] = [];
      for (const cue of this.source.loaded) {
        if (cue.start >= this.until || cue.end <= this.from) continue;
        const event = packet(cue.text);
        if (!event) {
          this.onInvalid?.();
          continue;
        }
        this.included.add(cue);
        const start = Math.round(cue.start * 100);
        const end = Math.max(start + 1, Math.round(cue.end * 100));
        events.push({
          order: event.order,
          line: `Dialogue: ${event.layer},${timestamp(start)},${timestamp(end)},${event.fields}${event.body}`,
        });
      }
      const text = events.sort((a, b) => a.order - b.order).map(event => event.line).join('\n');
      if (this.previous === text) return;
      this.previous = text;
      if (text) void this.renderer.showEmbedded(this.source.assHeader + EVENTS + text);
      else this.renderer.hide();
    }, 50);
  }

  stop(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.renderer.hide();
  }
}
