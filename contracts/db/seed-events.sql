-- More concerts for the demo (#166), next to the Demo Concert (evt-demo-1) that schema.sql seeds.
-- Safe to re-run: ON CONFLICT DO NOTHING never touches an event or seat that already exists, so sold and held seats
-- survive every redeploy. Applied on a fresh database by docker's initdb (02-seed-events.sql, after schema.sql) and on
-- the existing AWS database by infra/aws/deploy.sh, which then restarts the projector so the events list picks them up.
-- Fixed dates (not now() + interval) so the listing reads the same on every machine.
INSERT INTO events (id, name, venue, starts_at, price_cents) VALUES
  ('evt-taylor-swift',  'Taylor Swift Live',        'Levi''s Stadium, Santa Clara',           '2027-01-16 19:00:00-08', 15000),
  ('evt-kanye-west',    'Kanye West Live',          'Chase Center, San Francisco',            '2027-01-23 20:00:00-08', 12000),
  ('evt-lana-del-rey',  'Lana Del Rey Live',        'Shoreline Amphitheatre, Mountain View',  '2027-02-06 19:30:00-08',  9500),
  ('evt-the-weeknd',    'The Weeknd Live',          'SAP Center, San Jose',                   '2027-02-20 20:00:00-08', 11000),
  ('evt-billie-eilish', 'Billie Eilish Live',       'Bill Graham Civic Auditorium, San Francisco', '2027-03-06 19:30:00-08', 8500),
  ('evt-coldplay',      'Coldplay Live',            'Levi''s Stadium, Santa Clara',           '2027-03-20 19:00:00-07', 13000),
  ('evt-sza',           'SZA Live',                 'The Masonic, San Francisco',             '2027-04-03 20:00:00-07',  7500)
ON CONFLICT DO NOTHING;

-- Seat counts differ per show; SZA is small on purpose so a sell-out is easy to show live.
INSERT INTO tickets (event_id, seat_label)
  SELECT s.event_id, 'GA-' || g
  FROM (VALUES
    ('evt-taylor-swift', 1000), ('evt-kanye-west', 800), ('evt-lana-del-rey', 600), ('evt-the-weeknd', 700),
    ('evt-billie-eilish', 500), ('evt-coldplay', 1000), ('evt-sza', 150)
  ) AS s(event_id, seats)
  CROSS JOIN LATERAL generate_series(1, s.seats) g
ON CONFLICT DO NOTHING;
