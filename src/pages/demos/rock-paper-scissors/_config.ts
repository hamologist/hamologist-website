// The page imports this while it is being built, so a missing or unsafe setting
// fails the build instead of shipping a page that can't reach its backend.
function resolveApiUrl(): string {
  const configured: string = (import.meta.env.PUBLIC_RPS_API_URL ?? '').trim().replace(/\/+$/, '');

  if (import.meta.env.DEV) {
    return configured || 'http://localhost:8080';
  }
  if (!configured) {
    throw new Error(
      'PUBLIC_RPS_API_URL is not set. Set it to the base URL of the rps-backend server, ' +
      'such as https://rps.example.com, before building the site.',
    );
  }
  if (!configured.startsWith('https://')) {
    throw new Error(`PUBLIC_RPS_API_URL must be an https:// address in production, but it is "${configured}".`);
  }
  return configured;
}

export const API_URL = resolveApiUrl();
export const WS_URL = `${API_URL.replace(/^http/, 'ws')}/ws`;
