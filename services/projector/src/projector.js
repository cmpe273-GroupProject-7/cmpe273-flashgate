const EVENT_ID_PATTERN = /^[A-Za-z0-9_.@-]{1,64}$/;

const TRANSITIONS = {
  'booking-created': [-1, 1, 0],
  'booking-confirmed': [0, -1, 1],
  'inventory-released': [1, -1, 0],
};

const APPLY_EVENT_SCRIPT = `
local processed = KEYS[1]
local availability = KEYS[2]
local messageId = ARGV[1]
local quantity = tonumber(ARGV[2])

if redis.call('SISMEMBER', processed, messageId) == 1 then
  return 'duplicate'
end

if redis.call('EXISTS', availability) == 0 then
  return redis.error_reply('Availability not initialized')
end

local fields = {'available', 'held', 'sold'}
local deltas = {
  tonumber(ARGV[3]),
  tonumber(ARGV[4]),
  tonumber(ARGV[5])
}

local updated = {}
for i = 1, 3 do
  local current = tonumber(redis.call('HGET', availability, fields[i]))
  if current == nil then
    return redis.error_reply('Missing availability field: ' .. fields[i])
  end
  updated[i] = current + deltas[i] * quantity
  if updated[i] < 0 then
    return redis.error_reply('Negative availability: ' .. fields[i])
  end
end

for i = 1, 3 do
  redis.call('HSET', availability, fields[i], updated[i])
end

redis.call('SADD', processed, messageId)
return 'applied'
`;

export async function applyBookingEvent(redis, event) {
  const { eventId: messageId, type, payload } = event;
  const deltas = TRANSITIONS[type];

  if (!deltas) {
    throw new Error(`Unsupported event type: ${type}`);
  }

  if (
    typeof messageId !== 'string' ||
    !payload ||
    typeof payload.eventId !== 'string' ||
    !EVENT_ID_PATTERN.test(payload.eventId) ||
    !Array.isArray(payload.ticketIds) ||
    payload.ticketIds.length === 0 ||
    !payload.ticketIds.every((id) => typeof id === 'string')
  ) {
    throw new Error('Invalid projector event payload');
  }

  const eventId = payload.eventId;
  const tag = `{evt:${eventId}}`;

  return redis.eval(
    APPLY_EVENT_SCRIPT,
    2,
    `${tag}:projector:processed`,
    `${tag}:avail`,
    messageId,
    payload.ticketIds.length,
    ...deltas
  );
}
