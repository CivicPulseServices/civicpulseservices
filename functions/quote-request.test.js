'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { validateRequest, verifyTurnstile, claimQuota, sendQuoteRequest } = require('./quote-request');

const input = () => ({
  name: 'Example Person', email: 'person@example.com', property: 'Housing society',
  requirements: 'Security and cleaning\nfor two towers', token: 'valid-token',
});

test('validates contact fields and rejects mail-header injection', () => {
  assert.equal(validateRequest(input()).requirements, 'Security and cleaning\nfor two towers');
  for (const [field, value] of [
    ['email', 'person@example.com\r\nBcc: spam@example.com'],
    ['name', ''], ['property', 'Other'], ['requirements', 'a'.repeat(4001)], ['token', ''],
  ]) {
    const body = input(); body[field] = value;
    assert.throws(() => validateRequest(body), { status: 400 });
  }
});

test('verifies Turnstile result, action, and exact hostname', async () => {
  const valid = { success: true, action: 'quote_request', hostname: 'civicpulseservices.com' };
  const verify = (result) => verifyTurnstile({
    token: 'token', secret: 'secret', hostname: 'civicpulseservices.com',
    fetchImpl: async () => ({ ok: true, json: async () => result }),
  });
  await verify(valid);
  for (const result of [{ ...valid, success: false }, { ...valid, action: 'other' }, { ...valid, hostname: 'evil.example' }]) {
    await assert.rejects(verify(result), { status: 400 });
  }
  await assert.rejects(verifyTurnstile({ token: 'token', secret: 'secret', hostname: valid.hostname, fetchImpl: async () => ({ ok: false }) }));
});

const mockDb = () => {
  const documents = new Map();
  let queue = Promise.resolve();
  return {
    documents,
    collection: () => ({ doc: (id) => id }),
    runTransaction: (callback) => {
      const task = queue.then(() => callback({
        get: async (ref) => ({ exists: documents.has(ref), data: () => documents.get(ref) }),
        set: (ref, value) => documents.set(ref, value),
      }));
      queue = task.catch(() => {});
      return task;
    },
  };
};

test('enforces atomic per-IP and global hourly quotas', async () => {
  const db = mockDb();
  const args = { db, ip: '192.0.2.1', secret: 'secret', now: 3600000 };
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => claimQuota(args)));
  assert.equal(results.filter((entry) => entry.status === 'fulfilled').length, 5);
  assert.equal(results.find((entry) => entry.status === 'rejected').reason.status, 429);
  assert.equal(db.documents.get('global-1').count, 5);
  assert.ok([...db.documents.keys()].every((key) => !key.includes(args.ip)));
  await claimQuota({ ...args, now: 7200000 });
  db.documents.set('global-1', { count: 100 });
  await assert.rejects(claimQuota({ ...args, ip: '192.0.2.2' }), { status: 429 });
  await assert.rejects(claimQuota({ ...args, ip: 'not-an-ip' }));
});

test('emails the fixed recipient with the visitor as reply-to', async () => {
  let raw;
  const original = Module._load;
  Module._load = function (name, ...args) {
    if (name === 'googleapis') return { google: {
      auth: { OAuth2: class { setCredentials() {} } },
      gmail: () => ({ users: { messages: { send: async (request) => { raw = request.requestBody.raw; } } } }),
    } };
    return original.call(this, name, ...args);
  };
  try {
    await sendQuoteRequest(validateRequest(input()), { clientId: 'id', clientSecret: 'secret', refreshToken: 'token' });
  } finally {
    Module._load = original;
  }
  const mime = Buffer.from(raw, 'base64url').toString('utf8');
  assert.match(mime, /^To: info@civicpulseservices\.com\r\n/);
  assert.match(mime, /\r\nReply-To: person@example\.com\r\n/);
  const body = Buffer.from(mime.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.match(body, /Security and cleaning\nfor two towers/);
  assert.doesNotMatch(body, /valid-token/);
});

test('public endpoint enforces origin and validation before sending', async () => {
  let sent = 0;
  const implementation = require('./quote-request');
  const stubs = {
    'firebase-admin/app': { initializeApp: () => {} },
    'firebase-admin/firestore': { getFirestore: (id) => { assert.equal(id, 'default'); return mockDb(); } },
    'firebase-admin/auth': { getAuth: () => ({}) },
    'firebase-functions/params': { defineString: () => ({ value: () => '' }), defineSecret: () => ({ value: () => 'secret' }) },
    'firebase-functions/v2/https': { onRequest: (_options, handler) => handler },
    './quotation': {}, './quotation-delivery': {},
    './quote-request': {
      ...implementation,
      verifyTurnstile: async ({ token }) => { if (token !== 'valid-token') { const error = new Error('Verification failed'); error.status = 400; throw error; } },
      sendQuoteRequest: async () => { sent += 1; },
    },
  };
  const exports = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8'), {
    exports, Buffer, console, URL,
    require: (name) => stubs[name] || require(name),
  });
  const call = async (origin, body, method = 'POST') => {
    const req = { method, body, ip: '192.0.2.1', get: (name) => name === 'origin' ? origin : '' };
    const res = {
      statusCode: 200, headers: {},
      set(name, value) { this.headers[name] = value; return this; },
      status(value) { this.statusCode = value; return this; },
      json(value) { this.body = value; return this; },
      send(value) { this.body = value; return this; },
    };
    await exports.quoteRequest(req, res);
    return res;
  };
  assert.equal((await call('https://evil.example', input())).statusCode, 403);
  assert.equal((await call('https://civicpulseservices.com', { ...input(), token: 'bad' })).statusCode, 400);
  assert.equal((await call('https://civicpulseservices.com', { ...input(), email: 'bad' })).statusCode, 400);
  assert.equal((await call('https://civicpulseservices.com', input(), 'OPTIONS')).statusCode, 204);
  assert.equal((await call('https://civicpulseservices.com', input())).body.ok, true);
  assert.equal(sent, 1);
});
