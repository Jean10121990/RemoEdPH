'use strict';

const express = require('express');
const {
  verifyToken,
  requireTeacher,
  verifyAdminApiAuth,
  requireAdmin,
  requireAdminTwoFactorSatisfied,
  requireAdminSessionValid,
  requirePermission,
} = require('../authMiddleware');
const {
  SUPPORTED_CURRENCIES,
  RELEASE_NOTE,
  MIN_WITHDRAW_PHP,
  saveMethod,
  requestWithdraw,
  listMine,
  listAdmin,
  review,
  wiseQuote,
  publicProfile,
  forgetStoredPayoutDetails,
} = require('../services/teacherPayoutService');
const Teacher = require('../models/Teacher');
const { notifyTeacher } = require('../services/notifyService');

const teacherRouter = express.Router();
const adminRouter = express.Router();

function teacherIdFrom(req) {
  return String((req.teacher && req.teacher.teacherId) || (req.user && req.user.teacherId) || '').trim();
}

function adminName(req) {
  const user = req.user || {};
  return user.username || user.email || 'admin';
}

teacherRouter.get('/config', verifyToken, requireTeacher, async (req, res) => {
  await forgetStoredPayoutDetails(teacherIdFrom(req));
  const teacher = await Teacher.findOne({ teacherId: teacherIdFrom(req) }).select('payoutProfile availableBalance pendingWithdrawalBalance');
  res.json({
    success: true,
    methods: ['MARIBANK', 'WISE'],
    currencies: SUPPORTED_CURRENCIES,
    minWithdrawPhp: MIN_WITHDRAW_PHP,
    mariBankFeePhp: 0,
    releasePolicy: RELEASE_NOTE,
    profile: teacher ? publicProfile(teacher) : null,
    availableBalance: teacher ? teacher.availableBalance || 0 : 0,
    pendingWithdrawalBalance: teacher ? teacher.pendingWithdrawalBalance || 0 : 0,
  });
});

teacherRouter.post('/method', verifyToken, requireTeacher, async (req, res) => {
  const result = await saveMethod(teacherIdFrom(req), req.body || {});
  if (!result.ok) return res.status(result.status || 400).json({ success: false, message: result.message });
  res.json({ success: true, profile: result.profile, availableBalance: result.availableBalance });
});

teacherRouter.post('/wise-quote', verifyToken, requireTeacher, async (req, res) => {
  const targetCurrency = String((req.body && req.body.targetCurrency) || '').trim().toUpperCase();
  const grossPhpAmount = Number(req.body && req.body.grossPhpAmount);
  if (SUPPORTED_CURRENCIES.indexOf(targetCurrency) === -1) {
    return res.status(400).json({ success: false, message: 'Choose a supported Wise currency.' });
  }
  if (!Number.isFinite(grossPhpAmount) || grossPhpAmount <= 0) {
    return res.status(400).json({ success: false, message: 'Enter a payout amount in PHP.' });
  }
  const quoted = await wiseQuote(targetCurrency, grossPhpAmount);
  if (!quoted.ok) return res.status(quoted.status || 502).json({ success: false, message: quoted.message });
  res.json({
    success: true,
    quoteId: quoted.quote.quoteId,
    rate: quoted.quote.rate,
    feePhp: quoted.quote.feePhp,
    netTargetAmount: quoted.quote.netTargetAmount,
    estimatedDelivery: quoted.quote.estimatedDelivery,
    sourceCurrency: 'PHP',
    targetCurrency,
  });
});

teacherRouter.post('/withdraw', verifyToken, requireTeacher, async (req, res) => {
  const body = req.body || {};
  const result = await requestWithdraw({
    teacherId: teacherIdFrom(req),
    grossPhpAmount: body.grossPhpAmount,
    paymentId: body.paymentId,
    methodType: body.methodType,
    targetCurrency: body.targetCurrency,
    accountHolderName: body.accountHolderName || body.accountName,
    accountNumber: body.accountNumber,
    recipientId: body.recipientId,
  });
  if (!result.ok) return res.status(result.status || 400).json({ success: false, message: result.message, code: result.code });
  try {
    await notifyTeacher(
      teacherIdFrom(req),
      'salary',
      'Withdrawal of ₱' + Number(result.request.grossPhpAmount).toFixed(2) + ' is Pending Admin Approval.'
    );
  } catch (_err) { /* notice only */ }
  res.json({
    success: true,
    message: 'Your withdrawal is Pending Admin Approval. It is not paid until an admin releases it.',
    request: result.request,
    availableBalance: result.availableBalance,
    pendingWithdrawalBalance: result.pendingWithdrawalBalance,
  });
});

teacherRouter.get('/my-requests', verifyToken, requireTeacher, async (req, res) => {
  const result = await listMine(teacherIdFrom(req));
  if (!result.ok) return res.status(result.status || 400).json({ success: false, message: result.message });
  res.json({ success: true, ...result });
});

const adminChain = [
  verifyAdminApiAuth,
  requireAdmin,
  requireAdminTwoFactorSatisfied,
  requireAdminSessionValid,
];

adminRouter.get('/', adminChain, requirePermission('acct:payroll_view'), async (req, res) => {
  const requests = await listAdmin(req.query.status || '');
  res.json({ success: true, requests });
});

adminRouter.patch('/:id/approve', adminChain, requirePermission('acct:payroll_dispense'), async (req, res) => {
  const result = await review(req.params.id, 'approve', adminName(req), req.body && req.body.adminRemarks);
  if (!result.ok) return res.status(result.status || 400).json({ success: false, message: result.message });
  res.json({ success: true, request: result.request });
});

adminRouter.patch('/:id/mark-paid', adminChain, requirePermission('acct:payroll_dispense'), async (req, res) => {
  const result = await review(req.params.id, 'paid', adminName(req), req.body && req.body.adminRemarks);
  if (!result.ok) return res.status(result.status || 400).json({ success: false, message: result.message });
  res.json({ success: true, request: result.request });
});

adminRouter.patch('/:id/reject', adminChain, requirePermission('acct:payroll_dispense'), async (req, res) => {
  const result = await review(req.params.id, 'reject', adminName(req), req.body && req.body.adminRemarks);
  if (!result.ok) return res.status(result.status || 400).json({ success: false, message: result.message });
  res.json({ success: true, request: result.request });
});

module.exports = { teacherRouter, adminRouter };
