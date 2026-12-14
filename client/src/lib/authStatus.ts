/**
 * Only the server saying "not signed in" (401, or 404 for a deleted user)
 * signs you out. A blip (server restarting after a publish, a timeout, a 5xx)
 * throws instead, so React Query keeps the user it already had and retries:
 * before this, any blip turned the user into null, the app jumped to
 * /welcome, and the next good answer bounced it to the home screen.
 */
export function isSignedOutError(error: unknown): boolean {
  const status = (error as { response?: { status?: number } })?.response?.status
  return status === 401 || status === 403 || status === 404
}
