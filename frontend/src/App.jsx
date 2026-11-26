import { useEffect, useState } from 'react'
import { getEvents, joinQueue } from './api'
import WaitingRoom from './WaitingRoom'
import Checkout from './Checkout'
import BookingResult from './BookingResult'
import './App.css'

function normalizeEvents(data) {
  const events = Array.isArray(data) ? data : data?.events
  return Array.isArray(events) ? events : []
}

export default function App() {
  const [events, setEvents] = useState([])
  const [loading, setLoading] = useState(true)
  const [eventsError, setEventsError] = useState('')
  const [eventId, setEventId] = useState('')
  const [userId, setUserId] = useState('')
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

    return () => {
      active = false
    }
  }, [])

  async function handleJoin(event) {
    event.preventDefault()
    setJoinError('')

    const selectedEvent = eventId.trim()
    const selectedUser = userId.trim()

    if (!selectedEvent || !selectedUser) {
      setJoinError('Enter both an event ID and a user ID.')
      return
    }

    setJoining(true)

    try {
      const result = await joinQueue(selectedEvent, selectedUser)

      if (!result?.queueToken) {
        throw new Error('The server did not return a queue token.')
      }

      setEventId(selectedEvent)
      setQueueToken(result.queueToken)
    } catch (err) {
      setJoinError(err.message)
    } finally {
      setJoining(false)
    }
  }

  function handleBackToEvents() {
    setQueueToken('')
    setAdmissionToken('')
    setHoldId('')
  }

  return (
    <main className="app-shell">
      <header className="site-header">
        <div className="brand">
          <span className="brand-mark">F</span>
          <span>FlashGate</span>
        </div>
        <span className="header-label">Fair access. Real-time queues.</span>
      </header>

      {holdId ? (
        <BookingResult
          holdId={holdId}
          onBack={handleBackToEvents}
        />
      ) : admissionToken ? (
        <Checkout
          eventId={eventId}
          userId={userId}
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
      ) : (
        <>
          <section className="intro">
            <p className="eyebrow">WELCOME TO FLASHGATE</p>
            <h1>Your next event starts here.</h1>
            <p>
              Browse available events and join a fair, real-time
              waiting room when you're ready.
            </p>
          </section>

          <section className="events-section">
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
                  <article className="event-card" key={id}>
                    <p className="eyebrow">EVENT</p>
                    <h3>{event.name ?? event.title ?? id}</h3>
                    <p className="event-id">ID: {id}</p>
                    <button
                      type="button"
                      onClick={() => setEventId(String(id))}
                    >
                      Select event
                    </button>
                  </article>
                )
              })}
            </div>
          </section>

          <section className="join-section">
            <h2>Join the waiting room</h2>
            <p>Enter your event ID and user ID to get started.</p>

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

              <label htmlFor="user-id">User ID</label>
              <input
                id="user-id"
                value={userId}
                onChange={(event) => setUserId(event.target.value)}
                placeholder="Enter user ID"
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
          </section>
        </>
      )}

      <footer className="site-footer">
        FlashGate · Distributed Virtual Waiting Room
      </footer>
    </main>
  )
}
