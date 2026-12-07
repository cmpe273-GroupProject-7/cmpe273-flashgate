import { useState } from 'react'
import { createEvent } from './api'
import { formatPrice } from './format'
import { Icon, Spinner } from './ui'
import './Admin.css'

// Admin page (#169): create an event with general-admission seats. Only shown to signed-in users whose email is in
// the gateway's ADMIN_EMAILS (GET /auth/me says isAdmin); the gateway checks again on every request.

const EMPTY = { name: '', venue: '', startsAt: '', price: '', seats: '' }

export default function Admin({ user, onCreated, onBrowseEvents }) {
  const [form, setForm] = useState(EMPTY)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState(null)

  if (!user?.isAdmin) {
    return (
      <section className="container admin-page">
        <div className="card admin-card">
          <h1>Not authorized</h1>
          <p className="muted">Only admins can create events.</p>
        </div>
      </section>
    )
  }

  const set = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }))

  async function handleSubmit(e) {
    e.preventDefault()
    setError('')
    setBusy(true)
    try {
      const event = await createEvent({
        name: form.name,
        venue: form.venue,
        // datetime-local has no zone: the browser reads it as the admin's local time.
        startsAt: new Date(form.startsAt).toISOString(),
        priceCents: Math.round(Number(form.price) * 100),
        seats: Number(form.seats),
      })
      setCreated(event)
      setForm(EMPTY)
      onCreated?.(event)
    } catch (err) {
      setError(err.message || 'Could not create the event.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="container admin-page" aria-labelledby="admin-title">
      <div className="card admin-card">
        <p className="eyebrow">Admin</p>
        <h1 id="admin-title">Create an event</h1>
        <p className="muted">The event goes on sale right away with general-admission seats GA-1 to GA-n.</p>

        {created && (
          <div className="notice admin-created" role="status">
            <strong>{created.name}</strong> was created with {created.seats} seats at {formatPrice(created.priceCents)}.{' '}
            {created.listed
              ? <button type="button" className="link-button" onClick={onBrowseEvents}>See it in the events list</button>
              : 'It is saved, but the events list did not refresh. Restart the projector to show it.'}
          </div>
        )}

        <form className="join-form admin-form" onSubmit={handleSubmit}>
          <div className="field admin-wide">
            <label htmlFor="admin-name">Event name</label>
            <input id="admin-name" value={form.name} onChange={set('name')} maxLength={120} placeholder="Olivia Rodrigo Live" required />
          </div>
          <div className="field admin-wide">
            <label htmlFor="admin-venue">Venue</label>
            <input id="admin-venue" value={form.venue} onChange={set('venue')} maxLength={120} placeholder="SAP Center, San Jose" required />
          </div>
          <div className="field">
            <label htmlFor="admin-date">Date and time</label>
            <input id="admin-date" type="datetime-local" value={form.startsAt} onChange={set('startsAt')} required />
          </div>
          <div className="field">
            <label htmlFor="admin-price">Price (USD)</label>
            <input id="admin-price" type="number" min="0" step="0.01" value={form.price} onChange={set('price')} placeholder="95.00" required />
          </div>
          <div className="field">
            <label htmlFor="admin-seats">Seats</label>
            <input id="admin-seats" type="number" min="1" max="5000" step="1" value={form.seats} onChange={set('seats')} placeholder="500" required />
          </div>

          {error && <p className="error-message admin-wide" role="alert">{error}</p>}

          <button type="submit" className="button-lg admin-wide" disabled={busy}>
            {busy ? (<><Spinner /> Creating...</>) : (<><Icon name="plus" size={18} /> Create event</>)}
          </button>
        </form>
      </div>
    </section>
  )
}
