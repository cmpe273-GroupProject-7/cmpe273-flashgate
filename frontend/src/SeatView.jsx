import { useState } from 'react'

// View-from-seat preview for a tier card (#136).
// A section's viewImage (from #134) is used when it is set. Otherwise the preview is a small SVG drawn here from
// the section's mapShapeId, so it needs no download at all and the checkout stays fast under load.

// How each part of the venue sees the stage: the nearer the section, the wider the stage looks and the fewer
// rows sit in front of you.
const VIEWS = {
  floor: { stageWidth: 150, horizon: 58, rows: 2, crowd: true, caption: 'Close to the stage, at floor level' },
  lower: { stageWidth: 96, horizon: 52, rows: 4, crowd: false, caption: 'Raised, side-on view of the stage' },
  upper: { stageWidth: 56, horizon: 44, rows: 7, crowd: false, caption: 'High up, the whole stage in view' },
}

// Same-site paths and https only, so section data can never point the page at another scheme.
function safeImage(url) {
  if (typeof url !== 'string') return null
  if (url.startsWith('/') && !url.startsWith('//')) return url
  return /^https:\/\//.test(url) ? url : null
}

function ViewArt({ view }) {
  const stageHeight = view.stageWidth * 0.32
  const stageX = 100 - view.stageWidth / 2
  const stageY = view.horizon - stageHeight
  const rows = Array.from({ length: view.rows }, (_, i) => 120 - ((120 - view.horizon - 8) / view.rows) * i)

  return (
    <svg viewBox="0 0 200 120" className="seat-view-art" aria-hidden="true" focusable="false">
      <rect width="200" height="120" fill="#1e1b4b" />
      <path d={`M0 ${view.horizon} L200 ${view.horizon} L200 120 L0 120 Z`} fill="#312e81" />
      {/* lights over the stage */}
      <path
        d={`M${stageX + 8} 0 L${stageX - 6} ${stageY} L${stageX + view.stageWidth + 6} ${stageY} L${stageX + view.stageWidth - 8} 0 Z`}
        fill="#a855f7"
        opacity="0.25"
      />
      <rect x={stageX} y={stageY} width={view.stageWidth} height={stageHeight} rx="2" fill="#e0e7ff" />
      <rect x={stageX} y={view.horizon - 3} width={view.stageWidth} height="3" fill="#6366f1" />
      {rows.map((y) => (
        <path key={y} d={`M0 ${y} Q100 ${y - 8} 200 ${y}`} stroke="#6366f1" strokeWidth="2" fill="none" opacity="0.7" />
      ))}
      {view.crowd &&
        Array.from({ length: 9 }, (_, i) => (
          <circle key={i} cx={12 + i * 22} cy={112 - (i % 2) * 4} r="9" fill="#0f0d2e" />
        ))}
    </svg>
  )
}

function Preview({ image, view, onImageError, large }) {
  if (image) {
    return (
      <img
        src={image}
        alt=""
        width={large ? 280 : 96}
        height={large ? 168 : 58}
        loading="lazy"
        decoding="async"
        onError={onImageError}
      />
    )
  }
  return <ViewArt view={view} />
}

export default function SeatView({ section }) {
  const [open, setOpen] = useState(false)
  const [imageFailed, setImageFailed] = useState(false)
  const view = VIEWS[section.mapShapeId]
  const image = imageFailed ? null : safeImage(section.viewImage)

  // No picture and no drawing for this shape: show nothing rather than a blank box.
  if (!image && !view) return null

  const caption = view?.caption ?? `View from ${section.name}`
  const failed = () => setImageFailed(true)

  return (
    <div
      className={`seat-view${open ? ' is-open' : ''}`}
      onKeyDown={(event) => {
        if (event.key === 'Escape') setOpen(false)
      }}
    >
      <button
        type="button"
        className="seat-view-thumb"
        aria-expanded={open}
        aria-label={`View from ${section.name}: ${caption}. ${open ? 'Hide' : 'Show'} larger preview`}
        onClick={() => setOpen((value) => !value)}
      >
        <Preview image={image} view={view} onImageError={failed} />
      </button>
      <figure className="seat-view-large">
        <Preview image={image} view={view} onImageError={failed} large />
        <figcaption>{caption}</figcaption>
      </figure>
    </div>
  )
}
