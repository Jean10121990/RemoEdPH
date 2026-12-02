'use strict';

const crypto = require('crypto');
const axios = require('axios');
const mongoose = require('mongoose');
const SubscriptionPlan = require('../models/SubscriptionPlan');
const { planCreditsMap } = require('../config/planCredits');

const PHP_PER_CLASS_BY_PLAN = { spark: 350, steady: 340, scholar: 330, summit: 320 };

const PLAN_DAYS = { spark: 30, steady: 90, scholar: 180, summit: 365 };

function hitpayApiBase() {
  const raw = String(process.env.HITPAY_API_BASE_URL || 'https://api.sandbox.hit-pay.com')
    .trim()
    .replace(/\/+$/, '');
  return raw.replace(/\/v1$/i, '');
}

function appBase() {
  const raw = String(process.env.APP_BASE_URL || 'https://remoedph.com').trim().replace(/\/+$/, '');
  if (/^https:\/\/(www\.)?remoedph\.com$/i.test(raw)) return raw;
  return 'https://remoedph.com';
}

function verifyHitpaySignature(rawBody, header) {
  const salt = String(process.env.HITPAY_WEBHOOK_SALT || '');
  const given = String(header || '').trim();
  if (!salt || !given || !rawBody) return false;
  const expected = crypto.createHmac('sha256', salt).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(given.toLowerCase());
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function ensureCatalog() {
  if (mongoose.connection.name !== 'test') return;
  const existing = await SubscriptionPlan.countDocuments();
  if (existing > 0) return;
  const rows = Object.entries(planCreditsMap()).map(([code, row]) => {
    const perClass = PHP_PER_CLASS_BY_PLAN[code] || 350;
    return {
      code,
      name: row.label,
      description: row.bundleName + ' — ' + row.credits + ' live lessons',
      amount: Number((perClass * row.credits).toFixed(2)),
      currency: 'PHP',
      billingInterval: 'PACKAGE',
      durationDays: PLAN_DAYS[code] || row.months * 30,
      active: true,
    };
  });
  await SubscriptionPlan.insertMany(rows);
}

async function createHitpayPaymentRequest(fields) {
  const key = String(process.env.HITPAY_API_KEY || '').trim();
  if (!key) {
    const err = new Error('HitPay is not configured');
    err.status = 500;
    throw err;
  }
  const body = new URLSearchParams();
  body.set('amount', Number(fields.amount).toFixed(2));
  body.set('currency', fields.currency || 'PHP');
  body.set('purpose', String(fields.purpose || 'RemoEd plan').slice(0, 255));
  body.set('reference_number', fields.referenceNumber);
  body.set('redirect_url', fields.redirectUrl);
  body.set('email', fields.email);
  body.set('name', fields.name);
  let response;
  try {
    response = await axios.post(hitpayApiBase() + '/v1/payment-requests', body.toString(), {
      headers: {
        'X-BUSINESS-API-KEY': key,
        'X-Requested-With': 'XMLHttpRequest',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      timeout: 20000,
    });
  } catch (err) {
    const status = err.response && err.response.status;
    console.error('HitPay payment request failed', status || err.message);
    const detail = err.response && err.response.data && (err.response.data.message || err.response.data.error);
    const wrapped = new Error(detail ? String(detail).slice(0, 180) : 'HitPay could not start checkout');
    wrapped.status = status && status < 500 ? 400 : 502;
    throw wrapped;
  }
  const data = response.data || {};
  const paymentRequestId = String(data.id || '');
  const checkoutUrl = String(data.url || data.checkout_url || '');
  if (!paymentRequestId || !checkoutUrl) {
    const err = new Error('HitPay did not return a checkout link');
    err.status = 502;
    throw err;
  }
  return { paymentRequestId, checkoutUrl };
}

function paymentCompleted(payload) {
  const status = String(
    (payload && (payload.status || payload.payment_status || payload.state)) || ''
  ).toLowerCase();
  return status === 'completed' || status === 'succeeded' || status === 'paid' || status === 'success';
}

module.exports = {
  PLAN_DAYS,
  hitpayApiBase,
  appBase,
  verifyHitpaySignature,
  ensureCatalog,
  createHitpayPaymentRequest,
  paymentCompleted,
};
