import { useEffect, useState } from 'react'
import { getAvailability, getQueueStatus, streamQueueStatus } from './api'

const SEATS_REFRESH_MS = 5000

function formatWait(seconds) {
  if (seconds == null) return 'Calculating...'

  const minutes = Math.ceil(seconds / 60)
  if (minutes < 1) return 'Less than a minute'
  return `${minutes} minute${minutes === 1 ? '' : 's'}`
}

// Short wait for the tab title, e.g. 90 -> "~1:30".
function formatShortWait(seconds) {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return null

  const total = Math.round(seconds)
  const minutes = Math.floor(total / 60)
  const rest = String(total % 60).padStart(2, '0')
  return `~${minutes}:${rest}`
}

// The browser tab shows the user's place in line, so they can wait in another tab and still see their turn come.
function queueTabTitle(status, baseTitle) {
  if (status?.state === 'ADMITTED') return `Your turn! ${baseTitle}`
  if (status?.state === 'EXPIRED') return `Queue expired · ${baseTitle}`
  if (status?.state !== 'WAITING' || status.position == null) return baseTitle

  const wait = formatShortWait(status.estimatedWaitSeconds)
  return wait
    ? `(#${status.position} · ${wait}) ${baseTitle}`
    : `(#${status.position}) ${baseTitle}`
}

function formatSeatsLeft(available) {
  if (available === 0) return 'Sold out right now. Seats from unpaid reservations may come back.'
  return `${available.toLocaleString()} seat${available === 1 ? '' : 's'} left`
}

export default function WaitingRoom({ queueToken, eventId, onLeave, onCheckout }) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [connection, setConnection] = useState('Connecting')
  const [seatsLeft, setSeatsLeft] = useState(null)

  const state = status?.state || 'CONNECTING'
  const waiting = state === 'WAITING' || state === 'CONNECTING'

  // Tab title: "(#42 · ~1:30) FlashGate", then "Your turn! FlashGate". Put the page's own title back on leaving.
  const tabTitle = queueTabTitle(status, 'FlashGate')
  useEffect(() => {
    const originalTitle = document.title
    return () => {
      document.title = originalTitle
    }
  }, [])
  useEffect(() => {
    document.title = tabTitle
  }, [tabTitle])

  // Live seats left for this event from the read model, refreshed like the event cards. Stops once the user is
  // admitted or expired. A missing count (404, read model not ready) just hides the line.
  useEffect(() => {
    if (!waiting) return undefined

    let active = true

    async function loadSeats() {
      try {
        const data = await getAvailability(eventId)
        if (active && Number.isSafeInteger(data?.available)) setSeatsLeft(data.available)
      } catch {
        if (active) setSeatsLeft(null)
      }
    }

    loadSeats()
    const timer = setInterval(loadSeats, SEATS_REFRESH_MS)

    return () => {
      active = false
      clearInterval(timer)
    }
  }, [eventId, waiting])

  useEffect(() => {
    let active = true
    let stream = null
    let pollTimer = null
    let finished = false

    function updateStatus(data) {
      if (!active || finished) return

      setStatus(data)
      setError('')

      if (data.state === 'ADMITTED' || data.state === 'EXPIRED') {
        finished = true
        stream?.close()
        clearInterval(pollTimer)
        pollTimer = null
        setConnection('Finished')
      }
    }

    async function pollStatus() {
      try {
        const data = await getQueueStatus(queueToken)
        updateStatus(data)
      } catch (err) {
        if (active) setError(err.message)
      }
    }

    function startPolling() {
      if (!active || finished || pollTimer) return
      setConnection('Polling')
      pollStatus()
      pollTimer = setInterval(pollStatus, 3000)
    }

    async function connect() {
      try {
        const initial = await getQueueStatus(queueToken)
        if (!active) return

        updateStatus(initial)
        if (initial.state !== 'WAITING') return

        stream = streamQueueStatus(queueToken)

        stream.onopen = () => {
          if (active) setConnection('Live')
        }

        stream.onmessage = (event) => {
          try {
            updateStatus(JSON.parse(event.data))
          } catch {
            if (active) setError('Invalid queue update received')
          }
        }

        stream.onerror = () => {
          stream?.close()
          startPolling()
        }
      } catch (err) {
        if (!active || finished) return
        setError(err.message)
        startPolling()
      }
    }

    connect()

    return () => {
      active = false
      stream?.close()
      clearInterval(pollTimer)
    }
  }, [queueToken])

  return (
    <section className="waiting-room" aria-live="polite">
      <p className="eyebrow">FLASHGATE WAITING ROOM</p>
      <h2>
        {state === 'ADMITTED'
          ? "You're admitted!"
          : state === 'EXPIRED'
            ? 'Your queue session expired'
            : "You're in the waiting room"}
      </h2>

      <p className="event-label">Event: {eventId}</p>

      {waiting && seatsLeft != null && (
        // aria-live off: the count refreshes every 5 s and should not be read out each time.
        <p
          className={seatsLeft === 0 ? 'seats-left seats-left-none' : 'seats-left'}
          aria-live="off"
        >
          {formatSeatsLeft(seatsLeft)}
        </p>
      )}

      {state === 'WAITING' && (
        <div className="queue-details">
          <div>
            <span className="detail-label">Your position</span>
            <strong>{status.position ?? '—'}</strong>
          </div>
          <div>
            <span className="detail-label">Estimated wait</span>
            <strong>{formatWait(status.estimatedWaitSeconds)}</strong>
          </div>
        </div>
      )}

      {state === 'CONNECTING' && (
        <p>Checking your queue position...</p>
      )}

      {state === 'ADMITTED' && (
        <div>
          <p>Your turn has arrived. You can now reserve your tickets.</p>
          <button
            type="button"
            onClick={() => onCheckout(status.admissionToken)}
            disabled={!status?.admissionToken}
          >
            Continue to checkout
          </button>
        </div>
      )}

      {state === 'EXPIRED' && (
        <p>Your session has expired. You can return and join again.</p>
      )}

      {error && <p className="error-message" role="alert">{error}</p>}

      <p className="connection-status">Connection: {connection}</p>

      <button type="button" onClick={onLeave} className="secondary-button">
        Back to events
      </button>
    </section>
  )
}
