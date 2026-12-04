// Horizontal scroll offsets that mean the same in either text direction.
// For right-to-left overflow, engines disagree on scrollLeft: Chromium before
// 85 counts down from the far end to 0, later Chromium counts from 0 down
// into negatives, and old Edge counts up from 0 at the start.
import { isRtlLayout } from '../i18n/direction';

type RtlScrollModel = 'default' | 'negative' | 'reverse';

let model: RtlScrollModel | null = null;

function rtlScrollModel(): RtlScrollModel {
  if (model) return model;
  const outer = document.createElement('div');
  outer.setAttribute('dir', 'rtl');
  outer.style.cssText = 'position:absolute;top:-9999px;width:4px;height:1px;overflow:scroll;visibility:hidden;';
  const inner = document.createElement('div');
  inner.style.cssText = 'width:8px;height:1px;';
  outer.appendChild(inner);
  (document.body || document.documentElement).appendChild(outer);
  if (outer.scrollLeft > 0) {
    model = 'default';
  } else {
    outer.scrollLeft = 1;
    model = outer.scrollLeft === 0 ? 'negative' : 'reverse';
  }
  outer.parentNode?.removeChild(outer);
  return model;
}

function maxScroll(el: Element): number {
  return Math.max(0, el.scrollWidth - el.clientWidth);
}

// How far the content is scrolled from its left edge: 0 shows the leftmost
// content, the maximum the rightmost, as scrollLeft does left to right.
export function getScrollX(el: Element): number {
  if (!isRtlLayout()) return el.scrollLeft;
  switch (rtlScrollModel()) {
    case 'negative': return el.scrollLeft + maxScroll(el);
    case 'reverse': return maxScroll(el) - el.scrollLeft;
    default: return el.scrollLeft;
  }
}

export function setScrollX(el: Element, x: number): void {
  if (!isRtlLayout()) {
    el.scrollLeft = x;
    return;
  }
  switch (rtlScrollModel()) {
    case 'negative': el.scrollLeft = x - maxScroll(el); break;
    case 'reverse': el.scrollLeft = maxScroll(el) - x; break;
    default: el.scrollLeft = x;
  }
}

// How far the content is scrolled from where it starts in reading order: the
// right edge in a right-to-left layout.
export function getScrollStart(el: Element): number {
  return isRtlLayout() ? maxScroll(el) - getScrollX(el) : getScrollX(el);
}

export function setScrollStart(el: Element, offset: number): void {
  setScrollX(el, isRtlLayout() ? maxScroll(el) - offset : offset);
}
