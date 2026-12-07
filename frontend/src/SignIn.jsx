import { useState } from 'react'
import { requestLoginCode, verifyLoginCode } from './api'
import { Icon, Spinner } from './ui'

export default function SignIn({ eventId, eventName, onSignedIn, onCancel }) {
  const [step, setStep] = useState('email')   // 'email' or 'code'
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [devCode, setDevCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Opened from Join waiting room there is an event; from the header's Sign in button there is none (#175).
  // Only the wording differs.
  const joining = Boolean(eventId)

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
    <section className="signin-card card" aria-labelledby="signin-title">
      <div className="status-icon status-brand"><Icon name={step === 'email' ? 'mail' : 'shield'} size={28} /></div>
      <p className="eyebrow">{joining ? 'Sign in to join' : 'Sign in'}</p>
      <h2 id="signin-title">
        {step === 'email' ? 'Sign in with your email' : 'Check your inbox'}
      </h2>
      <p className="lead">
        {step === 'email'
          ? joining
            ? <>We&apos;ll email you a 6-digit code to join the line for <strong>{eventName ?? eventId}</strong>. No password needed.</>
            : <>We&apos;ll email you a 6-digit code. No password needed.</>
          : <>We sent a 6-digit code to <strong>{email}</strong>.</>}
      </p>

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
            aria-invalid={Boolean(error)}
            required
          />

          {error && <p className="error-message" role="alert">{error}</p>}

          <button type="submit" className="button-lg button-block" disabled={busy}>
            {busy ? (<><Spinner /> Sending...</>) : 'Send code'}
          </button>
        </form>
      ) : (
        <form onSubmit={handleVerify} className="join-form">
          {devCode && <p className="notice">Dev code: <code>{devCode}</code></p>}
          <label htmlFor="signin-code">6-digit code</label>
          <input
            id="signin-code"
            className="code-input"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value)}
            placeholder="••••••"
            aria-invalid={Boolean(error)}
            required
          />

          {error && <p className="error-message" role="alert">{error}</p>}

          <button type="submit" className="button-lg button-block" disabled={busy}>
            {busy ? (<><Spinner /> Signing in...</>) : joining ? 'Sign in and join' : 'Sign in'}
          </button>

          <button
            type="button"
            className="link-button"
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

      <button type="button" className="ghost-button back-button" onClick={onCancel} disabled={busy}>
        <Icon name="arrowLeft" size={16} /> Cancel
      </button>
    </section>
  )
}
