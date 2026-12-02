'use strict';

const Referral = require('../models/Referral');
const AffiliateRecurringLedger = require('../models/AffiliateRecurringLedger');

/** Affiliates may request a payout any day. Teachers and admins stay on the salary cut-off. */
function nextAffiliatePayoutDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  const d = parts.find((p) => p.type === 'day').value;
  return `${y}-${m}-${d}`;
}

async function affiliateBalancePhp(affiliate) {
  const affiliateId = String(affiliate._id || affiliate.id || '');
  const [refs, ledger] = await Promise.all([
    Referral.find({ ownerType: 'affiliate', ownerId: affiliateId, status: 'successful' })
      .select('commissionAmount')
      .lean(),
    AffiliateRecurringLedger.find({ affiliateId }).select('amountPhp').lean(),
  ]);
  const upfront = refs.reduce((s, r) => s + (Number(r.commissionAmount) || 0), 0);
  const recurring = ledger.reduce((s, r) => s + (Number(r.amountPhp) || 0), 0);
  const paid = (affiliate.withdrawals || [])
    .filter((w) => w.status === 'paid' || w.status === 'requested')
    .reduce((s, w) => s + (Number(w.amountPhp) || 0), 0);
  return {
    earnedPhp: Math.round((upfront + recurring) * 100) / 100,
    reservedPhp: Math.round(paid * 100) / 100,
    availablePhp: Math.round((upfront + recurring - paid) * 100) / 100,
    nextPayoutDate: nextAffiliatePayoutDate(),
  };
}

function publicAffiliateName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Affiliate';
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[parts.length - 1][0].toUpperCase()}.`;
}

module.exports = {
  nextAffiliatePayoutDate,
  affiliateBalancePhp,
  publicAffiliateName,
};
