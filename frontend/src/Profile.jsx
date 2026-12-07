import { useEffect, useRef, useState } from 'react'
import { getMyBookings } from './api'
import { formatEventDate, formatPrice } from './format'
import { Icon } from './ui'
import './Profile.css'

// Profile page (#168): the signed-in user's past bookings, opened from the email chip in the header.
// Read only. The gateway lists only the session user's bookings, so nothing here names a user.

const STATUS = {
  CONFIRMED: { label: 'Confirmed', tone: 'success' },
  PAYMENT_PENDING: { label: 'Payment pending', tone: 'warning' },
  HELD: { label: 'Held', tone: 'neutral' },
  RELEASED: { label: 'Released', tone: 'danger' },
  EXPIRED: { label: 'Expired', tone: 'danger' },
}

function seatSummary(tickets) {
  if (!tickets?.length) return null
  const seats = tickets.map((t) => t.seat).filter(Boolean)
  const sections = [...new Set(tickets.map((t) => [t.section, t.tier].filter(Boolean).join(' · ')).filter(Boolean))]
  return { seats: seats.join(', '), sections: sections.join(', ') }
}

function CopyId({ id }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(id)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard can be blocked (http, permissions); the full id is still in the title.
    }
  }
  return (
    <button type="button" className="booking-id" onClick={copy} title={`${id} (click to copy)`}>
      <code>{id.slice(0, 8)}</code>
      <span className="booking-id-hint">{copied ? 'Copied' : 'Copy'}</span>
    </button>
  )
}

function BookingCard({ booking }) {
  const status = STATUS[booking.status] ?? { label: booking.status, tone: 'neutral' }
  const date = formatEventDate(booking.event?.startsAt)
  const booked = formatEventDate(booking.createdAt)
  const seats = seatSummary(booking.tickets)
  const released = booking.status === 'RELEASED' || booking.status === 'EXPIRED'
  const per = booking.quantity ? booking.amountCents / booking.quantity : null

  return (
    <li className="card booking-card">
      <div className="booking-date" aria-hidden="true">
        <span>{date?.month}</span>
        <strong>{date?.day}</strong>
      </div>
      <div className="booking-main">
        <div className="booking-title">
          <h2>{booking.event?.name ?? booking.event?.id}</h2>
          <span className={`badge badge-${status.tone}`}>{status.label}</span>
        </div>
        <div className="chips">
          <span className="chip"><Icon name="pin" size={14} />{booking.event?.venue}</span>
          {date && <span className="chip"><Icon name="calendar" size={14} />{date.full}</span>}
          <span className="chip">
            <Icon name="ticket" size={14} />
            {booking.quantity} {booking.quantity === 1 ? 'ticket' : 'tickets'}
            {seats?.seats ? `: ${seats.seats}` : ''}
          </span>
          {seats?.sections && <span className="chip">{seats.sections}</span>}
        </div>
        <dl className="booking-meta">
          <div>
            <dt>Booking ID</dt>
            <dd><CopyId id={booking.holdId} /></dd>
          </div>
          <div>
            <dt>{released ? 'Price (not charged)' : 'Price'}</dt>
            <dd>
              <strong>{formatPrice(booking.amountCents) ?? '-'}</strong>
              {booking.quantity > 1 && per != null && <span className="muted"> ({formatPrice(per)} each)</span>}
            </dd>
          </div>
          <div>
            <dt>Booked</dt>
            <dd>{booked?.full ?? '-'}</dd>
          </div>
        </dl>
      </div>
    </li>
  )
}

export default function Profile({ user, onBrowseEvents, onSignedOut }) {
  const [bookings, setBookings] = useState(null)
  const [error, setError] = useState('')
  // Kept in a ref so a new callback on each App render does not refetch the list.
  const signedOut = useRef(onSignedOut)
  useEffect(() => { signedOut.current = onSignedOut }, [onSignedOut])

  useEffect(() => {
    let cancelled = false
    getMyBookings()
      .then((data) => { if (!cancelled) setBookings(data?.bookings ?? []) })
      .catch((err) => {
        if (cancelled) return
        if (err.status === 401) signedOut.current?.()
        else setError(err.message || 'Could not load your bookings.')
      })
    return () => { cancelled = true }
  }, [])

  const confirmed = bookings?.filter((b) => b.status === 'CONFIRMED').length ?? 0

  return (
    <section className="container profile-page" aria-labelledby="profile-title">
      <div className="profile-head card">
        <span className="avatar avatar-lg" aria-hidden="true">{user?.email?.[0]?.toUpperCase() ?? '?'}</span>
        <div>
          <p className="eyebrow">Your profile</p>
          <h1 id="profile-title">{user?.email}</h1>
          <p className="muted">
            {bookings == null ? 'Loading your bookings...' : `${bookings.length} ${bookings.length === 1 ? 'booking' : 'bookings'}, ${confirmed} confirmed`}
          </p>
        </div>
      </div>

      <div className="section-head profile-section-head">
        <div>
          <p className="eyebrow">History</p>
          <h2>My bookings</h2>
        </div>
        <p className="section-sub">Newest first.</p>
      </div>

      {error && <p className="error-message" role="alert">{error}</p>}

      {bookings == null && !error && (
        <ul className="booking-list" aria-busy="true">
          {[0, 1].map((i) => (
            <li key={i} className="card booking-card">
              <span className="skeleton skeleton-title" />
              <span className="skeleton skeleton-line short" />
            </li>
          ))}
        </ul>
      )}

      {bookings?.length === 0 && (
        <div className="empty-state">
          <Icon name="ticket" size={28} />
          <p>No bookings yet.</p>
          <button type="button" className="button-lg" onClick={onBrowseEvents}>
            Browse events <Icon name="arrowRight" size={18} />
          </button>
        </div>
      )}

      {bookings?.length > 0 && (
        <ul className="booking-list">
          {bookings.map((booking) => <BookingCard key={booking.holdId} booking={booking} />)}
        </ul>
      )}
    </section>
  )
}
