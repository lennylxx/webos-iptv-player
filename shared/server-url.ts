// AI server addresses as typed on the TV or the phone page.

/**
 * The server URL to keep: with the http:// a remote-typed address usually
 * leaves out ("192.168.1.5:8080/v1"), cleaned like normalizeBaseUrl.
 */
export function completeServerUrl(url: string): string {
  const text = normalizeBaseUrl(url);
  if (!text || /^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return text;
  return `http://${text}`;
}

/** The base URL as entered, without trailing slashes or a pasted `/chat/completions`; nothing is added. */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/i, '').replace(/\/+$/, '');
}

/** scheme://host:port, the part a key must never leave without being re-entered. */
export function originOf(baseUrl: string): string {
  const match = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)/i.exec(completeServerUrl(baseUrl));
  return match ? match[1].toLowerCase() : baseUrl.trim().toLowerCase();
}
