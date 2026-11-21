import { useEffect, useState } from 'react'
import { getBookingStatus } from './api'

const FINAL_STATUSES = ['CONFIRMED', 'RELEASED', 'EXPIRED']

export default function BookingResult({ holdId, onBack }) {
  const [status, setStatus] = useState('PAYMENT_PENDING')
  const [error, setError] = useState('')
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    let active = true
    let timer = null

    async function checkStatus() {
      try {
        const result = await getBookingStatus(holdId)
        if (!active) return

        setStatus(result.status)
        setError('')

        if (FINAL_STATUSES.includes(result.status)) {
          setChecking(false)
          return
        }
      } catch (err) {
        if (!active) return
        setError(err.message)
      }

      if (active) {
        timer = setTimeout(checkStatus, 3000)
      }
    }

    checkStatus()

    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [holdId])

  const confirmed = status === 'CONFIRMED'
  const failed = status === 'RELEASED'
  const expired = status === 'EXPIRED'

  return (
    <section className="booking-result" aria-live="polite">
      <p className="eyebrow">BOOKING RESULT</p>

      <h2>
        {confirmed
          ? 'Booking confirmed!'
          : failed
            ? 'Booking failed'
            : expired
              ? 'Reservation expired'
              : 'Processing your booking...'}
      </h2>

      <p>Hold ID: {holdId}</p>
      <p>Status: <strong>{status}</strong></p>

      {confirmed && (
        <p>Your payment was successful and your tickets are confirmed.</p>
      )}

      {failed && (
        <p>Your reservation was released. Please return and try again.</p>
      )}

      {expired && (
        <p>Your reservation expired before payment could finish.</p>
      )}

      {checking && !FINAL_STATUSES.includes(status) && (
        <p>Checking booking status automatically...</p>
      )}

      {error && <p className="error-message" role="alert">{error}</p>}

      <button
        type="button"
        className="secondary-button"
        onClick={onBack}
      >
        Back to events
      </button>
    </section>
  )
}
