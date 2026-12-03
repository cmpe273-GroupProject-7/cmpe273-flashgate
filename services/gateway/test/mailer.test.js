import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodemailer from 'nodemailer';
import { createMailer, smtpMailer, maskEmail } from '../src/mailer.js';

test('without SMTP_URL the console mailer is used; with it, SMTP', () => {
  assert.equal(createMailer().kind, 'console');
  assert.equal(createMailer({ smtpUrl: 'smtp://localhost:2525' }).kind, 'smtp');
});

test('the SMTP mailer sends the code to the user, with the expiry in minutes', async () => {
  const mailer = smtpMailer({ from: 'FlashGate <no-reply@example.com>', transport: nodemailer.createTransport({ jsonTransport: true }) });
  const info = await mailer.sendCode('alice@example.com', '123456', 600);
  const message = JSON.parse(info.message);
  assert.deepEqual(message.to, [{ address: 'alice@example.com', name: '' }]);
  assert.match(message.subject, /123456/);
  assert.match(message.text, /123456/);
  assert.match(message.text, /10 minutes/);
});

test('log lines mask the address', () => {
  assert.equal(maskEmail('alice@example.com'), 'a***@example.com');
  assert.equal(maskEmail('nope'), '***');
});
