/** API base URL. In dev, Vite proxies `/api` → backend. Override with VITE_DISPATCH_API_URL. */
export function getApiBase(): string {
  const env = import.meta.env.VITE_DISPATCH_API_URL as string | undefined;
  if (env) return env.replace(/\/$/, '');
  if (import.meta.env.DEV) return '/api';
  return 'http://localhost:8000';
}

/** Hidden default call script (override via VITE_DEFAULT_SCENARIO). */
export function getDefaultScenario(): string {
  const env = import.meta.env.VITE_DEFAULT_SCENARIO as string | undefined;
  return env || 'cardiac_arrest';
}

export function getWsUrl(): string {
  const base = getApiBase();
  if (base.startsWith('/')) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/ws/dispatch`;
  }
  const parsed = new URL(base);
  const scheme = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${parsed.host}/ws/dispatch`;
}
