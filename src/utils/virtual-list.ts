export interface VirtualListOptions {
  itemSize?: number;
  overscan: number;
  fallbackViewportSize: number;
}

export interface VirtualRange {
  start: number;
  end: number;
}

export class VirtualList {
  private offset = 0;
  private leading = 0;
  private readonly itemSize: number | null;
  private sizes = new Float64Array(0);
  private offsets = new Float64Array(1);
  private readonly overscan: number;
  readonly fallbackViewportSize: number;

  constructor(options: VirtualListOptions) {
    if (options.itemSize !== undefined && options.itemSize <= 0) {
      throw new RangeError('itemSize must be greater than zero');
    }
    if (options.overscan < 0) throw new RangeError('overscan must not be negative');
    if (options.fallbackViewportSize <= 0) {
      throw new RangeError('fallbackViewportSize must be greater than zero');
    }
    this.itemSize = options.itemSize ?? null;
    this.overscan = options.overscan;
    this.fallbackViewportSize = options.fallbackViewportSize;
  }

  get scrollOffset(): number {
    return this.offset;
  }

  setScrollOffset(offset: number): void {
    this.offset = Math.max(0, offset);
  }

  // Height of the content rendered above item 0 inside the same scroll
  // container (a detail header, a grid title). Item offsets stay in list
  // coordinates while the scroll offset stays in container coordinates, so a
  // caller can hand the container's raw scrollTop straight to
  // setScrollOffset and write scrollOffset straight back.
  setLeadingSize(size: number): void {
    this.leading = Math.max(0, size);
  }

  // Where the viewport starts in list coordinates; negative while the leading
  // content is still (partly) on screen.
  private get viewStart(): number {
    return this.offset - this.leading;
  }

  setItemSizes(sizes: number[]): void {
    if (this.itemSize !== null) {
      throw new Error('setItemSizes is only available for variable-size lists');
    }
    this.sizes = new Float64Array(sizes.length);
    for (let index = 0; index < sizes.length; index++) {
      const size = sizes[index];
      if (size <= 0) throw new RangeError('item sizes must be greater than zero');
      this.sizes[index] = size;
    }
    this.rebuildOffsets();
  }

  updateItemSizes(updates: Array<{ index: number; size: number }>): boolean {
    if (this.itemSize !== null) {
      throw new Error('updateItemSizes is only available for variable-size lists');
    }
    let changedFrom = -1;
    for (const update of updates) {
      if (update.index < 0 || update.index >= this.sizes.length) continue;
      if (update.size <= 0) throw new RangeError('item sizes must be greater than zero');
      if (Math.abs(this.sizes[update.index] - update.size) < 0.1) continue;
      this.sizes[update.index] = update.size;
      if (changedFrom < 0 || update.index < changedFrom) changedFrom = update.index;
    }
    if (changedFrom >= 0) this.rebuildOffsets(changedFrom);
    return changedFrom >= 0;
  }

  getTotalSize(itemCount: number): number {
    if (this.itemSize !== null) return Math.max(0, itemCount) * this.itemSize;
    return this.offsets[Math.min(Math.max(0, itemCount), this.offsets.length - 1)];
  }

  getRange(itemCount: number, viewportSize = this.fallbackViewportSize): VirtualRange {
    if (this.itemSize === null) return this.getVariableRange(itemCount, viewportSize);
    const count = Math.max(0, itemCount);
    const visibleItems = Math.max(1, Math.ceil(viewportSize / this.itemSize));
    const requestedStart = Math.max(
      0,
      Math.floor(this.viewStart / this.itemSize) - this.overscan,
    );
    const start = Math.min(requestedStart, Math.max(0, count - visibleItems));
    const end = Math.min(count, start + visibleItems + this.overscan * 2);
    return { start, end };
  }

  /** The items any part of which shows in the viewport, without the overscan. */
  getVisibleRange(itemCount: number, viewportSize = this.fallbackViewportSize): VirtualRange {
    const count = this.itemSize === null
      ? Math.min(Math.max(0, itemCount), this.offsets.length - 1)
      : Math.max(0, itemCount);
    const top = Math.max(0, this.viewStart);
    const bottom = this.viewStart + viewportSize;
    if (count === 0 || bottom <= 0) return { start: 0, end: 0 };
    if (this.itemSize !== null) {
      const start = Math.min(count, Math.floor(top / this.itemSize));
      return { start, end: Math.min(count, Math.ceil(bottom / this.itemSize)) };
    }
    if (top >= this.offsets[count]) return { start: count, end: count };
    return { start: this.itemAtOffset(top, count), end: this.firstOffsetAtOrAfter(bottom, count) };
  }

  // Keep a spare row on each side so the next key still has a mounted target.
  coversViewport(range: VirtualRange, itemCount: number, viewportSize: number): boolean {
    const visible = this.getVisibleRange(itemCount, viewportSize);
    return range.start <= Math.max(0, visible.start - 1)
      && range.end >= Math.min(itemCount, visible.end + 1);
  }

  getItemOffset(index: number): number {
    if (this.itemSize !== null) return Math.max(0, index) * this.itemSize;
    return this.offsets[Math.min(Math.max(0, index), this.offsets.length - 1)];
  }

  // `margin` keeps that much room past the item, e.g. for a focus ring's glow.
  ensureVisible(index: number, viewportSize = this.fallbackViewportSize, margin = 0): boolean {
    if (index < 0) return false;
    const itemStart = this.getItemOffset(index);
    const itemEnd = this.itemSize !== null
      ? itemStart + this.itemSize
      : this.getItemOffset(index + 1);
    if (itemEnd <= itemStart) return false;
    // Compare in container coordinates so the leading content counts against
    // the viewport instead of leaving rows it covers inside the range.
    const start = this.leading + itemStart - margin;
    const end = this.leading + itemEnd + margin;
    let nextOffset = this.offset;
    // The first item brings the leading content back with it, if both fit.
    if (index === 0 && end <= viewportSize) {
      nextOffset = 0;
    } else if (start < nextOffset) {
      nextOffset = start;
    } else if (end > nextOffset + viewportSize) {
      nextOffset = end - viewportSize;
    }
    nextOffset = Math.max(0, nextOffset);
    if (nextOffset === this.offset) return false;
    this.offset = nextOffset;
    return true;
  }

  centerOn(index: number, viewportSize = this.fallbackViewportSize): void {
    const itemStart = this.getItemOffset(index);
    const itemEnd = this.itemSize !== null
      ? itemStart + this.itemSize
      : this.getItemOffset(index + 1);
    if (index < 0 || itemEnd <= itemStart) return;
    this.offset = Math.max(
      0,
      this.leading + itemStart - (viewportSize - (itemEnd - itemStart)) / 2,
    );
  }

  private getVariableRange(itemCount: number, viewportSize: number): VirtualRange {
    const count = Math.min(Math.max(0, itemCount), this.offsets.length - 1);
    if (count === 0) return { start: 0, end: 0 };

    const first = this.itemAtOffset(
      Math.min(Math.max(0, this.viewStart), this.offsets[count]),
      count,
    );
    const visibleEnd = this.firstOffsetAtOrAfter(this.viewStart + viewportSize, count);
    return {
      start: Math.max(0, first - this.overscan),
      end: Math.min(count, Math.max(first + 1, visibleEnd) + this.overscan),
    };
  }

  private itemAtOffset(offset: number, count: number): number {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.offsets[middle + 1] <= offset) low = middle + 1;
      else high = middle;
    }
    return Math.min(low, count - 1);
  }

  private firstOffsetAtOrAfter(offset: number, count: number): number {
    let low = 0;
    let high = count;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.offsets[middle] < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  // Offsets are a running sum, so a size change only invalidates the entries
  // after it — rebuilding in place from there keeps re-measurement allocation
  // free on very large lists.
  private rebuildOffsets(from = 0): void {
    let start = from;
    if (this.offsets.length !== this.sizes.length + 1) {
      this.offsets = new Float64Array(this.sizes.length + 1);
      start = 0;
    }
    for (let index = start; index < this.sizes.length; index++) {
      this.offsets[index + 1] = this.offsets[index] + this.sizes[index];
    }
  }
}
