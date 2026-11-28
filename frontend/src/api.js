async function request(path, options = {}) {
  const response = await fetch(path, options)
  const data = await response.json().catch(() => null)

  if (!response.ok) {
    throw new Error(
      data?.message || data?.error || `Request failed (${response.status})`
    )
  }

  return data
}

// Fetch events from the Query service.
export function getEvents() {
  return request('/events')
}

const JOIN_RETRY_DELAYS_MS = [300, 1000, 2000]

// Join the real ingress waiting room.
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
        throw new Error(data?.message || data?.error || `Request failed (${response.status})`)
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
