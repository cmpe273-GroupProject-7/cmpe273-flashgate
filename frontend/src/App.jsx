import { useEffect, useRef, useState } from 'react'
import { getAvailability, getEvents, getMe, joinQueue, logout } from './api'
import WaitingRoom from './WaitingRoom'
import FinishBooking from './FinishBooking'
import { findBooking } from './openBooking'
import Checkout from './Checkout'
import BookingResult from './BookingResult'
import SignIn from './SignIn'
import SeatMap from './SeatMap'
import Profile from './Profile'
import Admin from './Admin'
import { formatEventDate, formatPrice } from './format'
import { hashFor, pageFromHash } from './navigation'
import { Icon, Logo, Spinner } from './ui'
import './App.css'

function normalizeEvents(data) {
  const events = Array.isArray(data) ? data : data?.events
  return Array.isArray(events) ? events : []
}

function availabilityTone(availability) {
  if (!availability) return null
  if (availability.available === 0) return { label: 'Sold out', tone: 'danger' }
  const total = availability.available + availability.held + availability.sold
  if (total > 0 && availability.available / total <= 0.1) return { label: 'Selling fast', tone: 'warning' }
  return { label: 'On sale', tone: 'success' }
}

function EventCard({ event, selected, onSelect }) {
  const id = event.eventId ?? event.id
  const [availability, setAvailability] = useState(null)
  const [availabilityError, setAvailabilityError] = useState(false)

  useEffect(() => {
    let active = true

    async function load() {
      try {
        const data = await getAvailability(id)
        if (active) {
          setAvailability(data)
          setAvailabilityError(false)
        }
      } catch {
        if (active) setAvailabilityError(true)
      }
    }

    load()
    const timer = setInterval(load, 5000)

    return () => {
      active = false
      clearInterval(timer)
    }
  }, [id])

  const soldOut = availability?.available === 0
  const badge = availabilityTone(availability)
  const date = formatEventDate(event.startsAt)
  const price = formatPrice(event.priceCents)
  const total = availability ? availability.available + availability.held + availability.sold : 0
  const takenPercent = total > 0 ? Math.round(((availability.held + availability.sold) / total) * 100) : 0

  return (
    <article className={`event-card${selected ? ' is-selected' : ''}${soldOut ? ' is-sold-out' : ''}`}>
      <div className="event-banner">
        {date && (
          <div className="date-block" aria-hidden="true">
            <span>{date.month}</span>
            <strong>{date.day}</strong>
          </div>
        )}
        {badge && <span className={`badge badge-${badge.tone}`}>{badge.label}</span>}
      </div>

      <div className="event-body">
        <h3>{event.name ?? event.title ?? id}</h3>

        <div className="chips">
          {event.venue && (
            <span className="chip"><Icon name="pin" size={14} />{event.venue}</span>
          )}
          {date && (
            <span className="chip"><Icon name="calendar" size={14} />{date.full}</span>
          )}
          {price && (
            <span className="chip"><Icon name="ticket" size={14} />{price}</span>
          )}
        </div>

        <div className="availability" role="status">
          {availability ? (
            <>
              <div className="availability-row">
                <span>
                  <strong>{availability.available.toLocaleString()}</strong> seats left
                </span>
                <span className="muted">{availability.sold.toLocaleString()} sold · {availability.held.toLocaleString()} held</span>
              </div>
              <div className="meter" aria-hidden="true">
                <span style={{ width: `${takenPercent}%` }} />
              </div>
            </>
          ) : availabilityError ? (
            <span className="muted">Availability unavailable right now</span>
          ) : (
            <span className="skeleton skeleton-line" aria-label="Checking availability" />
          )}
        </div>

        <button
          type="button"
          className={selected ? 'button-selected' : ''}
          onClick={() => onSelect(String(id))}
          disabled={soldOut}
          aria-pressed={selected}
        >
          {soldOut ? 'Sold out' : selected ? (<><Icon name="check" size={16} /> Selected</>) : 'Select event'}
        </button>
      </div>
    </article>
  )
}

// "Back" above the Profile and Admin pages (#173); the Events page has the same button inside its own container.
function PageBack({ onClick }) {
  return (
    <div className="container page-back-row">
      <button type="button" className="ghost-button page-back" onClick={onClick}>
        <Icon name="arrowLeft" size={16} /> Back
      </button>
    </div>
  )
}

function EventSkeletons() {
  return [0, 1, 2].map((key) => (
    <div key={key} className="event-card event-card-skeleton" aria-hidden="true">
      <div className="event-banner skeleton" />
      <div className="event-body">
        <span className="skeleton skeleton-title" />
        <span className="skeleton skeleton-line" />
        <span className="skeleton skeleton-line short" />
      </div>
    </div>
  ))
}

// Seats left across all listed events, for the landing hero. Refreshed like the event cards.
function useTotalSeatsLeft(events) {
  const [total, setTotal] = useState(null)
  const ids = events.map((event) => event.eventId ?? event.id).filter(Boolean).join(',')

  useEffect(() => {
    if (!ids) return undefined
    let active = true

    async function load() {
      const results = await Promise.allSettled(ids.split(',').map((id) => getAvailability(id)))
      const counts = results
        .filter((result) => result.status === 'fulfilled' && Number.isSafeInteger(result.value?.available))
        .map((result) => result.value.available)
      if (active) setTotal(counts.length ? counts.reduce((sum, count) => sum + count, 0) : null)
    }

    load()
    const timer = setInterval(load, 5000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [ids])

  return ids ? total : null
}

const STEPS = [
  { icon: 'users', title: 'Join the queue', text: 'Pick an event and step into a fair, first-come-first-served virtual waiting room.' },
  { icon: 'door', title: 'Get admitted', text: 'FlashGate admits people at a steady rate, so the booking system never melts down.' },
  { icon: 'ticket', title: 'Reserve seats', text: 'Your admission pass lets you hold seats. Holds are atomic, so nothing is oversold.' },
  { icon: 'card', title: 'Pay and confirm', text: 'Pay before the hold runs out and get your confirmation in seconds.' },
]

export default function App() {
  const [events, setEvents] = useState([])
  // The page comes from the address, so a refresh on #/events stays on Events (#173).
  const [page, setPage] = useState(() => pageFromHash(window.location.hash))
  const [loading, setLoading] = useState(true)
  const [eventsError, setEventsError] = useState('')
  const [eventId, setEventId] = useState('')
  const [user, setUser] = useState(null)
  const [pendingEventId, setPendingEventId] = useState('')
  // Sign in from the header before picking an event (#175).
  const [signingIn, setSigningIn] = useState(false)
  const [queueToken, setQueueToken] = useState('')
  const [admissionToken, setAdmissionToken] = useState('')
  const [holdId, setHoldId] = useState('')
  // Join again on an event the user already booked: their open booking, the hold to resume, or a note in line.
  const [openBooking, setOpenBooking] = useState(null)
  const [resumeHold, setResumeHold] = useState(null)
  const [rejoinNote, setRejoinNote] = useState('')
  const [joining, setJoining] = useState(false)
  const [joinError, setJoinError] = useState('')
  const joinRef = useRef(null)
  const totalSeatsLeft = useTotalSeatsLeft(events)

  // Browser Back and Forward between pages (#173). Each page change the app makes is a history entry with a
  // depth, so the on-page Back link knows whether there is an earlier FlashGate page to return to.
  useEffect(() => {
    if (!window.history.state?.flashgate) {
      window.history.replaceState({ flashgate: true, depth: 0 }, '')
    }
    function handlePopState() {
      setPage(pageFromHash(window.location.hash))
    }
    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  useEffect(() => {
    let active = true

    getEvents()
      .then((data) => {
        if (active) setEvents(normalizeEvents(data))
      })
      .catch((err) => {
        if (active) setEventsError(err.message)
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    getMe()
      .then((me) => {
        if (active) setUser(me)
      })
      .catch(() => {})

    return () => {
      active = false
    }
  }, [])

  async function joinEvent(selectedEvent, signedInUser) {
    setJoinError('')
    setJoining(true)

    try {
      // One pass is one turn: a booking still open for this event takes the user back to it instead of the line.
      const found = await findBooking(signedInUser.userId, selectedEvent)
      if (found?.open) {
        setEventId(selectedEvent)
        setOpenBooking(found)
        return
      }
      setRejoinNote(found?.finished ? 'You already used your turn for this event, so you are back in line.' : '')

      const result = await joinQueue(selectedEvent, signedInUser.userId)

      if (!result?.queueToken) {
        throw new Error('The server did not return a queue token.')
      }

      setEventId(selectedEvent)
      setQueueToken(result.queueToken)
    } catch (err) {
      if (err.code === 'sign_in_required') {
        setUser(null)
        setPendingEventId(selectedEvent)
      } else {
        setJoinError(err.message)
      }
    } finally {
      setJoining(false)
    }
  }

  function handleJoin(event) {
    event.preventDefault()
    setJoinError('')

    const selectedEvent = eventId.trim()

    if (!selectedEvent) {
      setJoinError('Select an event or enter its ID.')
      return
    }

    if (!user) {
      setPendingEventId(selectedEvent)
      return
    }

    joinEvent(selectedEvent, user)
  }

  function handleSignedIn(signedInUser) {
    const selectedEvent = pendingEventId
    setUser(signedInUser)
    setPendingEventId('')
    joinEvent(selectedEvent, signedInUser)
  }

  function handleCancelSignIn() {
    setPendingEventId('')
  }

  // Header "Sign in": the same email + code sign-in, then back to the page the user was on.
  function handleOpenSignIn() {
    setSigningIn(true)
    window.scrollTo({ top: 0 })
  }

  function handleSignedInFirst(signedInUser) {
    setUser(signedInUser)
    setSigningIn(false)
  }

  async function handleSignOut() {
    try {
      await logout()
    } catch {
      // The cookie may already be gone; sign out locally anyway.
    }
    setUser(null)
    handleBackToEvents()
  }

  function handleContinueBooking() {
    if (openBooking.status === 'PAYMENT_PENDING') setHoldId(openBooking.hold.holdId)
    else setResumeHold(openBooking.hold)
    setOpenBooking(null)
  }

  // Show a page and add it to the browser history, unless the address already shows it.
  function goTo(next) {
    if (pageFromHash(window.location.hash) !== next) {
      const depth = (window.history.state?.depth ?? 0) + 1
      window.history.pushState({ flashgate: true, depth }, '', hashFor(next))
    }
    setSigningIn(false)
    setPage(next)
  }

  // The on-page Back link: the previous FlashGate page, or home when the app was opened right here.
  function handlePageBack() {
    if ((window.history.state?.depth ?? 0) > 0) {
      window.history.back()
    } else {
      goTo('home')
    }
    window.scrollTo({ top: 0 })
  }

  function handleBackToEvents() {
    setQueueToken('')
    setAdmissionToken('')
    setHoldId('')
    setOpenBooking(null)
    setResumeHold(null)
    setRejoinNote('')
    goTo('events')
  }

  function handleBrowseEvents() {
    goTo('events')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // The email chip opens the profile page with the user's past bookings (#168).
  function handleOpenProfile() {
    goTo('profile')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // The session ran out while on the profile page: show the signed-out header and the events.
  function handleSessionEnded() {
    setUser(null)
    goTo('events')
  }

  // Admin page (#169), linked in the header only for admins.
  function handleOpenAdmin() {
    goTo('admin')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // A new event was created: reload the list so it shows up without a page reload.
  function handleEventCreated() {
    getEvents().then((data) => setEvents(normalizeEvents(data))).catch(() => {})
  }

  function handleGoHome() {
    goTo('home')
  }

  function handleSelectEvent(id) {
    setEventId(id)
    setJoinError('')
    joinRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  const selectedEvent = events.find((event) => String(event.eventId ?? event.id) === eventId.trim())
  const inFlow = Boolean(holdId || admissionToken || queueToken || pendingEventId)

  return (
    <div className="app-shell">
      <header className="site-header">
        <div className="container header-inner">
          <button
            type="button"
            className="brand brand-button"
            onClick={handleGoHome}
            aria-label="FlashGate home"
          >
            <Logo />
            <span>FlashGate</span>
          </button>

          <nav className="header-nav" aria-label="Main navigation">
            <span className="header-label">Fair access. Real-time queues.</span>
            {!inFlow && (
              <button type="button" className="nav-button" onClick={handleBrowseEvents}>
                <span className="nav-long">Browse events</span>
                <span className="nav-short">Events</span>
              </button>
            )}
            {user?.isAdmin && !inFlow && (
              <button type="button" className="nav-button" onClick={handleOpenAdmin}>
                Admin
              </button>
            )}
            {!user && !inFlow && !signingIn && (
              <button type="button" className="nav-button" onClick={handleOpenSignIn}>
                Sign in
              </button>
            )}
            {user && (
              <>
                <button
                  type="button"
                  className={`user-chip${page === 'profile' && !inFlow ? ' active' : ''}`}
                  title={`${user.email}: my profile and bookings`}
                  aria-label="My profile and bookings"
                  onClick={handleOpenProfile}
                  disabled={inFlow}
                >
                  <span className="avatar" aria-hidden="true">{user.email?.[0]?.toUpperCase() ?? '?'}</span>
                  <span className="user-email">{user.email}</span>
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={handleSignOut}
                >
                  Sign out
                </button>
              </>
            )}
          </nav>
        </div>
      </header>

      <main className="page">
        {holdId ? (
          <div className="container">
            <BookingResult
              holdId={holdId}
              onBack={handleBackToEvents}
            />
          </div>
        ) : openBooking ? (
          <div className="container">
            <FinishBooking
              eventName={selectedEvent?.name ?? eventId}
              ticketCount={openBooking.hold.ticketIds?.length ?? 1}
              paying={openBooking.status === 'PAYMENT_PENDING'}
              onContinue={handleContinueBooking}
              onBack={handleBackToEvents}
            />
          </div>
        ) : admissionToken || resumeHold ? (
          <div className="container">
            <Checkout
              eventId={eventId}
              eventName={selectedEvent?.name}
              priceCents={selectedEvent?.priceCents}
              userId={user?.userId ?? ''}
              admissionToken={admissionToken}
              initialHold={resumeHold}
              onPaymentStarted={setHoldId}
              onBack={handleBackToEvents}
            />
          </div>
        ) : queueToken ? (
          <div className="container">
            <WaitingRoom
              queueToken={queueToken}
              eventId={eventId}
              eventName={selectedEvent?.name}
              note={rejoinNote}
              onCheckout={setAdmissionToken}
              onLeave={handleBackToEvents}
            />
          </div>
        ) : pendingEventId ? (
          <div className="container">
            <SignIn
              eventId={pendingEventId}
              eventName={events.find((event) => String(event.eventId ?? event.id) === pendingEventId)?.name}
              onSignedIn={handleSignedIn}
              onCancel={handleCancelSignIn}
            />
          </div>
        ) : signingIn && !user ? (
          <div className="container">
            <SignIn
              onSignedIn={handleSignedInFirst}
              onCancel={() => setSigningIn(false)}
            />
          </div>
        ) : page === 'admin' && user ? (
          <>
            <PageBack onClick={handlePageBack} />
            <Admin user={user} onCreated={handleEventCreated} onBrowseEvents={handleBrowseEvents} />
          </>
        ) : page === 'profile' && user ? (
          <>
            <PageBack onClick={handlePageBack} />
            <Profile user={user} onBrowseEvents={handleBrowseEvents} onSignedOut={handleSessionEnded} />
          </>
        ) : page === 'home' ? (
          <>
            <section className="hero">
              <div className="container hero-inner">
                <div className="hero-copy">
                  <span className="hero-pill">
                    <span className="live-dot" aria-hidden="true" />
                    Live waiting room for flash sales
                  </span>
                  <h1>
                    Get the tickets.
                    <br />
                    <span className="gradient-text">Skip the chaos.</span>
                  </h1>
                  <p>
                    FlashGate puts everyone in a fair, real-time line when demand spikes,
                    then lets people in at a pace the system can handle. No crashes, no bots
                    cutting ahead, and never a seat sold twice.
                  </p>
                  <div className="hero-actions">
                    <button type="button" className="button-lg" onClick={handleBrowseEvents}>
                      Browse events <Icon name="arrowRight" size={18} />
                    </button>
                    <a className="hero-link" href="#how-it-works-title">How it works</a>
                  </div>

                  <dl className="hero-stats" aria-live="polite">
                    <div>
                      <dt>Events on sale</dt>
                      <dd>{loading ? <span className="skeleton skeleton-num" /> : eventsError ? '—' : events.length}</dd>
                    </div>
                    <div>
                      <dt>Seats left now</dt>
                      <dd>{totalSeatsLeft == null ? (loading ? <span className="skeleton skeleton-num" /> : '—') : totalSeatsLeft.toLocaleString()}</dd>
                    </div>
                    <div>
                      <dt>Queue order</dt>
                      <dd>FIFO</dd>
                    </div>
                  </dl>
                </div>

                <div className="hero-visual" aria-hidden="true">
                  <div className="preview-card">
                    <div className="preview-top">
                      <span className="eyebrow">Waiting room</span>
                      <span className="live-tag"><span className="live-dot" />Live</span>
                    </div>
                    <p className="preview-label">Your place in line</p>
                    <p className="preview-number">#42</p>
                    <div className="progress"><span style={{ width: '68%' }} /></div>
                    <div className="preview-meta">
                      <span>~1 min wait</span>
                      <span>58 admitted ahead of you</span>
                    </div>
                  </div>
                  <div className="preview-toast">
                    <span className="toast-icon"><Icon name="check" size={16} /></span>
                    <div>
                      <strong>Booking confirmed</strong>
                      <span>2 tickets · GA</span>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <section className="container how-it-works" aria-labelledby="how-it-works-title">
              <p className="eyebrow">Simple and fair</p>
              <h2 id="how-it-works-title">How it works</h2>
              <div className="steps-grid">
                {STEPS.map((step, index) => (
                  <article className="step-card" key={step.title}>
                    <div className="step-head">
                      <span className="step-icon"><Icon name={step.icon} size={20} /></span>
                      <span className="step-number">0{index + 1}</span>
                    </div>
                    <h3>{step.title}</h3>
                    <p>{step.text}</p>
                  </article>
                ))}
              </div>

              <div className="cta-band">
                <div>
                  <h2>Ready when the doors open?</h2>
                  <p>Browse without signing in. You only need your email when you join a line.</p>
                </div>
                <button type="button" className="button-lg button-light" onClick={handleBrowseEvents}>
                  Explore events <Icon name="arrowRight" size={18} />
                </button>
              </div>
            </section>
          </>
        ) : (
          <div className="container events-page">
            <button type="button" className="ghost-button page-back" onClick={handlePageBack}>
              <Icon name="arrowLeft" size={16} /> Back
            </button>

            <section className="events-section" aria-labelledby="events-title">
              <div className="section-head">
                <div>
                  <p className="eyebrow">Upcoming</p>
                  <h1 id="events-title">Events</h1>
                </div>
                <p className="section-sub">
                  Seat counts update live every few seconds.
                </p>
              </div>

              {!loading && eventsError && (
                <p className="notice" role="status">
                  Event listings are not available yet.
                  You can still join using an event ID below.
                </p>
              )}

              {!loading && !eventsError && events.length === 0 && (
                <div className="empty-state">
                  <Icon name="calendar" size={28} />
                  <p>No events are listed right now. Enter an event ID below to join.</p>
                </div>
              )}

              <div className="event-grid">
                {loading ? (
                  <EventSkeletons />
                ) : (
                  events.map((event) => {
                    const id = event.eventId ?? event.id
                    if (!id) return null

                    return (
                      <EventCard
                        key={id}
                        event={event}
                        selected={String(id) === eventId.trim()}
                        onSelect={handleSelectEvent}
                      />
                    )
                  })
                )}
              </div>
            </section>

            {selectedEvent && (
              <SeatMap eventId={String(selectedEvent.eventId ?? selectedEvent.id)} eventName={selectedEvent.name} />
            )}

            <section className="join-section card" ref={joinRef} aria-labelledby="join-title">
              <div className="join-copy">
                <h2 id="join-title">
                  {selectedEvent ? `Join the line for ${selectedEvent.name}` : 'Join the waiting room'}
                </h2>
                <p>
                  {selectedEvent ? 'You picked an event. ' : 'Select an event above or enter its ID. '}
                  {user
                    ? `You're signed in as ${user.email}.`
                    : "You'll sign in with a one-time email code when you join."}
                </p>
              </div>

              <form onSubmit={handleJoin} className="join-form join-form-inline">
                <div className="field">
                  <label htmlFor="event-id">Event ID</label>
                  <input
                    id="event-id"
                    value={eventId}
                    onChange={(event) => setEventId(event.target.value)}
                    placeholder="e.g. evt-demo-1"
                    required
                    maxLength={64}
                  />
                </div>

                <button type="submit" className="button-lg" disabled={joining}>
                  {joining ? (<><Spinner /> Joining...</>) : (<>Join waiting room <Icon name="arrowRight" size={18} /></>)}
                </button>
              </form>

              {joinError && (
                <p className="error-message" role="alert">
                  {joinError}
                </p>
              )}
            </section>
          </div>
        )}
      </main>

      <footer className="site-footer">
        <div className="container footer-inner">
          <span className="brand-small"><Logo size={20} /> FlashGate</span>
          <span>Distributed virtual waiting room · CMPE 273</span>
        </div>
      </footer>
    </div>
  )
}
