import { useEffect, useState } from 'react'

// Small display helpers shared by the screens (#131). Display only: nothing here changes what the app sends.

// "M:SS" for a countdown, e.g. 95 -> "1:35".
export function formatClock(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return '--:--'
  const total = Math.max(0, Math.round(seconds))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

export function formatPrice(cents) {
  if (!Number.isFinite(cents)) return null
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(cents / 100)
}

export function formatEventDate(iso) {
  const date = iso ? new Date(iso) : null
  if (!date || Number.isNaN(date.getTime())) return null
  return {
    month: date.toLocaleString(undefined, { month: 'short' }).toUpperCase(),
    day: date.getDate(),
    full: date.toLocaleString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }),
  }
}

// Expiry (ms since epoch) of a JWT such as the admission token, read from its `exp` claim without verifying it.
// Only used to show a countdown; the gateway still decides whether the token is valid.
export function tokenExpiry(token) {
  try {
    const payload = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    const { exp } = JSON.parse(atob(payload))
    return Number.isFinite(exp) ? exp * 1000 : null
  } catch {
    return null
  }
}

// Seconds left until `targetMs`, ticking once a second. null when there is no target.
export function useCountdown(targetMs) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!targetMs) return undefined
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [targetMs])

  if (!targetMs) return null
  return Math.max(0, Math.round((targetMs - now) / 1000))
}
