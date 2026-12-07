import { useCallback, useEffect, useState } from 'react'
import { getBookingStatus, getBookingTickets } from './api'
import TicketList from './Tickets'
import { Icon, Spinner } from './ui'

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

  const loadTickets = useCallback(() => getBookingTickets(holdId), [holdId])

  const confirmed = status === 'CONFIRMED'
  const failed = status === 'RELEASED'
  const expired = status === 'EXPIRED'

  const tone = confirmed ? 'success' : failed || expired ? 'danger' : 'pending'

  return (
    <section className={`booking-result card result-${tone}`} aria-live="polite">
      <div className={`status-icon status-${tone}`}>
        {confirmed ? <Icon name="check" size={40} /> : failed ? <Icon name="x" size={40} /> : expired ? <Icon name="clock" size={40} /> : <Spinner />}
      </div>

      <p className="eyebrow">Booking result</p>
      <h2>
        {confirmed
          ? 'Booking confirmed!'
          : failed
            ? 'Booking failed'
            : expired
              ? 'Reservation expired'
              : 'Processing your booking...'}
      </h2>

      <p className="lead">
        {confirmed
          ? 'Your payment was successful and your tickets are confirmed.'
          : failed
            ? 'Your reservation was released. Please return and try again.'
            : expired
              ? 'Your reservation expired before payment could finish.'
              : 'We are confirming your payment. This usually takes a few seconds.'}
      </p>

      <div className="order-summary">
        <div className="summary-row">
          <span className="muted">Booking ID</span>
          <code>{holdId}</code>
        </div>
        <div className="summary-row">
          <span className="muted">Status</span>
          <span className={`badge badge-${tone === 'pending' ? 'neutral' : tone}`}>{status}</span>
        </div>
      </div>

      {checking && !FINAL_STATUSES.includes(status) && (
        <p className="hint">Checking booking status automatically...</p>
      )}

      {error && <p className="error-message" role="alert">{error}</p>}

      {confirmed && <TicketList load={loadTickets} />}

      <button
        type="button"
        className={confirmed ? 'button-lg' : 'ghost-button back-button'}
        onClick={onBack}
      >
        {confirmed ? 'Browse more events' : (<><Icon name="arrowLeft" size={16} /> Back to events</>)}
      </button>
    </section>
  )
}
