export const EL = {
  Segment: 0x18538067,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackType: 0x83,
  CodecID: 0x86,
  DefaultDuration: 0x23e383,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  Colour: 0x55b0,
  TransferCharacteristics: 0x55ba,
};

export type Element = { id: number; start: number; end: number };

export function vintLength(first: number): number {
  for (let i = 0; i < 8; i++) {
    if (first & (0x80 >> i)) return i + 1;
  }
  return 0;
}

// Element IDs keep their marker bits, sizes don't. An unknown size, or one past
// the buffer, spans to `end`, so a truncated element still reads what is there.
export function readElement(b: Uint8Array, pos: number, end: number): (Element & { next: number }) | null {
  const idLen = vintLength(b[pos]);
  if (idLen === 0 || idLen > 4 || pos + idLen > end) return null;
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + b[pos + i];
  const p = pos + idLen;
  if (p >= end) return null;
  const sizeLen = vintLength(b[p]);
  if (sizeLen === 0 || p + sizeLen > end) return null;
  let size = b[p] & (0xff >> sizeLen);
  let unknown = size === (0xff >> sizeLen);
  for (let i = 1; i < sizeLen; i++) {
    size = size * 256 + b[p + i];
    if (b[p + i] !== 0xff) unknown = false;
  }
  const start = p + sizeLen;
  const declaredEnd = start + size;
  return { id, start, end: unknown ? end : Math.min(declaredEnd, end), next: unknown ? end : declaredEnd };
}

export function eachElement(b: Uint8Array, start: number, end: number, visit: (el: Element & { next: number }) => void): void {
  let pos = start;
  while (pos < end) {
    const el = readElement(b, pos, end);
    if (!el) break;
    visit(el);
    if (el.next <= pos) break;
    pos = el.next;
  }
}

export function readUint(b: Uint8Array, start: number, end: number): number {
  let v = 0;
  for (let o = start; o < end; o++) v = v * 256 + b[o];
  return v;
}

export function readAscii(b: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let o = start; o < end && b[o] !== 0; o++) s += String.fromCharCode(b[o]);
  return s;
}
