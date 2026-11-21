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

// Join the real ingress waiting room.
export function joinQueue(eventId, userId) {
  return request('/queue/join', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ eventId, userId }),
  })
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
