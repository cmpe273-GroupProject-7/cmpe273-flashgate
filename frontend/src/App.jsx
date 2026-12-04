import { useEffect, useState } from 'react'
import { getAvailability, getEvents, getMe, joinQueue, logout } from './api'
import WaitingRoom from './WaitingRoom'
import Checkout from './Checkout'
import BookingResult from './BookingResult'
import SignIn from './SignIn'
import './App.css'

function normalizeEvents(data) {
  const events = Array.isArray(data) ? data : data?.events
  return Array.isArray(events) ? events : []
}

function EventCard({ event, onSelect }) {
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

  return (
    <article className="event-card">
      <p className="eyebrow">EVENT</p>
      <h3>{event.name ?? event.title ?? id}</h3>
      <p className="event-id">ID: {id}</p>
      <p className="event-id" role="status">
        {availability
          ? soldOut
            ? 'Sold out'
            : `${availability.available} available · ${availability.held} held · ${availability.sold} sold`
          : availabilityError
            ? 'Availability unavailable'
            : 'Checking availability...'}
      </p>
      <button
        type="button"
        onClick={() => onSelect(String(id))}
        disabled={soldOut}
      >
        {soldOut ? 'Sold out' : 'Select event'}
      </button>
    </article>
  )
}

export default function App() {
  const [events, setEvents] = useState([])
  const [page, setPage] = useState('home')
  const [loading, setLoading] = useState(true)
  const [eventsError, setEventsError] = useState('')
  const [eventId, setEventId] = useState('')
  const [user, setUser] = useState(null)
  const [pendingEventId, setPendingEventId] = useState('')
  const [queueToken, setQueueToken] = useState('')
  const [admissionToken, setAdmissionToken] = useState('')
  const [holdId, setHoldId] = useState('')
  const [joining, setJoining] = useState(false)
  const [joinError, setJoinError] = useState('')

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

  async function handleSignOut() {
    try {
      await logout()
    } catch {
      // The cookie may already be gone; sign out locally anyway.
    }
    setUser(null)
    handleBackToEvents()
  }

  function handleBackToEvents() {
    setQueueToken('')
    setAdmissionToken('')
    setHoldId('')
    setPage('events')
  }

  function handleBrowseEvents() {
    setPage('events')
  }

  function handleGoHome() {
    setPage('home')
  }

  return (
    <main className="app-shell">
      <header className="site-header">
        <button
          type="button"
          className="brand brand-button"
          onClick={handleGoHome}
        >
          <span className="brand-mark">F</span>
          <span>FlashGate</span>
        </button>

        <nav className="header-nav" aria-label="Main navigation">
          <span className="header-label">Fair access. Real-time queues.</span>
          <button type="button" onClick={handleBrowseEvents}>
            Browse Events
          </button>
          {user && (
            <>
              <span className="header-label">{user.email}</span>
              <button
                type="button"
                className="secondary-button"
                onClick={handleSignOut}
              >
                Sign out
              </button>
            </>
          )}
        </nav>
      </header>

      {holdId ? (
        <BookingResult
          holdId={holdId}
          onBack={handleBackToEvents}
        />
      ) : admissionToken ? (
        <Checkout
          eventId={eventId}
          userId={user?.userId ?? ''}
          admissionToken={admissionToken}
          onPaymentStarted={setHoldId}
          onBack={handleBackToEvents}
        />
      ) : queueToken ? (
        <WaitingRoom
          queueToken={queueToken}
          eventId={eventId}
          onCheckout={setAdmissionToken}
          onLeave={handleBackToEvents}
        />
      ) : pendingEventId ? (
        <SignIn
          eventId={pendingEventId}
          onSignedIn={handleSignedIn}
          onCancel={handleCancelSignIn}
        />
      ) : (
        <>
          {page === 'home' && (
            <section className="intro">
            <p className="eyebrow">WELCOME TO FLASHGATE</p>
            <h1>Your next event starts here.</h1>
            <p>
              Browse available events and join a fair, real-time
              waiting room when you're ready.
            </p>
            <div className="hero-actions">
                <button type="button" onClick={handleBrowseEvents}>
                  Browse Events
                </button>
              </div>
            </section>
          )}

          {page === 'home' && (
            <section className="landing-stats" aria-labelledby="landing-stats-title">
              <p className="eyebrow">EXPLORE FLASHGATE</p>
              <h2 id="landing-stats-title">Events on FlashGate</h2>

              {loading ? (
                <p role="status">Loading events...</p>
              ) : eventsError ? (
                <p role="status">Event statistics are currently unavailable.</p>
              ) : (
                <div className="stat-card">
                  <strong>{events.length}</strong>
                  <span>Listed events</span>
                </div>
              )}

              <button type="button" onClick={handleBrowseEvents}>
                Explore Events
              </button>
            </section>
          )}

          {page === 'home' && (
            <section className="how-it-works" aria-labelledby="how-it-works-title">
              <p className="eyebrow">SIMPLE AND FAIR</p>
              <h2 id="how-it-works-title">How It Works</h2>
              <div className="steps-grid">
                <article className="step-card">
                  <span className="step-number">01</span>
                  <h3>Join the Queue</h3>
                  <p>Choose an event and enter the virtual waiting room.</p>
                </article>
                <article className="step-card">
                  <span className="step-number">02</span>
                  <h3>Get Admitted</h3>
                  <p>Wait for your turn as FlashGate controls admission.</p>
                </article>
                <article className="step-card">
                  <span className="step-number">03</span>
                  <h3>Reserve Tickets</h3>
                  <p>Reserve available tickets when you are admitted.</p>
                </article>
                <article className="step-card">
                  <span className="step-number">04</span>
                  <h3>Complete Payment</h3>
                  <p>Submit your payment and check your booking status.</p>
                </article>
              </div>
            </section>
          )}

          {page === "events" && <section className="events-section">
            <h2>Events</h2>

            {loading && <p>Loading events...</p>}

            {!loading && eventsError && (
              <p className="notice" role="status">
                Event listings are not available yet.
                You can still join using an event ID.
              </p>
            )}

            {!loading && !eventsError && events.length === 0 && (
              <p className="notice">
                No events are currently listed.
                Enter an event ID below to join.
              </p>
            )}

            <div className="event-grid">
              {events.map((event) => {
                const id = event.eventId ?? event.id
                if (!id) return null

                return (
                  <EventCard key={id} event={event} onSelect={setEventId} />
                )
              })}
            </div>
          </section>}

          {page === "events" && <section className="join-section">
            <h2>Join the waiting room</h2>
            <p>
              Select an event above or enter its ID.
              {user
                ? ` You're signed in as ${user.email}.`
                : " You'll sign in with your email when you join."}
            </p>

            <form onSubmit={handleJoin} className="join-form">
              <label htmlFor="event-id">Event ID</label>
              <input
                id="event-id"
                value={eventId}
                onChange={(event) => setEventId(event.target.value)}
                placeholder="Enter event ID"
                required
                maxLength={64}
              />

              {joinError && (
                <p className="error-message" role="alert">
                  {joinError}
                </p>
              )}

              <button type="submit" disabled={joining}>
                {joining ? 'Joining...' : 'Join waiting room'}
              </button>
            </form>
          </section>}
        </>
      )}

      <footer className="site-footer">
        FlashGate · Distributed Virtual Waiting Room
      </footer>
    </main>
  )
}
