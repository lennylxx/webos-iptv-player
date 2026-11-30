// The setup token: from the QR code's URL, or the pairing code's exchange.
let token = new URLSearchParams(window.location.search).get('token') || '';

export function setupToken(): string {
  return token;
}

export function setSetupToken(value: string): void {
  token = value;
}

export function authenticatedUrl(path: string): string {
  return `${path}${path.indexOf('?') >= 0 ? '&' : '?'}token=${encodeURIComponent(token)}`;
}
