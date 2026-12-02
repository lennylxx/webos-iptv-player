// The setup token: from the QR code's URL, the pairing code's exchange, or
// this browser's last pairing. Kept out of the address bar, so a bookmark or
// screenshot of the page never carries it.
const TOKEN_KEY = 'iptv_setup_token';

function stored(): string {
  try {
    return window.localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

function store(value: string): void {
  try {
    if (value) window.localStorage.setItem(TOKEN_KEY, value);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Private browsing: the page stays paired until it closes.
  }
}

function tokenFromAddress(): string {
  const params = new URLSearchParams(window.location.search);
  const value = params.get('token') || '';
  if (!value) return '';
  params.delete('token');
  const search = params.toString();
  try {
    window.history.replaceState(window.history.state, '',
      window.location.pathname + (search ? `?${search}` : '') + window.location.hash);
  } catch {
    // The token just stays in the address bar.
  }
  return value;
}

// A QR token replaces the saved one, which stays at hand in case the QR's
// is an old one the TV no longer accepts.
let previous = stored();
let token = tokenFromAddress();
if (token) store(token);
else token = previous;

let onRejected: () => void = () => {};
let onReplaced: () => void = () => {};

export function setupToken(): string {
  return token;
}

export function setSetupToken(value: string): void {
  token = value;
  store(value);
}

export function onTokenRejected(listener: () => void): void {
  onRejected = listener;
}

export function onTokenReplaced(listener: () => void): void {
  onReplaced = listener;
}

// The TV refused `rejected`, as after it reset pairing. Another tab may have
// paired since, or the QR may have carried an old token: switch to the newer
// one, else pair again.
export function rejectSetupToken(rejected: string): void {
  if (!rejected || rejected !== token) return;
  const saved = stored();
  const other = saved && saved !== rejected ? saved
    : previous && previous !== rejected ? previous : '';
  previous = '';
  if (other) {
    setSetupToken(other);
    onReplaced();
    return;
  }
  setSetupToken('');
  onRejected();
}

export function authenticatedUrl(path: string): string {
  return `${path}${path.indexOf('?') >= 0 ? '&' : '?'}token=${encodeURIComponent(token)}`;
}
