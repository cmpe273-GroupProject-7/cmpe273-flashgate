import { useEffect, useState } from 'react'
import { getAvailability } from './api'
import SeatView from './SeatView'

// Venue map and tier cards for one event (#135). Plain SVG, no map library.
// Counts come from the per-section availability (#134) and refresh every 5 s like the event cards.
// Picking a section only highlights it for now; reserving by section is a separate change.

// Outline of each map shape, keyed by a section's mapShapeId, plus where its label sits.
const SHAPES = {
  floor: {
    d: 'M128 60 H272 Q280 60 280 68 V162 Q280 170 272 170 H128 Q120 170 120 162 V68 Q120 60 128 60 Z',
    label: [200, 115],
  },
  lower: {
    d: 'M70 50 L110 50 L110 175 Q110 200 135 200 L265 200 Q290 200 290 175 L290 50 L330 50 L330 190 Q330 240 280 240 L120 240 Q70 240 70 190 Z',
    label: [200, 222],
  },
  upper: {
    d: 'M20 40 L60 40 L60 195 Q60 250 115 250 L285 250 Q340 250 340 195 L340 40 L380 40 L380 205 Q380 290 295 290 L105 290 Q20 290 20 205 Z',
    label: [200, 272],
  },
}

const isCount = (value) => Number.isSafeInteger(value) && value >= 0

// Keeps only well-formed sections, so a bad entry never breaks the page.
function readSections(data) {
  if (!Array.isArray(data?.sections)) return []
  return data.sections.filter((section) =>
    section &&
    typeof section.id === 'string' &&
    typeof section.name === 'string' &&
    typeof section.tier === 'string' &&
    isCount(section.available) &&
    isCount(section.held) &&
    isCount(section.sold)
  )
}

function seatsLeft(available) {
  if (available === 0) return 'Sold out'
  return `${available.toLocaleString()} ${available === 1 ? 'seat' : 'seats'} left`
}

// Sections grouped by tier, in the order the API lists them.
function groupByTier(sections) {
  const tiers = []
  for (const section of sections) {
    let tier = tiers.find((entry) => entry.name === section.tier)
    if (!tier) {
      tier = { name: section.tier, sections: [], available: 0 }
      tiers.push(tier)
    }
    tier.sections.push(section)
    tier.available += section.available
  }
  return tiers
}

function useSections(eventId) {
  const [sections, setSections] = useState([])

  useEffect(() => {
    if (!eventId) return undefined
    let active = true

    async function load() {
      try {
        const data = await getAvailability(eventId)
        if (active) setSections(readSections(data))
      } catch {
        // Keep the last counts; the event card already says when availability is down.
      }
    }

    load()
    const timer = setInterval(load, 5000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [eventId])

  return eventId ? sections : []
}

export default function SeatMap({ eventId, eventName }) {
  const sections = useSections(eventId)
  const [selected, setSelected] = useState({ eventId: '', sectionId: '' })
  const [hoveredTier, setHoveredTier] = useState('')

  // A pick from another event does not carry over.
  const selectedId = selected.eventId === eventId ? selected.sectionId : ''
  const selectedSection = sections.find((section) => section.id === selectedId)

  if (sections.length === 0) return null

  const tiers = groupByTier(sections)
  const mapped = sections.filter((section) => SHAPES[section.mapShapeId])

  function toggle(sectionId) {
    setSelected({ eventId, sectionId: sectionId === selectedId ? '' : sectionId })
  }

  function onKeyDown(event, sectionId) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      toggle(sectionId)
    }
  }

  const sectionActive = (section) => section.id === selectedId || section.tier === hoveredTier
  const tierActive = (tier) => tier.name === hoveredTier || tier.name === selectedSection?.tier

  return (
    <section className="seat-map card" aria-labelledby="seat-map-title">
      <div className="seat-map-head">
        <div>
          <p className="eyebrow">Seat map</p>
          <h2 id="seat-map-title">{eventName ? `Where to sit at ${eventName}` : 'Where to sit'}</h2>
        </div>
        <p className="muted">Pick a section on the map or hover a tier. Counts update every few seconds.</p>
      </div>

      <div className="seat-map-body">
        {mapped.length > 0 && (
          <svg
            className="venue-map"
            viewBox="0 0 400 300"
            role="group"
            aria-label="Venue map. Each section is a button that shows its seats left."
          >
            <rect className="venue-stage" x="130" y="10" width="140" height="30" rx="6" />
            <text className="venue-stage-label" x="200" y="30" textAnchor="middle" aria-hidden="true">STAGE</text>

            {mapped.map((section) => {
              const shape = SHAPES[section.mapShapeId]
              const soldOut = section.available === 0
              const label = `${section.name}, ${section.tier} tier, ${seatsLeft(section.available)}`
              return (
                <g
                  key={section.id}
                  className={`venue-section${sectionActive(section) ? ' is-active' : ''}${soldOut ? ' is-sold-out' : ''}`}
                  role="button"
                  tabIndex={0}
                  aria-pressed={section.id === selectedId}
                  aria-label={label}
                  onClick={() => toggle(section.id)}
                  onKeyDown={(event) => onKeyDown(event, section.id)}
                >
                  <title>{label}</title>
                  <path d={shape.d} />
                  <text x={shape.label[0]} y={shape.label[1] - 4} textAnchor="middle" className="venue-section-name">
                    {section.name}
                  </text>
                  <text x={shape.label[0]} y={shape.label[1] + 12} textAnchor="middle" className="venue-section-count">
                    {soldOut ? 'Sold out' : `${section.available.toLocaleString()} left`}
                  </text>
                </g>
              )
            })}
          </svg>
        )}

        <ul className="tier-list" aria-label="Ticket tiers">
          {tiers.map((tier) => (
            <li
              key={tier.name}
              className={`tier-card${tierActive(tier) ? ' is-active' : ''}${tier.available === 0 ? ' is-sold-out' : ''}`}
              tabIndex={0}
              onMouseEnter={() => setHoveredTier(tier.name)}
              onMouseLeave={() => setHoveredTier('')}
              onFocus={() => setHoveredTier(tier.name)}
              onBlur={() => setHoveredTier('')}
            >
              <SeatView section={tier.sections[0]} />
              <div className="tier-card-main">
                <div className="tier-card-head">
                  <h3>{tier.name}</h3>
                  <span className={`badge badge-${tier.available === 0 ? 'danger' : 'success'}`}>
                    {seatsLeft(tier.available)}
                  </span>
                </div>
                {/* A tier that is one section of the same name needs no breakdown. */}
                {!(tier.sections.length === 1 && tier.sections[0].name === tier.name) && (
                  <ul className="tier-sections">
                    {tier.sections.map((section) => (
                      <li key={section.id} className={section.id === selectedId ? 'is-picked' : ''}>
                        <span>{section.name}</span>
                        <span className="muted">{seatsLeft(section.available)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>

      <p className="sr-only" aria-live="polite">
        {selectedSection ? `Selected ${selectedSection.name}: ${seatsLeft(selectedSection.available)}.` : ''}
      </p>
    </section>
  )
}
