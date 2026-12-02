'use strict';

const express = require('express');
const Student = require('../models/Student');
const SubscriptionPlan = require('../models/SubscriptionPlan');
const StudentSubscription = require('../models/StudentSubscription');
const PaymentTransaction = require('../models/PaymentTransaction');
const { applyExistingStudentPurchase } = require('../services/paymongoCreditApply');
const { verifyHitpaySignature, paymentCompleted, PLAN_DAYS } = require('../services/hitpayCheckout');

const router = express.Router();

function rawBuffer(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (req.rawBody && Buffer.isBuffer(req.rawBody)) return req.rawBody;
  return Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
}

router.post('/', async (req, res) => {
  const raw = rawBuffer(req);
  const signature = req.get('Hitpay-Signature') || req.get('hitpay-signature') || '';
  if (!verifyHitpaySignature(raw, signature)) {
    return res.status(401).json({ success: false, message: 'Invalid signature' });
  }
  let payload = {};
  try {
    payload = JSON.parse(raw.toString('utf8') || '{}');
  } catch (_err) {
    return res.status(400).json({ success: false, message: 'Webhook body must be JSON' });
  }
  if (!paymentCompleted(payload)) {
    return res.json({ success: true, ignored: true });
  }
  const paymentRequestId = String(payload.payment_request_id || payload.id || '');
  const referenceNumber = String(payload.reference_number || payload.reference || '');
  const transaction = await PaymentTransaction.findOne(
    paymentRequestId
      ? { $or: [{ hitpayPaymentRequestId: paymentRequestId }, { referenceNumber }] }
      : { referenceNumber }
  );
  if (!transaction) return res.status(404).json({ success: false, message: 'Payment not found' });
  if (transaction.status === 'COMPLETED') return res.json({ success: true, duplicate: true });

  const subscription = await StudentSubscription.findById(transaction.subscriptionId);
  if (!subscription) return res.status(404).json({ success: false, message: 'Subscription not found' });
  const plan = await SubscriptionPlan.findById(subscription.planId);
  const student = await Student.findById(subscription.studentId);
  if (!student || !plan) {
    return res.status(500).json({ success: false, message: 'Student or plan is not ready for this payment' });
  }
  if (student && plan) {
    const pending = {
      plan: plan.code,
      amount: transaction.amount,
      referralCode: '',
      save: async () => {},
    };
    const applied = await applyExistingStudentPurchase({
      student,
      pending,
      planId: plan.code,
      idempotencyKey: transaction.referenceNumber,
      paymongoPaymentId: transaction.hitpayPaymentRequestId || transaction.referenceNumber,
      checkoutSessionId: transaction.referenceNumber,
      paymongoEventId: 'hitpay',
      paymentMethod: 'hitpay',
    });
    if (!applied.ok) {
      console.error('HitPay credit apply failed', applied.error || '');
      return res.status(500).json({ success: false, message: 'Could not apply the payment yet' });
    }
  }

  const days = (plan && plan.durationDays) || PLAN_DAYS[(plan && plan.code) || ''] || 30;
  const now = new Date();
  const open = await StudentSubscription.findOne({
    studentId: subscription.studentId,
    status: 'ACTIVE',
    currentPeriodEnd: { $gt: now },
    _id: { $ne: subscription._id },
  }).sort({ currentPeriodEnd: -1 });
  const start = open && open.currentPeriodEnd > now ? open.currentPeriodEnd : now;
  const end = new Date(start.getTime() + days * 24 * 60 * 60 * 1000);
  subscription.status = 'ACTIVE';
  subscription.currentPeriodStart = subscription.currentPeriodStart || start;
  subscription.currentPeriodEnd = end;
  subscription.lastPaidAt = now;
  subscription.lastPaymentRequestId = transaction.hitpayPaymentRequestId || subscription.lastPaymentRequestId;
  await subscription.save();
  if (open) {
    open.currentPeriodEnd = end;
    open.lastPaidAt = now;
    await open.save();
  }
  transaction.status = 'COMPLETED';
  transaction.rawWebhookPayload = payload;
  await transaction.save();
  res.json({ success: true });
});

module.exports = router;
