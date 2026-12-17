import { describe, it, expect } from 'vitest'
import { isSignedOutError } from './authStatus'

describe('a server blip never signs Wayne out (the Observatory bounce to home, 2026-12-14)', () => {
  it('signs out only when the server says so', () => {
    for (const status of [401, 403, 404]) expect(isSignedOutError({ response: { status } })).toBe(true)
  })
  it('keeps the user through restarts, timeouts and 5xx', () => {
    for (const e of [{ response: { status: 500 } }, { response: { status: 502 } }, { response: { status: 503 } }, new Error('Network Error'), { code: 'ECONNABORTED' }])
      expect(isSignedOutError(e)).toBe(false)
  })
})
