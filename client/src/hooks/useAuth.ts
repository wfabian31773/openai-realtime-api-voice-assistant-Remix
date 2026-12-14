import { useQuery } from '@tanstack/react-query'
import apiClient from '@/lib/apiClient'
import { isSignedOutError } from '@/lib/authStatus'

export interface User {
  id: string
  email: string
  firstName: string
  lastName: string
  profileImageUrl?: string
  role: string
}

async function fetchCurrentUser(): Promise<User | null> {
  try {
    const { data } = await apiClient.get<User>('/auth/user')
    return data
  } catch (error) {
    if (isSignedOutError(error)) return null
    throw error
  }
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
