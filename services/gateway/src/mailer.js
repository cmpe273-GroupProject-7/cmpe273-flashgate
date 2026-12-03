import nodemailer from 'nodemailer';
import { log } from '@flashgate/common';

/** a***@example.com: enough to tell addresses apart in a log line without writing the address down. */
export function maskEmail(email) {
  const at = email.lastIndexOf('@');
  return at > 0 ? `${email[0]}***${email.slice(at)}` : '***';
}

function body(code, ttlSeconds) {
  const minutes = Math.round(ttlSeconds / 60);
  return `Your FlashGate sign-in code is ${code}\n\nIt works once and expires in ${minutes} minutes. `
    + 'If you did not ask for it, ignore this email: nobody can sign in without the code.\n';
}

/**
 * No SMTP_URL (local development): the code goes to the gateway log instead of an inbox, so the stack runs
 * without a mail server. Never use this where real users sign in.
 */
export function consoleMailer() {
  return {
    kind: 'console',
    async sendCode(email, code, ttlSeconds) {
      log('gateway', 'warn', 'sign-in code (no SMTP_URL set, so it was logged instead of emailed)', {
        to: maskEmail(email), code, expiresInSeconds: ttlSeconds,
      });
    },
  };
}

/**
 * Real email through any SMTP server: SMTP_URL like smtps://user:pass@smtp.example.com:465.
 * `transport` is for tests (nodemailer's jsonTransport).
 */
export function smtpMailer({ url, from, transport = nodemailer.createTransport(url) }) {
  return {
    kind: 'smtp',
    async sendCode(email, code, ttlSeconds) {
      return transport.sendMail({ from, to: email, subject: `Your FlashGate sign-in code: ${code}`, text: body(code, ttlSeconds) });
    },
  };
}

export function createMailer({ smtpUrl, from = 'FlashGate <no-reply@flashgate.local>' } = {}) {
  return smtpUrl ? smtpMailer({ url: smtpUrl, from }) : consoleMailer();
}
