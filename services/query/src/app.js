import { createApp } from '@flashgate/common';

const SERVICE = 'query';
const EVENT_ID_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;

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

      return res.json({ eventId, ...counts });
    } catch (error) {
      console.error('Failed to fetch availability:', error);
      return res.status(500).json({
        error: 'Failed to fetch availability'
      });
    }
  });

  return { app };
}
