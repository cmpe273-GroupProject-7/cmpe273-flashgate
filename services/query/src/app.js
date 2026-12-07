import { createApp } from '@flashgate/common';

const SERVICE = 'query';
const EVENT_ID_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;

const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isOptionalText = (value) => value === null || typeof value === 'string';

/**
 * Parses the `sections` field the projector writes: a JSON array of
 * `{ id, name, tier, priceCents, mapShapeId, viewImage, available, held, sold }`.
 * Returns [] when the field is absent and null when it is malformed.
 */
function parseSections(raw) {
  if (raw === undefined) return [];

  let sections;
  try {
    sections = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(sections)) return null;

  const valid = sections.every((s) =>
    s && typeof s === 'object' &&
    typeof s.id === 'string' && typeof s.name === 'string' && typeof s.tier === 'string' &&
    isCount(s.priceCents) && isCount(s.available) && isCount(s.held) && isCount(s.sold) &&
    isOptionalText(s.mapShapeId) && isOptionalText(s.viewImage));
  if (!valid) return null;

  return sections.map(({ id, name, tier, priceCents, mapShapeId, viewImage, available, held, sold }) =>
    ({ id, name, tier, priceCents, mapShapeId, viewImage, available, held, sold }));
}

export function buildApp({ redis }) {
  const { app } = createApp(SERVICE);

  // List events from the Redis read model.
  app.get('/events', async (_req, res) => {
    try {
      const data = await redis.get('events:list');

      if (!data) {
        return res.json({ events: [] });
      }

      return res.json(JSON.parse(data));
    } catch (error) {
      console.error('Failed to fetch events:', error);
      return res.status(500).json({ error: 'Failed to fetch events' });
    }
  });

  // Get availability for a specific event.
  app.get('/events/:eventId/availability', async (req, res) => {
    const { eventId } = req.params;

    if (!EVENT_ID_PATTERN.test(eventId)) {
      return res.status(400).json({ error: 'Invalid event ID' });
    }

    try {
      const data = await redis.hgetall(`{evt:${eventId}}:avail`);

      if (Object.keys(data).length === 0) {
        return res.status(404).json({
          error: 'Event availability not found'
        });
      }

      const fields = ['available', 'held', 'sold'];
      const counts = {};

      for (const field of fields) {
        const value = data[field];

        if (
          value === undefined ||
          !/^\d+$/.test(value) ||
          !Number.isSafeInteger(Number(value))
        ) {
          return res.status(500).json({
            error: 'Invalid availability data'
          });
        }

        counts[field] = Number(value);
      }

      // Per-section counts (#134). Missing until the projector has recounted the event since #134, which reads
      // as "no sections"; present but malformed is a read-model bug, so it fails like a bad count does.
      const sections = parseSections(data.sections);
      if (!sections) {
        return res.status(500).json({
          error: 'Invalid availability data'
        });
      }

      return res.json({ eventId, ...counts, sections });
    } catch (error) {
      console.error('Failed to fetch availability:', error);
      return res.status(500).json({
        error: 'Failed to fetch availability'
      });
    }
  });

  return { app };
}
