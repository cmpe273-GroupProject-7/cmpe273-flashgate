import { BRAND_NAME, cardBrand, digits, formatCardNumber, formatExpiry } from './mockCard'
import './CardForm.css'

/**
 * Card entry with a live card preview. Controlled: the parent keeps `card` and `errors` and tokenizes on Pay,
 * so the card number never leaves the browser (see mockCard.js).
 */
export default function CardForm({ card, onChange, errors = {}, disabled }) {
  const brand = cardBrand(card.number)
  const set = (field, value) => onChange({ ...card, [field]: value })
  // Typed digits, then dots for the rest, in the brand's grouping.
  const shown = formatCardNumber(digits(card.number).padEnd(brand === 'amex' ? 15 : 16, '0'))
    .split('').map((ch, i) => (i < formatCardNumber(card.number).length || ch === ' ' ? ch : '•')).join('')

  return (
    <div className="card-form">
      <div className={`card-preview ${brand ?? 'none'}`} aria-hidden="true">
        <div className="card-preview-top">
          <span className="card-chip" />
          <span className="card-brand">{brand ? BRAND_NAME[brand] : ''}</span>
        </div>
        <div className="card-preview-number">{shown}</div>
        <div className="card-preview-bottom">
          <span>{card.name.trim() || 'NAME ON CARD'}</span>
          <span>{card.expiry || 'MM / YY'}</span>
        </div>
      </div>

      <div className="card-fields">
        <label htmlFor="card-name">Name on card</label>
        <input
          id="card-name" autoComplete="cc-name" value={card.name} disabled={disabled}
          aria-invalid={!!errors.name} onChange={(e) => set('name', e.target.value)}
        />
        {errors.name && <p className="field-error">{errors.name}</p>}

        <label htmlFor="card-number">Card number</label>
        <input
          id="card-number" inputMode="numeric" autoComplete="cc-number" placeholder="1234 1234 1234 1234"
          value={formatCardNumber(card.number)} disabled={disabled} aria-invalid={!!errors.number}
          onChange={(e) => set('number', digits(e.target.value))}
        />
        {errors.number && <p className="field-error">{errors.number}</p>}

        <div className="card-row">
          <div>
            <label htmlFor="card-expiry">Expiry</label>
            <input
              id="card-expiry" inputMode="numeric" autoComplete="cc-exp" placeholder="MM / YY"
              value={card.expiry} disabled={disabled} aria-invalid={!!errors.expiry}
              onChange={(e) => set('expiry', formatExpiry(e.target.value))}
            />
            {errors.expiry && <p className="field-error">{errors.expiry}</p>}
          </div>
          <div>
            <label htmlFor="card-cvc">CVC</label>
            <input
              id="card-cvc" inputMode="numeric" autoComplete="cc-csc" placeholder={brand === 'amex' ? '1234' : '123'}
              value={card.cvc} disabled={disabled} aria-invalid={!!errors.cvc}
              onChange={(e) => set('cvc', digits(e.target.value).slice(0, brand === 'amex' ? 4 : 3))}
            />
            {errors.cvc && <p className="field-error">{errors.cvc}</p>}
          </div>
        </div>
      </div>
    </div>
  )
}
