import { html } from '../utils/dom';
import { hasRing, ringReadyToSlide } from './focus-ring';

export function rowFocusLayer(bandClass: string) {
  return html`<div class="row-focus-layer" data-key="focus-layer" data-morph-preserve
    aria-hidden="true"><i class="row-focus-band ${bandClass}"></i></div>`;
}

interface BandPosition {
  row: HTMLElement;
  key: string | undefined;
  top: number;
  height: number | undefined;
}
const positions = new WeakMap<HTMLElement, BandPosition>();

export function positionRowRing(row: HTMLElement, maxSlide: number | 'adjacent'): void {
  const layer = row.parentElement?.lastElementChild;
  if (!layer?.classList.contains('row-focus-layer')) return;
  const band = layer.firstElementChild as HTMLElement;
  // Virtual rows already carry their content offset.
  const top = row.style.top ? parseFloat(row.style.top) : row.offsetTop;
  // Flow rows can vary in height; virtual rows have a fixed size and need no layout read.
  const height = maxSlide === 'adjacent' || !row.style.top ? row.offsetHeight : undefined;
  if (maxSlide === 'adjacent' && band.style.height !== `${height}px`) {
    band.style.height = `${height}px`;
  }
  const previous = positions.get(band);
  // A virtual row's navigation key can change when a playlist is reordered.
  const key = row.dataset.channelKey ?? row.dataset.key;
  if (previous?.row === row && previous.key === key && previous.top === top
    && previous.height === height && hasRing(row)) return;
  positions.set(band, { row, key, top, height });
  const slide = previous && previous.row.parentElement === row.parentElement && ringReadyToSlide(previous.row)
    && previous.height === height
    && previous.key !== key && previous.row.dataset.key !== row.dataset.key
    && (maxSlide === 'adjacent'
      ? previous.row === row.previousElementSibling || previous.row === row.nextElementSibling
      : Math.abs(top - previous.top) <= maxSlide);
  if (!slide) band.style.transitionProperty = 'opacity';
  band.style.transform = `translate3d(0, ${top}px, 0)`;
  if (!slide) {
    // Commit the jump with a style read, without requesting the resolved transform.
    void getComputedStyle(band).opacity;
    band.style.transitionProperty = '';
  }
}
