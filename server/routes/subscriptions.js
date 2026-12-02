'use strict';

const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const SubscriptionPlan = require('../models/SubscriptionPlan');
const StudentSubscription = require('../models/StudentSubscription');
const PaymentTransaction = require('../models/PaymentTransaction');
const { verifyToken, requireStudent } = require('../authMiddleware');
const {
  appBase,
  ensureCatalog,
  createHitpayPaymentRequest,
} = require('../services/hitpayCheckout');

const router = express.Router();

router.get('/plans', async (_req, res) => {
  try {
    await ensureCatalog();
    const plans = await SubscriptionPlan.find({ active: true }).sort({ amount: 1 }).lean();
    res.json({
      success: true,
      plans: plans.map((plan) => ({
        code: plan.code,
        name: plan.name,
        description: plan.description || '',
        amount: plan.amount,
        currency: plan.currency || 'PHP',
        billingInterval: plan.billingInterval,
        durationDays: plan.durationDays,
      })),
    });
  } catch (err) {
    console.error('GET /api/subscriptions/plans', err.message);
    res.status(500).json({ success: false, message: 'Could not load plans' });
  }
});

router.post('/checkout', verifyToken, requireStudent, async (req, res) => {
  try {
    if (mongoose.connection.name !== 'test') {
      return res.status(503).json({ success: false, message: 'Checkout is not available on this database' });
    }
    await ensureCatalog();
    const student = req.student;
    const code = String((req.body && (req.body.planCode || req.body.planId)) || '').trim().toLowerCase();
    const plan = await SubscriptionPlan.findOne({ code, active: true });
    if (!plan) return res.status(404).json({ success: false, message: 'That plan is not available' });
    const email = String(student.email || student.parentEmail || '').trim();
    const name = [student.parentName, student.firstName, student.lastName].map((v) => String(v || '').trim()).filter(Boolean)[0]
      || student.username
      || 'Parent';
    if (!email) return res.status(400).json({ success: false, message: 'Add an email on the student profile before checkout' });

    const referenceNumber = 'remoed-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
    const subscription = await StudentSubscription.create({
      studentId: String(student._id),
      parentName: student.parentName || name,
      parentEmail: email,
      planId: plan._id,
      status: 'PENDING_PAYMENT',
    });
    const transaction = await PaymentTransaction.create({
      subscriptionId: subscription._id,
      provider: 'HITPAY',
      referenceNumber,
      amount: plan.amount,
      currency: plan.currency || 'PHP',
      status: 'PENDING',
    });
    let created;
    try {
      created = await createHitpayPaymentRequest({
        amount: plan.amount,
        currency: plan.currency || 'PHP',
        purpose: plan.name + ' — ' + (plan.description || 'RemoEd live lessons'),
        referenceNumber,
        redirectUrl: appBase() + '/subscription/status?ref=' + encodeURIComponent(referenceNumber),
        email,
        name,
      });
    } catch (err) {
      transaction.status = 'FAILED';
      await transaction.save();
      subscription.status = 'FAILED';
      await subscription.save();
      return res.status(err.status || 502).json({ success: false, message: err.message || 'HitPay could not start checkout' });
    }
    transaction.hitpayPaymentRequestId = created.paymentRequestId;
    transaction.checkoutUrl = created.checkoutUrl;
    await transaction.save();
    subscription.lastPaymentRequestId = created.paymentRequestId;
    await subscription.save();
    res.json({
      success: true,
      checkoutUrl: created.checkoutUrl,
      paymentRequestId: created.paymentRequestId,
      referenceNumber,
    });
  } catch (err) {
    console.error('POST /api/subscriptions/checkout', err.message);
    res.status(500).json({ success: false, message: 'Could not start checkout' });
  }
});

router.get('/my-status', verifyToken, requireStudent, async (req, res) => {
  try {
    const studentId = String(req.student._id);
    const subs = await StudentSubscription.find({ studentId }).sort({ createdAt: -1 }).limit(10).populate('planId').lean();
    const ids = subs.map((row) => row._id);
    const payments = await PaymentTransaction.find({ subscriptionId: { $in: ids } }).sort({ createdAt: -1 }).limit(20).lean();
    const current = subs.find((row) => row.status === 'ACTIVE') || subs[0] || null;
    res.json({
      success: true,
      subscription: current
        ? {
            status: current.status,
            plan: current.planId && current.planId.name ? current.planId.name : '',
            currentPeriodStart: current.currentPeriodStart,
            currentPeriodEnd: current.currentPeriodEnd,
            lastPaidAt: current.lastPaidAt,
          }
        : null,
      payments: payments.map((row) => ({
        referenceNumber: row.referenceNumber,
        amount: row.amount,
        currency: row.currency,
        status: row.status,
        createdAt: row.createdAt,
      })),
    });
  } catch (err) {
    console.error('GET /api/subscriptions/my-status', err.message);
    res.status(500).json({ success: false, message: 'Could not load subscription status' });
  }
});

module.exports = router;
