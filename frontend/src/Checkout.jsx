import { useState } from 'react'
import { payForBooking, reserveTickets } from './api'

export default function Checkout({ eventId, userId, admissionToken, onPaymentStarted, onBack }) {
  const [quantity, setQuantity] = useState(1)
  const [paymentMethod, setPaymentMethod] = useState('tok_visa')
  const [hold, setHold] = useState(null)
  const [reserveKey, setReserveKey] = useState(() => crypto.randomUUID())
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
      if (err.code === 'token_expired') {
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
    setReserveKey(crypto.randomUUID())
  }

  return (
    <section className="checkout-section">
      <p className="eyebrow">FLASHGATE CHECKOUT</p>
      <h2>Complete your booking</h2>
      <p>Event: {eventId}</p>
      <p>User: {userId}</p>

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
              <option key={count} value={count}>{count}</option>
            ))}
          </select>

          <button type="submit" disabled={busy}>
            {busy ? 'Reserving...' : 'Reserve tickets'}
          </button>
        </form>
      ) : (
        <div className="checkout-details">
          <p><strong>Reservation created!</strong></p>
          <p>Hold ID: {hold.holdId}</p>
          <p>Tickets: {hold.ticketIds?.length ?? quantity}</p>
          {hold.expiresAt && (
            <p>Reservation expires: {new Date(hold.expiresAt).toLocaleString()}</p>
          )}

          <label htmlFor="payment-method">Payment method</label>
          <select
            id="payment-method"
            value={paymentMethod}
            onChange={(event) => setPaymentMethod(event.target.value)}
            disabled={busy}
          >
            <option value="tok_visa">Test Visa payment</option>
          </select>

          <button type="button" onClick={handlePay} disabled={busy}>
            {busy ? 'Starting payment...' : 'Pay now'}
          </button>
        </div>
      )}

      {error && <p className="error-message" role="alert">{error}</p>}

      <button
        type="button"
        className="secondary-button"
        onClick={onBack}
        disabled={busy}
      >
        Back to events
      </button>
    </section>
  )
}
