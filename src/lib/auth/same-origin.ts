export function sameRequestOrigin(request: Request): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const origin = request.headers.get('origin');
  if (!origin) return true; // Authenticated non-browser API clients still use the same RPC checks.
  try {
    const internal = new URL(request.url);
    // Next can normalise the internal URL to localhost. Host retains the actual
    // browser-facing authority. Do not trust a caller's forwarded-host override.
    const external = new URL(`${internal.protocol}//${request.headers.get('host') || internal.host}`);
    const supplied = new URL(origin);
    return !external.username && !external.password && external.pathname === '/' && !external.search && !external.hash
      && !supplied.username && !supplied.password && supplied.pathname === '/'
      && !supplied.search && !supplied.hash && supplied.origin === external.origin;
  } catch {
    return false;
  }
}
