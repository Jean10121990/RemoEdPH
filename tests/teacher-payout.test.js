'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseWiseQuote, SUPPORTED_CURRENCIES, RELEASE_NOTE } = require('../server/services/teacherPayoutService');

test('a Wise quote uses the BALANCE fee and does not invent a rate', () => {
  const parsed = parseWiseQuote({
    id: 'quote-1',
    rate: 0.31,
    paymentOptions: [
      { payIn: 'BANK_TRANSFER', disabled: false, fee: { total: 99 }, targetAmount: 1 },
      { payIn: 'BALANCE', disabled: false, fee: { total: 48.5 }, targetAmount: 310, estimatedDelivery: '2026-12-03' },
    ],
  });
  assert.equal(parsed.quoteId, 'quote-1');
  assert.equal(parsed.feePhp, 48.5);
  assert.equal(parsed.netTargetAmount, 310);
  assert.equal(parsed.rate, 0.31);
  assert.equal(parsed.estimatedDelivery, '2026-12-03');
});

test('supported payout currencies include the teacher channels', () => {
  ['PHP', 'USD', 'EUR', 'ZAR', 'TRY', 'XAF'].forEach((code) => {
    assert.equal(SUPPORTED_CURRENCIES.indexOf(code) >= 0, true);
  });
  assert.match(RELEASE_NOTE, /Pending Admin Approval/);
  assert.equal(RELEASE_NOTE.includes('WISE_API_TOKEN'), false);
});
