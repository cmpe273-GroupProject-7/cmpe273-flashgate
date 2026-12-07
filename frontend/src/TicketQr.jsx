import { useMemo } from 'react'
import qrcode from 'qrcode-generator'

const QUIET_ZONE = 4 // modules of white border, which scanners need to find the code

// One ticket code as a QR code (#145), drawn as a single SVG path: no canvas and no innerHTML. Error correction
// level M still scans from a scratched or dimmed phone screen. Our codes (~45 characters) fit a 29x29 grid.
export default function TicketQr({ value, size = 216, label }) {
  const { d, side } = useMemo(() => {
    const qr = qrcode(0, 'M')
    qr.addData(value)
    qr.make()
    const count = qr.getModuleCount()
    let path = ''
    for (let row = 0; row < count; row++) {
      for (let col = 0; col < count; col++) {
        if (!qr.isDark(row, col)) continue
        let run = 1 // join a row's neighbouring dark modules into one rectangle
        while (col + run < count && qr.isDark(row, col + run)) run++
        path += `M${col + QUIET_ZONE} ${row + QUIET_ZONE}h${run}v1h-${run}z`
        col += run - 1
      }
    }
    return { d: path, side: count + QUIET_ZONE * 2 }
  }, [value])

  return (
    <svg
      className="ticket-qr"
      role="img"
      aria-label={label}
      viewBox={`0 0 ${side} ${side}`}
      width={size}
      height={size}
      shapeRendering="crispEdges"
    >
      <rect width={side} height={side} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  )
}
