import { useState } from 'react'
import { requestLoginCode, verifyLoginCode } from './api'

export default function SignIn({ eventId, onSignedIn, onCancel }) {
  const [step, setStep] = useState('email')   // 'email' or 'code'
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [devCode, setDevCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function handleSendCode(event) {
    event.preventDefault()
    setBusy(true)
    setError('')

    try {
      const result = await requestLoginCode(email.trim())
      if (result?.devCode) setDevCode(result.devCode)
      setStep('code')
    } catch (err) {
      if (err.code === 'bad_request') {
        setError('Enter a valid email address.')
      } else if (err.code === 'rate_limited') {
        setError(`Too many requests. Try again in ${err.retryAfter} seconds.`)
      } else if (err.code === 'mail_unavailable') {
        setError("We couldn't send the email. Please try again.")
      } else {
        setError(err.message)
      }
    } finally {
      setBusy(false)
    }  
  }

  async function handleVerify(event) {
    event.preventDefault()
    setBusy(true)
    setError('')

    try {
      const user = await verifyLoginCode(email.trim(), code.trim())
      onSignedIn(user)
    } catch (err) {
      if (err.code === 'invalid_code') {
        setError('That code is wrong or expired.')
      } else if (err.code === 'too_many_attempts') {
        setError('Too many tries. Request a new code.')
        setStep('email')
        setCode('')
      } else {
        setError(err.message)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="join-section">
      <p className="eyebrow">SIGN IN TO JOIN</p>
      <h2>Sign in to join {eventId}</h2>

      {step === 'email' ? (
        <form onSubmit={handleSendCode} className="join-form">
          <label htmlFor="signin-email">Email</label>
          <input
            id="signin-email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="you@example.com"
            required
          />

          <button type="submit" disabled={busy}>
            {busy ? 'Sending...' : 'Send code'}
          </button>
        </form>
      ) : (
        <form onSubmit={handleVerify} className="join-form">
          <p>We sent a 6-digit code to {email}.</p>
          {devCode && <p className="notice">Dev code: {devCode}</p>}
          <label htmlFor="signin-code">Code</label>
          <input
            id="signin-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="123456"
            required
          />

          <button type="submit" disabled={busy}>
            {busy ? 'Signing in...' : 'Sign in'}
          </button>

          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              setStep('email')
              setCode('')
              setError('')
            }}
            disabled={busy}
          >
            Use a different email
          </button>
        </form>
      )}

      {error && <p className="error-message" role="alert">{error}</p>}

      <button type="button" className="secondary-button" onClick={onCancel} disabled={busy}>
        Cancel
      </button>
    </section>
  )
}