import qrcode from 'qrcode-generator';

// The last code drawn: menus and Settings reopen on the same address, and
// encoding it again is slow on the TV. A few KB, so one entry is plenty.
let last: { text: string; url: string } | null = null;

/** A data URL image of a QR code for the given text. */
export function qrDataUrl(text: string): string {
  if (last && last.text === text) return last.url;
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  last = { text, url: qr.createDataURL(6, 4) };
  return last.url;
}
