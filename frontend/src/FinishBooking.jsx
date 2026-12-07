import { Icon } from './ui'
import './FinishBooking.css'

// Shown on Join when the user already has an open booking for this event: their pass is spent, so there is no
// countdown here; the seat-hold timer shows on the checkout page they go back to.
export default function FinishBooking({ eventName, ticketCount, paying, onContinue, onBack }) {
  const seats = `${ticketCount} seat${ticketCount === 1 ? '' : 's'}`
  return (
    <section className="waiting-room card" aria-live="polite">
      <div className="room-top">
        <p className="eyebrow">Waiting room</p>
      </div>
      <p className="event-label">{eventName}</p>
      <div className="admitted">
        <div className="status-icon status-warning"><Icon name="card" size={34} /></div>
        <h2>{paying ? 'Your payment is in progress' : 'Finish your booking'}</h2>
        <p className="lead">
          {paying
            ? `You already paid for ${seats} for this event. We're confirming it.`
            : `You already have ${seats} held for this event. Finish paying to keep them.`}
        </p>
        <button type="button" className="button-lg" onClick={onContinue}>
          {paying ? 'See my booking' : 'Go to my checkout'} <Icon name="arrowRight" size={18} />
        </button>
        <button type="button" className="ghost-button back-button" onClick={onBack}>
          <Icon name="arrowLeft" size={16} /> Back to events
        </button>
      </div>
    </section>
  )
}
