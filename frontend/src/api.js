// The error a failed call throws: the server's message, plus `status`, the contract's error `code`
// (e.g. sign_in_required, invalid_code) and, on 429, `retryAfter` in seconds, so the UI can react to each.
function apiError(response, data) {
  const err = new Error(data?.message || data?.error || `Request failed (${response.status})`)
  err.status = response.status
  err.code = data?.error
  const retryAfter = Number(response.headers.get('Retry-After'))
  if (retryAfter > 0) err.retryAfter = retryAfter
  return err
}

async function request(path, options = {}) {
  const response = await fetch(path, options)
  const data = await response.json().catch(() => null)

  if (!response.ok) {
    throw apiError(response, data)
  }

  return data
}

// Passwordless sign-in (#77, contracts/openapi/auth.yaml). The gateway keeps the session in an HttpOnly cookie
// on this origin, so the browser sends it with every call in this file and the page never sees a token or a
// password. Once signed in, the waiting room and the gateway use the session's user, not a typed-in userId.

// Email a 6-digit sign-in code. Resolves { sent, expiresInSeconds }. err.code 'rate_limited' (with
// err.retryAfter) means wait before asking again.
export function requestLoginCode(email) {
  return request('/auth/code', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  })
}

// Trade the emailed code for a session. Resolves { userId, email }. err.code 'invalid_code' means wrong or
// expired; 'too_many_attempts' means that code is burned and the user must ask for a new one.
export function verifyLoginCode(email, code) {
  return request('/auth/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code }),
  })
}

// Who is signed in: { userId, email }, or null when nobody is.
export async function getMe() {
  try {
    return await request('/auth/me')
  } catch (err) {
    if (err.status === 401) return null
    throw err
  }
}

// Sign out (the gateway clears the cookie).
export function logout() {
  return request('/auth/logout', { method: 'POST' })
}

// The signed-in user's bookings, newest first (#168): { bookings: [{ holdId, status, createdAt, event: { id, name,
// venue, startsAt }, quantity, tickets: [{ ticketId, seat, section, tier }], amountCents }] }. 401 when signed out.
export function getMyBookings(limit = 50) {
  return request(`/bookings?limit=${encodeURIComponent(limit)}`, { cache: 'no-store' })
}

// Fetch events from the Query service.
export function getEvents() {
  return request('/events')
}

// Admin only (#169): create an event with general-admission seats. Resolves { id, name, venue, startsAt,
// priceCents, seats, listed }; listed is false if the events list did not refresh. 403 for non-admins.
export function createEvent(event) {
  return request('/admin/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event),
  })
}

// Live seat counts for one event: { eventId, available, held, sold }. 404 until the read model has the event.
export function getAvailability(eventId) {
  return request(`/events/${encodeURIComponent(eventId)}/availability`)
}

const JOIN_RETRY_DELAYS_MS = [300, 1000, 2000]

// Join the real ingress waiting room. When signed in, ingress uses the session's user and ignores userId.
// Join is idempotent per (event, user): a retry returns the same queue token and place in line. So if an ingress
// replica dies mid-request and the proxy answers 502/503/504 (or the connection drops), try again a few times
// instead of showing an error. Drill D1 (drills/d1) measured this: about 1 join in 2000 needed it.
export async function joinQueue(eventId, userId) {
  const options = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ eventId, userId }),
  }

  for (let attempt = 0; ; attempt++) {
    let response
    try {
      response = await fetch('/queue/join', options)
    } catch (err) {
      if (attempt >= JOIN_RETRY_DELAYS_MS.length) throw err
    }
    if (response && ![502, 503, 504].includes(response.status)) {
      const data = await response.json().catch(() => null)
      if (!response.ok) {
        throw apiError(response, data)
      }
      return data
    }
    if (attempt >= JOIN_RETRY_DELAYS_MS.length) {
      throw new Error(`Request failed (${response.status})`)
    }
    await new Promise((resolve) => setTimeout(resolve, JOIN_RETRY_DELAYS_MS[attempt]))
  }
}

// Poll the current queue position and ETA.
export function getQueueStatus(queueToken) {
  return request(`/queue/status?token=${encodeURIComponent(queueToken)}`)
}

// Open a live SSE connection for queue updates.
export function streamQueueStatus(queueToken) {
  return new EventSource(
    `/queue/stream?token=${encodeURIComponent(queueToken)}`
  )
}

// Reserve tickets through the Gateway using the admission token.
export function reserveTickets(admissionToken, eventId, userId, quantity, idempotencyKey) {
  return request('/bookings/reserve', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${admissionToken}`,
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ eventId, userId, quantity }),
  })
}

// Start asynchronous payment for an existing hold.
export function payForBooking(holdId, paymentMethod, idempotencyKey) {
  return request(`/bookings/${encodeURIComponent(holdId)}/pay`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify({ paymentMethod }),
  })
}

// Check the current booking status.
export function getBookingStatus(holdId) {
  return request(`/bookings/${encodeURIComponent(holdId)}`)
}
