/**
 * ONE REFRESH PER REFRESH TOKEN. When the access token expires, a page like
 * the Observatory fires several API calls at once, and each used to refresh
 * with the SAME refresh token. The issuer rotates refresh tokens, so the first
 * succeeded and the rest got invalid_grant, answered 401, and the Hub read one
 * of those as "signed out": it jumped to /welcome and, a moment later, back to
 * the home screen (Wayne 2026-12-14). Concurrent requests now share the first
 * refresh, and its result is kept briefly for stragglers.
 */
const refreshing = new Map<string, Promise<unknown>>();

export function sharedRefresh<T>(
  refreshToken: string,
  grant: (token: string) => Promise<T>,
  keepMs = 60_000,
): Promise<T> {
  const existing = refreshing.get(refreshToken) as Promise<T> | undefined;
  if (existing) return existing;
  const p = grant(refreshToken);
  refreshing.set(refreshToken, p);
  p.then(
    () => {
      const t = setTimeout(() => refreshing.delete(refreshToken), keepMs);
      (t as unknown as { unref?: () => void }).unref?.();
    },
    () => refreshing.delete(refreshToken),
  );
  return p;
}
