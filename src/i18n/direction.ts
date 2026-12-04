// The document direction, and for a right-to-left language the mirrored
// stylesheets the build writes to css-rtl/ (scripts/css-transforms.mjs).
//
// In a right-to-left layout the remote's Left and Right act in reading order:
// KeyHandler turns a press into "left" (toward the start, on the right) or
// "right" (toward the end), so index-based navigation mirrors on its own.
// Geometric code, and surfaces that stay left to right (the player's seek
// bar, the guide's timeline), turn them back with flipForRtl().

const LTR_DIR = 'css/';
const RTL_DIR = 'css-rtl/';

let rtl = false;

export function isRtlLayout(): boolean {
  return rtl;
}

// Swaps Left and Right in a right-to-left layout; the swap is its own inverse.
export function flipForRtl<T extends string>(direction: T): T {
  if (!rtl) return direction;
  if (direction === 'left') return 'right' as T;
  if (direction === 'right') return 'left' as T;
  return direction;
}

// A pointer's distance from the edge reading starts at: the left edge, or the
// right edge right to left, where the channel sidebar opens.
export function readingX(clientX: number, width = window.innerWidth): number {
  return rtl ? width - clientX : clientX;
}

export function applyDirection(next: boolean): void {
  rtl = next;
  const root = document.documentElement;
  root.dir = next ? 'rtl' : 'ltr';
  const links = document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]');
  for (let i = 0; i < links.length; i++) swapStylesheet(links[i], next);
}

function swapStylesheet(link: HTMLLinkElement, toRtl: boolean): void {
  const href = link.getAttribute('href') || '';
  const from = toRtl ? LTR_DIR : RTL_DIR;
  if (href.indexOf(from) !== 0) return;
  // The new sheet loads beside the old one, so a live language switch never
  // shows the page unstyled.
  const next = link.cloneNode() as HTMLLinkElement;
  next.setAttribute('href', (toRtl ? RTL_DIR : LTR_DIR) + href.slice(from.length));
  next.addEventListener('load', () => removeNode(link));
  next.addEventListener('error', () => removeNode(next));
  link.parentNode?.insertBefore(next, link.nextSibling);
}

function removeNode(node: Node): void {
  if (node.parentNode) node.parentNode.removeChild(node);
}
