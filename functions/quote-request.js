'use strict';

const { createHmac } = require('node:crypto');
const { isIP } = require('node:net');

const fail = (status, message) => {
  const error = new Error(message);
  error.status = status;
  throw error;
};

const validateRequest = (body) => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'Enter your request details.');
  const value = (name, max, multiline = false) => {
    if (typeof body[name] !== 'string') fail(400, `Enter a valid ${name}.`);
    const text = body[name].trim();
    const invalidChars = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
    if (!text || text.length > max || invalidChars.test(text)) fail(400, `Enter a valid ${name}.`);
    return text;
  };
  const name = value('name', 100);
  const email = value('email', 254);
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(email)) {
    fail(400, 'Enter one valid email address.');
  }
  const property = value('property', 30);
  if (!['Housing society', 'Mall', 'IT park', 'Commercial building'].includes(property)) fail(400, 'Select a valid property type.');
  return { name, email, property, requirements: value('requirements', 4000, true), token: value('token', 2048) };
};

const verifyTurnstile = async ({ token, secret, hostname, fetchImpl = fetch }) => {
  const response = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret, response: token }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Turnstile verification service unavailable.');
  const result = await response.json();
  if (result.success !== true || result.action !== 'quote_request' || result.hostname !== hostname) {
    fail(400, 'Verification failed or expired. Please complete it again.');
  }
};

const claimQuota = async ({ db, ip, secret, now = Date.now() }) => {
  if (!isIP(ip)) throw new Error('Could not determine request IP address.');
  const hour = Math.floor(now / 3600000);
  const hash = createHmac('sha256', secret).update(ip).digest('hex');
  const collection = db.collection('quoteRequestLimits');
  const globalRef = collection.doc(`global-${hour}`);
  const ipRef = collection.doc(`ip-${hour}-${hash}`);
  const expiresAt = new Date((hour + 2) * 3600000);
  await db.runTransaction(async (transaction) => {
    const [global, individual] = await Promise.all([transaction.get(globalRef), transaction.get(ipRef)]);
    const total = global.exists ? global.data().count : 0;
    const count = individual.exists ? individual.data().count : 0;
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(count)) throw new Error('Invalid quote request rate-limit state.');
    if (total >= 100 || count >= 5) fail(429, 'Too many requests. Please try again later or email info@civicpulseservices.com.');
    transaction.set(globalRef, { count: total + 1, expiresAt });
    transaction.set(ipRef, { count: count + 1, expiresAt });
  });
};

const sendQuoteRequest = async (data, credentials) => {
  const google = require('googleapis').google;
  const auth = new google.auth.OAuth2(credentials.clientId, credentials.clientSecret);
  auth.setCredentials({ refresh_token: credentials.refreshToken });
  const gmail = google.gmail({ version: 'v1', auth });
  const body = `Name: ${data.name}\nProperty type: ${data.property}\nEmail: ${data.email}\n\nRequirements:\n${data.requirements}`;
  const encoded = Buffer.from(body, 'utf8').toString('base64').match(/.{1,76}/g).join('\r\n');
  const message = [
    'To: info@civicpulseservices.com',
    `Reply-To: ${data.email}`,
    'Subject: New quote or site survey request',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    encoded,
  ].join('\r\n');
  await gmail.users.messages.send({ userId: 'me', requestBody: { raw: Buffer.from(message).toString('base64url') } });
};

module.exports = { validateRequest, verifyTurnstile, claimQuota, sendQuoteRequest };
