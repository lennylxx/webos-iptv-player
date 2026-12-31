export interface MediaInfo {
  videoCodec: string;
  audioCodec: string;
  width: number;
  height: number;
  fps: number;
  hdr: string;
}

export function readAscii(b: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let o = start; o < end && b[o] !== 0; o++) s += String.fromCharCode(b[o]);
  return s;
}

// ITU-T H.273 (CICP) transfer-characteristics code → VIDEO-RANGE token for
// hdrLabel(). Shared by the MP4 (`colr`) and MKV (`Colour`) header parsers.
export function hdrFromTransfer(transfer: number): string {
  if (transfer === 16) return 'PQ'; // SMPTE ST 2084
  if (transfer === 18) return 'HLG'; // ARIB STD-B67
  return '';
}
