// Card checks and the mock "tokenizer" for the payment form.
// Like a real provider's card form, the card number and CVC stay in the browser: tokenize() turns them into a
// test token, and only the token is sent to booking (the same paymentMethod the old dropdown sent).
// The tokens are the payment service's test cards (services/payment/src/payments.js).

export const EMPTY_CARD = { name: '', number: '', expiry: '', cvc: '' }

/** Test card numbers -> payment test token, with what the mock processor does with it. */
export const TEST_CARDS = [
  { number: '4242424242424242', token: 'tok_visa', label: 'Succeeds' },
  { number: '4000000000000002', token: 'tok_chargeDeclined', label: 'Declined' },
  { number: '4000000000000010', token: 'tok_slow', label: 'Times out' },
  { number: '4000000000000028', token: 'tok_lateSuccess', label: 'Succeeds at the last moment' },
]

export const BRAND_NAME = { visa: 'Visa', mastercard: 'Mastercard', amex: 'American Express', discover: 'Discover' }

export const digits = (value) => value.replace(/\D/g, '')

export function cardBrand(number) {
  const n = digits(number)
  if (n.startsWith('4')) return 'visa'
  if (/^3[47]/.test(n)) return 'amex'
  if (/^(5[1-5]|2[2-7])/.test(n)) return 'mastercard'
  if (/^(6011|65|64[4-9])/.test(n)) return 'discover'
  return null
}

const numberLength = (brand) => (brand === 'amex' ? 15 : 16)
const cvcLength = (brand) => (brand === 'amex' ? 4 : 3)

/** "4242424242424242" -> "4242 4242 4242 4242" (Amex: 4-6-5), cut to the brand's length. */
export function formatCardNumber(value) {
  const brand = cardBrand(value)
  const n = digits(value).slice(0, numberLength(brand))
  if (brand === 'amex') return [n.slice(0, 4), n.slice(4, 10), n.slice(10)].filter(Boolean).join(' ')
  return n.replace(/(\d{4})(?=\d)/g, '$1 ')
}

/** "1230" -> "12 / 30" while typing. */
export function formatExpiry(value) {
  const n = digits(value).slice(0, 4)
  return n.length > 2 ? `${n.slice(0, 2)} / ${n.slice(2)}` : n
}

/** The Luhn checksum every real card number passes; catches most typos. */
export function luhnValid(number) {
  const n = digits(number)
  let sum = 0
  for (let i = 0; i < n.length; i++) {
    let d = Number(n[n.length - 1 - i])
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return n.length > 0 && sum % 10 === 0
}

/** Field -> message for every problem; an empty object means the card can be tokenized. */
export function validateCard(card, today = new Date()) {
  const errors = {}
  const brand = cardBrand(card.number)
  const n = digits(card.number)

  if (!card.name.trim()) errors.name = 'Enter the name on the card'

  if (!n) errors.number = 'Enter a card number'
  else if (n.length !== numberLength(brand) || !luhnValid(n)) errors.number = 'This card number is not valid'
  else if (!TEST_CARDS.some((c) => c.number === n)) errors.number = 'Test mode: this card is not a test card'

  const [mm, yy] = digits(card.expiry).match(/^(\d{2})(\d{2})$/)?.slice(1).map(Number) ?? []
  if (!mm) errors.expiry = 'Enter MM / YY'
  else if (mm < 1 || mm > 12) errors.expiry = 'Month must be 01 to 12'
  else if (new Date(2000 + yy, mm) <= today) errors.expiry = 'This card has expired'

  if (digits(card.cvc).length !== cvcLength(brand)) errors.cvc = `Enter the ${cvcLength(brand)}-digit code`

  return errors
}

/** The mock tokenizer: card -> { token, brand, last4 }. Never returns the number or CVC. */
export function tokenize(card) {
  const n = digits(card.number)
  const test = TEST_CARDS.find((c) => c.number === n)
  return { token: test.token, brand: cardBrand(n), last4: n.slice(-4) }
}
