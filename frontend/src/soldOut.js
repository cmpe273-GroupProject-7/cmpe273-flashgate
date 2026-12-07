// What to offer when a reserve comes back sold_out (#142), from the live counts at /events/:id/availability.
// The counts are the read model, a moment behind Postgres, so they guide the next try; booking still decides.
//   null                      -> counts unknown: fall back to the plain sold-out message
//   { kind: 'fewer', left, choose } -> some seats left, fewer than asked: offer that many
//   { kind: 'retry', left }   -> enough looked free, others just got there first: try again
//   { kind: 'none', held }    -> nothing free; held seats may come back when their holds run out
export function soldOutAdvice(availability, requested, maxPerOrder) {
  const left = availability?.available
  const held = availability?.held
  if (!Number.isSafeInteger(left) || left < 0) return null

  if (left === 0) return { kind: 'none', held: Number.isSafeInteger(held) && held > 0 ? held : 0 }
  if (left < requested) return { kind: 'fewer', left, choose: Math.min(left, maxPerOrder) }
  return { kind: 'retry', left }
}
