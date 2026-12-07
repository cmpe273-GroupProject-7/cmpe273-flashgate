import { useEffect, useState } from 'react'
import { getAvailability, getQueueStatus, streamQueueStatus } from './api'
import { formatClock, tokenExpiry, useCountdown } from './format'
import { Icon } from './ui'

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

// Seats left per tier from the availability's sections (#134), in the order the API lists them:
// [{ name: 'Floor', available: 0 }, ...]. Empty when the event has no sections or the data is malformed.
function tierSeats(sections) {
  if (!Array.isArray(sections)) return []
  const tiers = []
  for (const section of sections) {
    if (typeof section?.tier !== 'string' || !Number.isSafeInteger(section.available) || section.available < 0) {
      return []
    }
    const tier = tiers.find((entry) => entry.name === section.tier)
    if (tier) tier.available += section.available
    else tiers.push({ name: section.tier, available: section.available })
  }
  return tiers
}

export default function WaitingRoom({ queueToken, eventId, eventName, note, onLeave, onCheckout }) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [connection, setConnection] = useState('Connecting')
  const [seatsLeft, setSeatsLeft] = useState(null)
  const [tiers, setTiers] = useState([])
  // Highest position seen, i.e. where the user started; drives the progress bar.
  const [startPosition, setStartPosition] = useState(null)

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
        if (active && Number.isSafeInteger(data?.available)) {
          setSeatsLeft(data.available)
          setTiers(tierSeats(data.sections))
        }
      } catch {
        if (active) {
          setSeatsLeft(null)
          setTiers([])
        }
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
      if (data.state === 'WAITING' && Number.isFinite(data.position)) {
        setStartPosition((previous) => Math.max(previous ?? 0, data.position))
      }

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

  const position = status?.position
  const progress = state === 'ADMITTED'
    ? 100
    : startPosition > 1 && Number.isFinite(position)
      ? Math.max(4, Math.round(((startPosition - position) / (startPosition - 1)) * 100))
      : 4
  const admissionLeft = useCountdown(state === 'ADMITTED' ? tokenExpiry(status?.admissionToken) : null)

  return (
    <section className={`waiting-room card state-${state.toLowerCase()}`} aria-live="polite">
      <div className="room-top">
        <p className="eyebrow">Waiting room</p>
        {waiting && (
          <span className={`live-tag${connection === 'Live' ? '' : ' live-tag-muted'}`} aria-label={`Connection: ${connection}`}>
            <span className="live-dot" aria-hidden="true" />
            {connection === 'Live' ? 'Live' : connection === 'Polling' ? 'Updating' : 'Connecting'}
          </span>
        )}
      </div>

      <p className="event-label">{eventName ?? eventId}</p>

      {state === 'ADMITTED' ? (
        <div className="admitted">
          <div className="status-icon status-success"><Icon name="check" size={36} /></div>
          <h2>You&apos;re in!</h2>
          <p className="lead">
            {admissionLeft != null
              ? <>You have <strong className="mono">{formatClock(admissionLeft)}</strong> to reserve your tickets.</>
              : 'Your turn has arrived. You can now reserve your tickets.'}
          </p>
          <button
            type="button"
            className="button-lg"
            onClick={() => onCheckout(status.admissionToken)}
            disabled={!status?.admissionToken}
          >
            Continue to checkout <Icon name="arrowRight" size={18} />
          </button>
        </div>
      ) : state === 'EXPIRED' ? (
        <div className="admitted">
          <div className="status-icon status-danger"><Icon name="clock" size={36} /></div>
          <h2>Your queue session expired</h2>
          <p className="lead">Your session has expired. You can return and join again.</p>
        </div>
      ) : (
        <>
          <h2 className="sr-only">You&apos;re in the waiting room</h2>
          <div className="position-ring">
            <span className="pulse" aria-hidden="true" />
            <div className="position-inner">
              <span className="detail-label">Your place in line</span>
              <strong className="position-number">
                {state === 'WAITING' && position != null ? `#${position.toLocaleString()}` : '…'}
              </strong>
            </div>
          </div>

          <div className="progress progress-lg" aria-hidden="true">
            <span style={{ width: `${progress}%` }} />
          </div>

          {state === 'WAITING' ? (
            <div className="queue-details">
              <div>
                <span className="detail-label">Estimated wait</span>
                <strong>{formatWait(status.estimatedWaitSeconds)}</strong>
              </div>
              <div>
                <span className="detail-label">People ahead of you</span>
                <strong>{position != null ? Math.max(0, position - 1).toLocaleString() : '—'}</strong>
              </div>
            </div>
          ) : (
            <p className="lead">Checking your queue position...</p>
          )}

          {seatsLeft != null && (
            // aria-live off: the count refreshes every 5 s and should not be read out each time.
            <p
              className={seatsLeft === 0 ? 'seats-left seats-left-none' : 'seats-left'}
              aria-live="off"
            >
              {formatSeatsLeft(seatsLeft)}
            </p>
          )}

          {note && <p className="lead">{note}</p>}

          {seatsLeft > 0 && tiers.length > 1 && (
            // Per tier (#138), so people know early whether the tier they want is going. Text, not colour only.
            <ul className="tier-seats" aria-label="Seats left by tier">
              {tiers.map((tier) => (
                <li key={tier.name} className={tier.available === 0 ? 'is-sold-out' : ''}>
                  <span>{tier.name}</span>
                  <strong>{tier.available === 0 ? 'Sold out' : `${tier.available.toLocaleString()} left`}</strong>
                </li>
              ))}
            </ul>
          )}

          <p className="hint">
            Keep this tab open. We&apos;ll move you forward automatically, and the tab title shows your place in line.
          </p>
        </>
      )}

      {error && <p className="error-message" role="alert">{error}</p>}

      <button type="button" onClick={onLeave} className="ghost-button back-button">
        <Icon name="arrowLeft" size={16} /> Back to events
      </button>
    </section>
  )
}
