import { createPool, verifyAdmissionToken } from '@flashgate/common'
import { Redis } from 'ioredis'

const pool = createPool()
let failed = false

function check(condition, message) {
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${message}`)
  if (!condition) failed = true
}

try {
  const result = await pool.query(`
    SELECT
      e.id AS event_id,
      COUNT(t.id)::int AS capacity,
      COUNT(t.id) FILTER (WHERE t.status = 'AVAILABLE')::int AS available,
      COUNT(t.id) FILTER (WHERE t.status = 'HELD')::int AS held,
      COUNT(t.id) FILTER (WHERE t.status = 'SOLD')::int AS sold
    FROM events e
    LEFT JOIN tickets t ON t.event_id = e.id
    GROUP BY e.id
    ORDER BY e.id
  `)

  check(result.rows.length > 0, 'Events found in PostgreSQL')

  for (const event of result.rows) {
    const { event_id, capacity, available, held, sold } = event

    check(
      sold + held <= capacity,
      `${event_id}: SOLD (${sold}) + HELD (${held}) <= capacity (${capacity})`
    )

    check(
      available + held + sold === capacity,
      `${event_id}: ticket totals match capacity`
    )
  }
} catch (error) {
  check(false, `Database verification failed: ${error.message}`)
} finally {
  await pool.end()
}

// Verify the actual admission order recorded atomically by Admission.
const eventId = process.env.EVENT_ID ?? 'evt-demo-1'
const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379'
const redis = new Redis(redisUrl, {
  maxRetriesPerRequest: 1,
  retryStrategy: () => null,
})
redis.on('error', () => {})

try {
  const tag = `{evt:${eventId}}`
  const order = await redis.lrange(`${tag}:admission-order`, 0, -1)

  check(order.length > 0, `${eventId}: admission-order records found`)

  if (order.length > 0) {
    const tokens = await redis.hmget(`${tag}:admitted`, ...order)
    const sequences = []

    for (let i = 0; i < order.length; i++) {
      const token = tokens[i]
      if (!token) throw new Error(`Missing admission token at position ${i + 1}`)

      const secret = process.env.ADMISSION_SECRET
      if (!secret) throw new Error('ADMISSION_SECRET is required')

      // Verify historical admission tokens at their original issue time.
      // Signature verification remains enabled; Gateway behavior is unchanged.
      const parts = token.split('.')
      if (parts.length !== 3) {
        throw new Error(`Malformed token at position ${i + 1}`)
      }

      const historicalClaims = JSON.parse(
        Buffer.from(parts[1], 'base64url').toString('utf8')
      )

      if (!Number.isSafeInteger(historicalClaims.iat) ||
          !Number.isSafeInteger(historicalClaims.exp) ||
          historicalClaims.exp <= historicalClaims.iat) {
        throw new Error(`Invalid token timestamps at position ${i + 1}`)
      }

      const claims = verifyAdmissionToken(token, {
        secret,
        now: historicalClaims.iat * 1000
      })
      if (claims.qt !== order[i] || claims.eid !== eventId ||
          !Number.isSafeInteger(claims.seq) || claims.seq < 1) {
        throw new Error(`Invalid token claims at position ${i + 1}`)
      }

      sequences.push(claims.seq)
    }

    check(
      sequences.every((seq, i) => i === 0 || seq > sequences[i - 1]),
      `${eventId}: admission order follows join sequence (${sequences.length} admissions)`
    )
  }
} catch (error) {
  check(false, `FIFO verification failed: ${error.message}`)
} finally {
  redis.disconnect()
}

console.log(failed ? '\nVerification FAILED' : '\nVerification PASSED')
process.exitCode = failed ? 1 : 0
