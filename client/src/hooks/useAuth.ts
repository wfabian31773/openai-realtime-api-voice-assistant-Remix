import { useQuery } from '@tanstack/react-query'
import apiClient from '@/lib/apiClient'
import { isSignedOutError } from '@/lib/authStatus'
import { reportClientEvent } from '@/lib/clientEvents'

export interface User {
  id: string
  email: string
  firstName: string
  lastName: string
  profileImageUrl?: string
  role: string
}

async function askServer(): Promise<User | null> {
  try {
    const { data } = await apiClient.get<User>('/auth/user')
    return data
  } catch (error) {
    if (isSignedOutError(error)) return null
    throw error
  }
}

/**
 * A single "not signed in" can be a sign-in refresh racing with another
 * request (2026-12-14). Ask once more after a short pause; only two answers
 * in a row sign you out. Each sign-out is logged (path and status only) so
 * a bounce that still happens can be traced.
 */
async function fetchCurrentUser(): Promise<User | null> {
  const first = await askServer()
  if (first) return first
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const second = await askServer()
  if (!second) reportClientEvent('signed_out', { path: window.location.pathname })
  return second
}

export function useAuth() {
  const { data: user, isLoading, error, refetch } = useQuery({
    queryKey: ['auth', 'user'],
    queryFn: fetchCurrentUser,
    // Retry blips (a signed-out answer is data, not an error, so never retried).
    retry: 3,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
  })

  return {
    user,
    isAuthenticated: !!user,
    isLoading,
    error,
    refetch,
  }
}
