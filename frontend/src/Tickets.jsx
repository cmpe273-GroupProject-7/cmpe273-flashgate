import { useEffect, useId, useState } from 'react'
import { transferTicket } from './api'
import { formatEventDate } from './format'
import TicketQr from './TicketQr'
import { Icon, Spinner } from './ui'

// Tickets after the sale (#145): rotating QR codes to show at the door, and face-value transfer.

// What the gateway's transfer errors mean to the person sending the ticket.
const TRANSFER_ERRORS = {
  bad_request: 'Enter a valid email address.',
  same_owner: 'That is your own email. Enter the email of the person you are sending it to.',
  transfer_limit_reached: 'This ticket has already been transferred as many times as allowed.',
  ticket_already_used: 'This ticket was already scanned at the door.',
  ticket_not_found: 'You no longer hold this ticket.',
  ticket_not_transferable: 'This ticket cannot be transferred.',
  sign_in_required: 'Your session ended. Sign in again to transfer.',
}

// Load the codes now, again whenever they rotate (at validUntil), and when the tab comes back into view, since a
// code is only good for 15-30 seconds. `load` must be stable (a module function or a useCallback).
function useRotatingTickets(load, version) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)

  useEffect(() => {
    let active = true
    let timer = null

    // One pending refresh at a time, even when a tab-focus refresh overlaps a timed one.
    function schedule(ms) {
      clearTimeout(timer)
      timer = setTimeout(fetchCodes, ms)
    }

    async function fetchCodes() {
      clearTimeout(timer)
      try {
        const result = await load()
        if (!active) return
        setData(result)
        setError(null)
        // Clamp, so a phone whose clock is off neither hammers the server nor shows a stale code for long.
        const period = (result.periodSeconds ?? 15) * 1000
        const wait = Math.min(Math.max(Date.parse(result.validUntil) - Date.now(), 1000), period)
        schedule(wait + 250)
      } catch (err) {
        if (!active) return
        setError(err)
        // Signed out or not this user's booking: asking again will not help. Anything else: try again shortly.
        if (err.status !== 401 && err.status !== 404) schedule(5000)
      }
    }

    function onVisible() {
      if (document.visibilityState === 'visible') fetchCodes()
    }

    fetchCodes()
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [load, version])

  return { data, error }
}

// A clock that ticks once a second, for the "new code in" countdown.
function useNow() {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [])
  return now
}

function TransferForm({ ticket, onSent, onCancel }) {
  const inputId = useId()
  const [email, setEmail] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')

  async function handleSubmit(event) {
    event.preventDefault()
    const toEmail = email.trim()
    setSending(true)
    setError('')
    try {
      await transferTicket(ticket.ticketId, toEmail)
      onSent(toEmail)
    } catch (err) {
      setError(TRANSFER_ERRORS[err.code] ?? err.message)
      setSending(false)
    }
  }

  return (
    <form className="transfer-form" onSubmit={handleSubmit}>
      <label htmlFor={inputId}>Send seat {ticket.seatLabel} to</label>
      <input
        id={inputId}
        type="email"
        required
        autoComplete="off"
        placeholder="friend@example.com"
        value={email}
        onChange={(event) => setEmail(event.target.value)}
        disabled={sending}
      />
      <p className="hint transfer-hint">
        {'Free, at face value: no resale markup. They will find it under My tickets after signing in with this email, ' +
          'and your code for this seat stops working right away. ' +
          (ticket.transfersLeft === 1 ? 'This is its last transfer.' : `${ticket.transfersLeft} transfers left on this ticket.`)}
      </p>
      {error && <p className="error-message" role="alert">{error}</p>}
      <div className="transfer-actions">
        <button type="submit" disabled={sending || !email.trim()}>
          {sending ? 'Sending...' : 'Send ticket'}
        </button>
        <button type="button" className="ghost-button" onClick={onCancel} disabled={sending}>
          Cancel
        </button>
      </div>
    </form>
  )
}

function TicketCard({ ticket, secondsLeft, periodSeconds, showEvent, onSent }) {
  const [transferring, setTransferring] = useState(false)
  const used = Boolean(ticket.checkedInAt)
  const date = showEvent ? formatEventDate(ticket.startsAt) : null

  return (
    <li className={`ticket-card${used ? ' is-used' : ''}`}>
      {showEvent && (
        <div className="ticket-event">
          <strong>{ticket.eventName ?? ticket.eventId}</strong>
          <span className="muted">{[ticket.venue, date?.full].filter(Boolean).join(' · ')}</span>
        </div>
      )}

      <div className="ticket-qr-wrap">
        <TicketQr value={ticket.code} label={`Entry code for seat ${ticket.seatLabel}`} />
        {used && (
          <div className="ticket-used">
            <Icon name="check" size={28} />
            Used at the door
          </div>
        )}
      </div>

      <div className="ticket-meta">
        <span className="ticket-seat"><Icon name="ticket" size={16} /> Seat {ticket.seatLabel}</span>
        {ticket.received && <span className="badge badge-neutral">Received</span>}
      </div>

      {used ? (
        <p className="hint">Scanned at {new Date(ticket.checkedInAt).toLocaleTimeString()}</p>
      ) : (
        <>
          <div className="code-timer" aria-hidden="true">
            <span style={{ width: `${(secondsLeft / periodSeconds) * 100}%` }} />
          </div>
          <p className="hint">New code in {secondsLeft}s</p>
        </>
      )}

      {!used && (transferring ? (
        <TransferForm ticket={ticket} onSent={(toEmail) => onSent(ticket, toEmail)} onCancel={() => setTransferring(false)} />
      ) : ticket.transfersLeft > 0 ? (
        <button type="button" className="ghost-button ticket-transfer" onClick={() => setTransferring(true)}>
          <Icon name="mail" size={16} /> Transfer
        </button>
      ) : (
        <p className="hint">No transfers left on this ticket</p>
      ))}
    </li>
  )
}

// The tickets `load` returns, each with its live QR code. `showEvent` adds the event name, venue and date (for the
// My tickets page, where tickets can be for different events).
export default function TicketList({ load, title = 'Your tickets', showEvent = false, emptyText = 'No tickets to show.' }) {
  const headingId = useId()
  const [version, setVersion] = useState(0)
  const [notice, setNotice] = useState('')
  const { data, error } = useRotatingTickets(load, version)
  const now = useNow()

  if (!data && error?.status === 401) {
    return (
      <section className="tickets">
        <p className="hint"><Icon name="shield" size={16} /> Sign in to see your ticket codes.</p>
      </section>
    )
  }
  // 409 booking_not_confirmed: the saga has not issued the tickets yet. Keep waiting rather than alarm anyone.
  if (!data) {
    return error && error.code !== 'booking_not_confirmed' ? (
      <section className="tickets"><p className="error-message" role="alert">{error.message}</p></section>
    ) : (
      <section className="tickets tickets-loading"><Spinner /> <span className="muted">Loading your tickets...</span></section>
    )
  }

  const period = data.periodSeconds ?? 15
  const secondsLeft = Math.min(period, Math.max(0, Math.ceil((Date.parse(data.validUntil) - now) / 1000)))

  function handleSent(ticket, toEmail) {
    setNotice(`Seat ${ticket.seatLabel} was sent to ${toEmail}.`)
    setVersion((v) => v + 1)
  }

  return (
    <section className="tickets" aria-labelledby={title ? headingId : undefined} aria-label={title ? undefined : 'Tickets'}>
      <div className="tickets-head">
        {title && <h3 id={headingId}>{title}</h3>}
        <p className="muted">
          Show this at the door. The code changes every {period} seconds, so a screenshot will not get anyone in, and
          each ticket lets one person in.
        </p>
      </div>

      {notice && <p className="notice-success" role="status"><Icon name="check" size={16} /> {notice}</p>}
      {error && <p className="error-message" role="alert">Could not refresh the codes: {error.message}</p>}

      {data.tickets.length === 0 ? (
        <p className="hint">{data.transferred?.length ? 'You sent every ticket in this booking to someone else.' : emptyText}</p>
      ) : (
        <ul className="ticket-grid">
          {data.tickets.map((ticket) => (
            <TicketCard
              key={ticket.ticketId}
              ticket={ticket}
              secondsLeft={secondsLeft}
              periodSeconds={period}
              showEvent={showEvent}
              onSent={handleSent}
            />
          ))}
        </ul>
      )}

      {data.transferred?.length > 0 && (
        <p className="hint">
          Transferred: {data.transferred.map((ticket) => `seat ${ticket.seatLabel}`).join(', ')}
        </p>
      )}
    </section>
  )
}
