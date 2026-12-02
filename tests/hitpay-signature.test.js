'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { verifyHitpaySignature, paymentCompleted, hitpayApiBase } = require('../server/services/hitpayCheckout');

test('HitPay signature matches the raw JSON body', () => {
  const salt = 'test-salt-only';
  const prev = process.env.HITPAY_WEBHOOK_SALT;
  process.env.HITPAY_WEBHOOK_SALT = salt;
  const raw = Buffer.from('{"status":"completed","reference_number":"remoed-1"}');
  const good = crypto.createHmac('sha256', salt).update(raw).digest('hex');
  assert.equal(verifyHitpaySignature(raw, good), true);
  assert.equal(verifyHitpaySignature(raw, 'nope'), false);
  process.env.HITPAY_WEBHOOK_SALT = prev;
});

test('completed statuses are recognized and the API base is not doubled', () => {
  assert.equal(paymentCompleted({ status: 'completed' }), true);
  assert.equal(paymentCompleted({ status: 'pending' }), false);
  const prev = process.env.HITPAY_API_BASE_URL;
  process.env.HITPAY_API_BASE_URL = 'https://api.sandbox.hit-pay.com/v1';
  assert.equal(hitpayApiBase(), 'https://api.sandbox.hit-pay.com');
  process.env.HITPAY_API_BASE_URL = prev;
});
