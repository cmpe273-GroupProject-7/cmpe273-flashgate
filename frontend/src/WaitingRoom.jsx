import { useEffect, useState } from 'react'
import { getQueueStatus, streamQueueStatus } from './api'

function formatWait(seconds) {
  if (seconds == null) return 'Calculating...'

  const minutes = Math.ceil(seconds / 60)
  if (minutes < 1) return 'Less than a minute'
  return `${minutes} minute${minutes === 1 ? '' : 's'}`
}

export default function WaitingRoom({ queueToken, eventId, onLeave, onCheckout }) {
  const [status, setStatus] = useState(null)
  const [error, setError] = useState('')
  const [connection, setConnection] = useState('Connecting')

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

  const state = status?.state || 'CONNECTING'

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
