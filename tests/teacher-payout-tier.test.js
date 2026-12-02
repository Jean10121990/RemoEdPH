const test = require('node:test');
const assert = require('node:assert/strict');
const { computeRatePer25Min, PAID_TIER_VALUES } = require('../server/utils/teacherPayoutTier');

test('paid tiers pay half the hourly rate per class', () => {
  assert.deepEqual(PAID_TIER_VALUES, [200, 230, 280]);
  assert.equal(computeRatePer25Min(200, false, false, false), 100);
  assert.equal(computeRatePer25Min(180, false, false, false), 100);
  assert.equal(computeRatePer25Min(230, false, false, false), 115);
  assert.equal(computeRatePer25Min(280, false, false, false), 140);
  assert.equal(computeRatePer25Min(330, false, false, false), 100);
  assert.equal(computeRatePer25Min(200, true, false, false), 105);
});

test('legacy free-trial code 83 stays ₱45 and is not a new assignment rate', () => {
  assert.equal(computeRatePer25Min(83, true, true, true), 45);
});

test('Tier 3 with 22 classes is ₱3,080 at half the hourly rate', () => {
  const perClass = computeRatePer25Min(280, false, false, false);
  const total = Math.round(perClass * 22 * 100) / 100;
  assert.equal(perClass, 140);
  assert.equal(total, 3080);
});
