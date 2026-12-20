import { CONFIG } from '../config';
import { posterThumbnailUrl } from '../utils/artwork';
import { html, type Safe } from '../utils/dom';

export class PosterTiles {
  private readonly failed = new Set<string>();

  constructor(container: HTMLElement, onFallback?: (poster: string) => void) {
    container.addEventListener('error', event => {
      const img = event.target;
      if (!(img instanceof HTMLImageElement) || !img.classList.contains('catalog-poster')
        || !img.closest('.catalog-poster-wrap')) return;
      const original = img.dataset.posterOriginal;
      if (!original) {
        img.style.display = 'none';
        return;
      }
      img.removeAttribute('data-poster-original');
      img.src = original;
      this.failed.add(original);
      if (this.failed.size > CONFIG.XTREAM.ART_CACHE_MAX_ITEMS) {
        // A re-render must not switch a mounted original back to a failed thumbnail.
        const tiles = container.querySelectorAll('.catalog-poster-wrap img.catalog-poster');
        const mounted = new Set(Array.from(tiles, tile => tile.getAttribute('src')));
        this.failed.forEach(url => {
          if (this.failed.size > CONFIG.XTREAM.ART_CACHE_MAX_ITEMS && !mounted.has(url)) {
            this.failed.delete(url);
          }
        });
      }
      onFallback?.(original);
    }, true);
  }

  url(poster: string): string {
    return this.failed.has(poster) ? poster : posterThumbnailUrl(poster);
  }

  cell(name: string, poster: string, kind: 'poster' | 'logo' = 'poster'): Safe {
    if (!poster) return html`<div class="catalog-poster catalog-poster-empty">${name.charAt(0)}</div>`;
    const src = kind === 'logo' ? poster : this.url(poster);
    const fallback = src === poster ? '' : html` data-poster-original="${poster}"`;
    return html`<img class="catalog-poster" src="${src}" alt="" loading="lazy"${fallback}>`;
  }
}
