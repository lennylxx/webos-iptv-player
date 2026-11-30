// The LAN server's paths, used by the server and the TV app.

export const ROUTES = {
  info: '/info',
  pair: '/pair',
  setupState: '/setup-state',
  setupActions: '/setup-actions',
  uploads: '/uploads',
} as const;

export function setupActionPath(id: number): string {
  return ROUTES.setupActions + '/' + encodeURIComponent(String(id));
}
