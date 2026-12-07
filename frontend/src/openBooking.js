import { getBookingStatus } from './api'

// The user's latest booking per event, kept in localStorage so it survives a refresh. On Join the app looks it up:
// a booking still open sends the user back to it instead of using up another turn. Booking stays the source of
// truth: the stored hold is only a pointer, and its status is always read again from the server.

const OPEN = ['HELD', 'PAYMENT_PENDING']
const storageKey = (userId, eventId) => `flashgate:booking:${userId}:${eventId}`

/** Remember the hold a reservation created ({ holdId, ticketIds, expiresAt }). */
export function rememberBooking(userId, eventId, hold) {
  try {
    localStorage.setItem(storageKey(userId, eventId), JSON.stringify({
      holdId: hold.holdId, ticketIds: hold.ticketIds, expiresAt: hold.expiresAt,
    }))
  } catch {
    // Private mode or storage full: the app still works, the user just isn't sent back to an open booking.
  }
}

/**
 * The user's booking for this event, with its current status from the server:
 * `{ open: true, hold, status }` while it is still HELD (and not past expiresAt) or PAYMENT_PENDING;
 * `{ open: false, finished: true }` once it ended (confirmed, released, expired); null if there is none or it
 * can't be read (then the user simply joins as usual).
 */
export async function findBooking(userId, eventId) {
  let hold
  try {
    hold = JSON.parse(localStorage.getItem(storageKey(userId, eventId)))
  } catch {
    return null
  }
  if (!hold?.holdId) return null

  let status
  try {
    ({ status } = await getBookingStatus(hold.holdId))
  } catch {
    return null
  }
  const pastHold = status === 'HELD' && hold.expiresAt && new Date(hold.expiresAt).getTime() <= Date.now()
  if (OPEN.includes(status) && !pastHold) return { open: true, hold, status }
  return { open: false, finished: true }
}
