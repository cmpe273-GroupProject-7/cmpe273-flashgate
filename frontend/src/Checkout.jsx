import { useState } from 'react'
import { getAvailability, payForBooking, reserveTickets } from './api'
import { formatPrice, tokenExpiry, useCountdown } from './format'
import { soldOutAdvice } from './soldOut'
import { rememberBooking } from './openBooking'
import CardForm from './CardForm'
import { EMPTY_CARD, tokenize, validateCard } from './mockCard'
import { CountdownPill, Icon, Spinner } from './ui'

const QUANTITIES = [1, 2, 3, 4]
const MAX_TICKETS = QUANTITIES[QUANTITIES.length - 1]

const plural = (count, word) => `${count.toLocaleString()} ${word}${count === 1 ? '' : 's'}`

export default function Checkout({ eventId, eventName, priceCents, userId, admissionToken, initialHold, onPaymentStarted, onBack }) {
  const [quantity, setQuantity] = useState(1)
  const [card, setCard] = useState(EMPTY_CARD)
  const [cardErrors, setCardErrors] = useState({})
  // initialHold: the user came back to a booking they already started ("Finish your booking").
  const [hold, setHold] = useState(initialHold ?? null)
  // One reserve key for this whole checkout (#119). The admission token is bound to the key that first used it, so a
  // new key after a failed try (sold out, service busy) would be refused with token_already_used and the user would
  // lose their turn. Booking keeps only successful reservations, so the same key may be tried again, even with a
  // different number of tickets, and a retry after a lost reply returns the same hold instead of a second one.
  const [reserveKey] = useState(() => crypto.randomUUID())
  const [paymentKey] = useState(() => crypto.randomUUID())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Inline suggestion after a sold_out reply (#142), instead of a dead end.
  const [advice, setAdvice] = useState(null)
  const [checking, setChecking] = useState(false)

  // Live counts for the sold-out suggestion; null when they cannot be read.
  async function readAdvice(requested) {
    try {
      return soldOutAdvice(await getAvailability(eventId), requested, MAX_TICKETS)
    } catch {
      return null
    }
  }

  // Every try uses the same reserve key, so trying again after sold_out keeps the user's turn (#119).
  async function reserve(count) {
    if (busy || hold) return

    setBusy(true)
    setError('')
    setAdvice(null)

    try {
      const result = await reserveTickets(
        admissionToken,
        eventId,
        userId,
        count,
        reserveKey,
      )
      setHold(result)
      rememberBooking(userId, eventId, result)
    } catch (err) {
      if (err.code === 'sold_out') {
        const next = await readAdvice(count)
        if (next) {
          if (next.kind === 'fewer') setQuantity(next.choose)
          setAdvice(next)
        } else {
          setError('Not enough tickets left for that many. Choose fewer tickets and try again.')
        }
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

  function handleReserve(event) {
    event.preventDefault()
    reserve(Number(quantity))
  }

  // "Check again" when nothing was free: held seats come back when their holds run out.
  async function handleCheckAgain() {
    setChecking(true)
    const next = await readAdvice(Number(quantity))
    setChecking(false)
    if (next?.kind === 'fewer') setQuantity(next.choose)
    setAdvice(next ?? advice)
  }

  async function handlePay() {
    if (busy || !hold?.holdId) return

    // The card is checked and turned into a test token here, in the browser; only the token is sent.
    const problems = validateCard(card)
    setCardErrors(problems)
    if (Object.keys(problems).length > 0) return

    setBusy(true)
    setError('')

    try {
      await payForBooking(hold.holdId, tokenize(card).token, paymentKey)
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

  // Editing a field clears its error message until the next Pay.
  function handleCardChange(next) {
    setCardErrors((errs) => Object.fromEntries(Object.entries(errs).filter(([field]) => next[field] === card[field])))
    setCard(next)
  }

  function handleQuantityChange(event) {
    setQuantity(Number(event.target.value))
    setAdvice(null)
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
            {QUANTITIES.map((count) => (
              <option key={count} value={count}>{count} ticket{count === 1 ? '' : 's'}</option>
            ))}
          </select>

          {advice && (
            <div className="sold-out-offer" role="alert">
              {advice.kind === 'fewer' && (
                <>
                  <p>
                    <strong>Only {plural(advice.left, 'seat')} left.</strong> Choose {advice.left} or fewer.
                    We picked {plural(advice.choose, 'ticket')} for you, and you keep your turn.
                  </p>
                  <button type="button" className="button-block" onClick={() => reserve(advice.choose)} disabled={busy}>
                    Reserve {plural(advice.choose, 'ticket')}
                  </button>
                </>
              )}
              {advice.kind === 'retry' && (
                <p>
                  <strong>Seats are moving fast.</strong> {plural(advice.left, 'seat')} showed as free a
                  moment ago, so try again. You keep your turn.
                </p>
              )}
              {advice.kind === 'none' && (
                <>
                  <p>
                    <strong>Sold out right now.</strong>{' '}
                    {advice.held > 0
                      ? `${plural(advice.held, 'seat')} ${advice.held === 1 ? 'is' : 'are'} held by other buyers and come back if they do not pay in time.`
                      : 'Every seat has been sold.'}
                  </p>
                  {advice.held > 0 && (
                    <button type="button" className="ghost-button" onClick={handleCheckAgain} disabled={checking || busy}>
                      {checking ? (<><Spinner /> Checking...</>) : 'Check again'}
                    </button>
                  )}
                </>
              )}
            </div>
          )}

          {advice?.kind !== 'fewer' && (
            <button type="submit" className="button-lg button-block" disabled={busy}>
              {busy ? (<><Spinner /> Reserving...</>) : advice?.kind === 'retry' ? 'Try again' : 'Reserve tickets'}
            </button>
          )}
        </form>
      ) : (
        <div className="checkout-details">
          <p className="success-line">
            <Icon name="check" size={18} /> {ticketCount} seat{ticketCount === 1 ? '' : 's'} held for you
            {hold.expiresAt && <span className="muted"> until {new Date(hold.expiresAt).toLocaleTimeString()}</span>}
          </p>

          <CardForm card={card} onChange={handleCardChange} errors={cardErrors} disabled={busy} />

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
