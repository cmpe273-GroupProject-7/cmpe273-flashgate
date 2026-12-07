import { useState } from 'react'
import { payForBooking, reserveTickets } from './api'
import { formatPrice, tokenExpiry, useCountdown } from './format'
import { CountdownPill, Icon, Spinner } from './ui'

export default function Checkout({ eventId, eventName, priceCents, userId, admissionToken, onPaymentStarted, onBack }) {
  const [quantity, setQuantity] = useState(1)
  const [paymentMethod, setPaymentMethod] = useState('tok_visa')
  const [hold, setHold] = useState(null)
  // One reserve key for this whole checkout (#119). The admission token is bound to the key that first used it, so a
  // new key after a failed try (sold out, service busy) would be refused with token_already_used and the user would
  // lose their turn. Booking keeps only successful reservations, so the same key may be tried again, even with a
  // different number of tickets, and a retry after a lost reply returns the same hold instead of a second one.
  const [reserveKey] = useState(() => crypto.randomUUID())
  const [paymentKey] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function handleReserve(event) {
    event.preventDefault()
    if (busy || hold) return

    setBusy(true)
    setError('')

    try {
      const result = await reserveTickets(
        admissionToken,
        eventId,
        userId,
        Number(quantity),
        reserveKey,
      )
      setHold(result)
    } catch (err) {
      if (err.code === 'sold_out') {
        setError('Not enough tickets left for that many. Choose fewer tickets and try again.')
      } else if (err.code === 'token_expired') {
        setError('Your admission token has expired. Please return to events and join the waiting room again.')
      } else if (err.code === 'sign_in_required') {
        setError('Your sign-in has expired. Please return to events and join again.')
      } else {
        setError(err.message)
      }
    } finally {
      setBusy(false)
    }
  }

  async function handlePay() {
    if (busy || !hold?.holdId) return

    setBusy(true)
    setError('')

    try {
      await payForBooking(hold.holdId, paymentMethod, paymentKey)
      onPaymentStarted(hold.holdId)
    } catch (err) {
      if (err.code === 'sign_in_required') {
        setError('Your sign-in has expired. Please return to events and join again.')
      } else {
        setError(err.message)
      }
    } finally {
      setBusy(false)
    }
  }

  function handleQuantityChange(event) {
    setQuantity(Number(event.target.value))
  }

  const ticketCount = hold ? (hold.ticketIds?.length ?? quantity) : quantity
  const total = Number.isFinite(priceCents) ? formatPrice(priceCents * ticketCount) : null
  const unitPrice = formatPrice(priceCents)
  const holdExpiresAt = hold?.expiresAt ? new Date(hold.expiresAt).getTime() : null
  const secondsLeft = useCountdown(hold ? holdExpiresAt : tokenExpiry(admissionToken))

  return (
    <section className="checkout-section card">
      <ol className="stepper" aria-label="Checkout progress">
        <li className="done"><span><Icon name="check" size={14} /></span>Waiting room</li>
        <li className={hold ? 'done' : 'current'}><span>{hold ? <Icon name="check" size={14} /> : 2}</span>Reserve</li>
        <li className={hold ? 'current' : ''}><span>3</span>Pay</li>
      </ol>

      <div className="checkout-head">
        <div>
          <p className="eyebrow">Checkout</p>
          <h2>{hold ? 'Complete your payment' : 'Choose your tickets'}</h2>
        </div>
        <CountdownPill seconds={secondsLeft} label={hold ? 'Hold expires in' : 'Time to reserve'} />
      </div>

      <div className="order-summary">
        <div className="summary-row">
          <span className="muted">Event</span>
          <strong>{eventName ?? eventId}</strong>
        </div>
        <div className="summary-row">
          <span className="muted">Tickets</span>
          <span>{ticketCount}{unitPrice ? ` × ${unitPrice}` : ''}</span>
        </div>
        {hold && (
          <div className="summary-row">
            <span className="muted">Hold ID</span>
            <code>{hold.holdId}</code>
          </div>
        )}
        {total && (
          <div className="summary-row summary-total">
            <span>Total</span>
            <strong>{total}</strong>
          </div>
        )}
      </div>

      {!hold ? (
        <form onSubmit={handleReserve} className="join-form">
          <label htmlFor="ticket-quantity">Number of tickets</label>
          <select
            id="ticket-quantity"
            value={quantity}
            onChange={handleQuantityChange}
            disabled={busy}
          >
            {[1, 2, 3, 4].map((count) => (
              <option key={count} value={count}>{count} ticket{count === 1 ? '' : 's'}</option>
            ))}
          </select>

          <button type="submit" className="button-lg button-block" disabled={busy}>
            {busy ? (<><Spinner /> Reserving...</>) : 'Reserve tickets'}
          </button>
        </form>
      ) : (
        <div className="checkout-details">
          <p className="success-line">
            <Icon name="check" size={18} /> {ticketCount} seat{ticketCount === 1 ? '' : 's'} held for you
            {hold.expiresAt && <span className="muted"> until {new Date(hold.expiresAt).toLocaleTimeString()}</span>}
          </p>

          <label htmlFor="payment-method">Payment method</label>
          <div className="select-with-icon">
            <Icon name="card" size={18} />
            <select
              id="payment-method"
              value={paymentMethod}
              onChange={(event) => setPaymentMethod(event.target.value)}
              disabled={busy}
            >
              <option value="tok_visa">Test Visa payment</option>
            </select>
          </div>

          <button type="button" className="button-lg button-block" onClick={handlePay} disabled={busy}>
            {busy ? (<><Spinner /> Starting payment...</>) : (<>Pay {total ?? 'now'}</>)}
          </button>
          <p className="hint"><Icon name="shield" size={14} /> Test mode: no real card is charged.</p>
        </div>
      )}

      {error && <p className="error-message" role="alert">{error}</p>}

      <button
        type="button"
        className="ghost-button back-button"
        onClick={onBack}
        disabled={busy}
      >
        <Icon name="arrowLeft" size={16} /> Back to events
      </button>
    </section>
  )
}
