'use strict';

const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const Affiliate = require('./models/Affiliate');
const Referral = require('./models/Referral');
const ReferralLinkClick = require('./models/ReferralLinkClick');
const AffiliateRecurringLedger = require('./models/AffiliateRecurringLedger');
const Student = require('./models/Student');
const { verifyToken } = require('./authMiddleware');
const { getJwtSecret } = require('./config/jwtSecret');
const { enrollLinkForSlug, ensureRandomAffiliateSlug } = require('./utils/affiliateReferralSlug');
const { studentLooksPaid, ensureAffiliateRecurringLedger } = require('./utils/awardReferralCommission');
const { phYyyymm, AFFILIATE_MONTHLY_PCT, affiliatePlanMonths } = require('./utils/affiliateRecurring');
const { sendAffiliateCredentialsEmail } = require('./emailService');
const { passwordResetLimiter } = require('./middleware/apiRateLimits');

const RECURRING_PCT_LABEL = `${Math.round(AFFILIATE_MONTHLY_PCT * 100)}%`;

const router = express.Router();
const JWT_SECRET = getJwtSecret();
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

function requireAffiliate(req, res, next) {
  const role = String(req.user && (req.user.role || req.user.userType) || '')
    .trim()
    .toLowerCase();
  if (role !== 'affiliate' || !req.user.affiliateId) {
    return res.status(403).json({
      success: false,
      error: 'Affiliate token required.',
      code: 'WRONG_PORTAL_TOKEN',
    });
  }
  return next();
}

function studentInitials(name, username) {
  const n = String(name || '').trim();
  if (n) {
    const parts = n.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return n.slice(0, 2).toUpperCase();
  }
  return String(username || 'ST').slice(0, 2).toUpperCase();
}

router.post('/login', async (req, res) => {
  try {
    const username = String((req.body && req.body.username) || '').trim().toLowerCase();
    const password = String((req.body && req.body.password) || '');
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username and password are required' });
    }

    const affiliate = await Affiliate.findOne({
      $or: [{ username }, { email: username }],
    });
    if (!affiliate || !affiliate.passwordHash) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
    if (affiliate.status !== 'active') {
      return res.status(403).json({
        success: false,
        message:
          affiliate.status === 'pending'
            ? 'Your affiliate account is pending activation.'
            : affiliate.status === 'suspended'
              ? 'Your affiliate account is suspended.'
              : 'Your affiliate account is inactive.',
      });
    }

    const ok = await bcrypt.compare(password, affiliate.passwordHash);
    if (!ok) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    await ensureRandomAffiliateSlug(affiliate);

    // First successful sign-in: email username + password so the affiliate has a record.
    if (!affiliate.credentialsEmailedAt && affiliate.email) {
      try {
        const mail = await sendAffiliateCredentialsEmail({
          to: affiliate.email,
          name: affiliate.name,
          username: affiliate.username,
          password,
          reason: 'first_login',
        });
        if (mail && mail.success) {
          affiliate.credentialsEmailedAt = new Date();
          await affiliate.save();
        } else {
          console.warn(
            'Affiliate first-login credentials email not sent:',
            (mail && mail.error) || 'unknown'
          );
        }
      } catch (mailErr) {
        console.warn('Affiliate first-login credentials email error:', mailErr.message || mailErr);
      }
    }

    const token = jwt.sign(
      {
        username: affiliate.username,
        affiliateId: String(affiliate._id),
        role: 'affiliate',
        userType: 'affiliate',
      },
      JWT_SECRET,
      { expiresIn: JWT_EXPIRES_IN }
    );

    res.json({
      success: true,
      token,
      affiliateId: String(affiliate._id),
      name: affiliate.name,
      referralSlug: affiliate.referralSlug,
    });
  } catch (err) {
    console.error('Affiliate login error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

router.get('/me', verifyToken, requireAffiliate, async (req, res) => {
  try {
    let affiliate = await Affiliate.findById(req.user.affiliateId);
    if (!affiliate) {
      return res.status(404).json({ success: false, message: 'Affiliate not found' });
    }
    affiliate = await ensureRandomAffiliateSlug(affiliate);
    const origin = `${req.protocol}://${req.get('host')}` || 'https://remoedph.com';
    res.json({
      success: true,
      affiliate: {
        name: affiliate.name,
        email: affiliate.email || '',
        phone: affiliate.phone || '',
        username: affiliate.username,
        referralSlug: affiliate.referralSlug,
        status: affiliate.status,
        christianValuesBackground: !!affiliate.christianValuesBackground,
      },
      enrollLink: enrollLinkForSlug(affiliate.referralSlug, 'https://remoedph.com'),
      enrollLinkLocal: enrollLinkForSlug(affiliate.referralSlug, origin),
    });
  } catch (err) {
    console.error('Affiliate me error:', err);
    res.status(500).json({ success: false, message: 'Failed to load profile' });
  }
});

/** Affiliate changes their own password (current password required). */
router.post('/change-password', verifyToken, requireAffiliate, async (req, res) => {
  try {
    const currentPassword = String((req.body && req.body.currentPassword) || '');
    const newPassword = String((req.body && req.body.newPassword) || '');
    if (!currentPassword || !newPassword) {
      return res.status(400).json({
        success: false,
        message: 'Current password and new password are required',
      });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'New password must be at least 8 characters',
      });
    }
    const affiliate = await Affiliate.findById(req.user.affiliateId);
    if (!affiliate || !affiliate.passwordHash) {
      return res.status(404).json({ success: false, message: 'Affiliate not found' });
    }
    const ok = await bcrypt.compare(currentPassword, affiliate.passwordHash);
    if (!ok) {
      return res.status(400).json({ success: false, message: 'Current password is incorrect' });
    }
    if (await bcrypt.compare(newPassword, affiliate.passwordHash)) {
      return res.status(400).json({
        success: false,
        message: 'New password must be different from the current password',
      });
    }
    affiliate.passwordHash = await bcrypt.hash(newPassword, 12);
    await affiliate.save();

    // Email username + new password so the affiliate has an updated record.
    let emailSent = false;
    if (affiliate.email) {
      try {
        const mail = await sendAffiliateCredentialsEmail({
          to: affiliate.email,
          name: affiliate.name,
          username: affiliate.username,
          password: newPassword,
          reason: 'password_change',
        });
        if (mail && mail.success) {
          emailSent = true;
          if (!affiliate.credentialsEmailedAt) {
            affiliate.credentialsEmailedAt = new Date();
            await affiliate.save();
          }
        } else {
          console.warn(
            'Affiliate change-password credentials email not sent:',
            (mail && mail.error) || 'unknown'
          );
        }
      } catch (mailErr) {
        console.warn('Affiliate change-password credentials email error:', mailErr.message || mailErr);
      }
    }

    res.json({
      success: true,
      message: emailSent
        ? 'Password updated. We emailed your username and new password.'
        : 'Password updated. Use the new password next time you sign in.',
      emailSent,
    });
  } catch (err) {
    console.error('Affiliate change-password error:', err);
    res.status(500).json({ success: false, message: 'Could not update password' });
  }
});

router.get('/dashboard', verifyToken, requireAffiliate, async (req, res) => {
  try {
    const affiliateId = String(req.user.affiliateId);
    let affiliate = await Affiliate.findById(affiliateId);
    if (!affiliate || affiliate.status !== 'active') {
      return res.status(403).json({ success: false, message: 'Affiliate account not active' });
    }
    affiliate = await ensureRandomAffiliateSlug(affiliate);

    const slug = String(affiliate.referralSlug || '');
    const clickCodes = [slug]
      .concat(affiliate.previousReferralSlugs || [])
      .map((value) => String(value || '').trim())
      .filter(Boolean);
    const [referrals, clickRows, ledgerRows] = await Promise.all([
      Referral.find({ ownerType: 'affiliate', ownerId: affiliateId })
        .sort({ updatedAt: -1 })
        .lean(),
      clickCodes.length
        ? ReferralLinkClick.find({ referralCode: { $in: clickCodes } }).select('clickCount').lean()
        : [],
      AffiliateRecurringLedger.find({ affiliateId }).sort({ yyyymm: -1, createdAt: -1 }).lean(),
    ]);

    // Best-effort: refresh current-month recurring for still-active successful referrals
    const thisMonth = phYyyymm();
    for (const ref of referrals) {
      if (ref.status !== 'successful' || !ref.recurringActive) continue;
      try {
        const student = await Student.findById(ref.studentId)
          .select('subscriptionPlan isSubscribed paymentStatus subscriptionStatus accountStatus creditHistory')
          .lean();
        if (!student || !studentLooksPaid(student)) {
          if (ref.recurringActive) {
            await Referral.updateOne({ _id: ref._id }, { $set: { recurringActive: false } });
            ref.recurringActive = false;
          }
          continue;
        }
        await ensureAffiliateRecurringLedger(student, {
          ownerType: 'affiliate',
          ownerId: affiliateId,
        }, {
          amountPaid: Number(ref.amountPaid) || 0,
          plan: ref.subscriptionPlan || student.subscriptionPlan || '',
          startYyyymm: phYyyymm(new Date(ref.createdAt || ref.updatedAt || Date.now())),
        });
      } catch (_e) {
        /* non-fatal */
      }
    }

    const freshLedger = await AffiliateRecurringLedger.find({ affiliateId })
      .sort({ yyyymm: -1, createdAt: -1 })
      .lean();

    const activeRefs = referrals.filter(
      (r) => r.status === 'successful' && r.recurringActive === true
    );

    const activeStudents = activeRefs.map((r) => ({
      studentId: r.studentId,
      initials: studentInitials(r.studentName, r.studentId),
      plan: r.subscriptionPlan || '',
      enrolledAt: r.createdAt || r.updatedAt,
      upfrontBonus: Number(r.commissionAmount) || 0,
      recurringStatus: 'Active',
    }));

    const payoutHistory = [];
    for (const r of referrals) {
      if (r.status !== 'successful' || !(Number(r.commissionAmount) > 0)) continue;
      const when = r.updatedAt || r.createdAt || new Date();
      payoutHistory.push({
        date: when,
        yyyymm: phYyyymm(new Date(when)),
        type: 'upfront',
        label: 'Upfront referral bonus',
        amountPhp: Number(r.commissionAmount) || 0,
        studentId: r.studentId,
        initials: studentInitials(r.studentName, r.studentId),
        plan: r.subscriptionPlan || '',
      });
    }
    for (const row of freshLedger) {
      const planLabel = String(row.planType || '').trim();
      const planMonths = planLabel ? affiliatePlanMonths(planLabel) : 0;
      payoutHistory.push({
        date: row.createdAt || new Date(),
        yyyymm: row.yyyymm,
        type: 'recurring',
        label: planMonths === 1
          ? `${RECURRING_PCT_LABEL} of ${planLabel} (paid month only)`
          : planLabel
            ? `${RECURRING_PCT_LABEL} monthly recurring (${planLabel})`
            : `${RECURRING_PCT_LABEL} monthly recurring`,
        amountPhp: Number(row.amountPhp) || 0,
        studentId: row.studentId,
        initials: studentInitials('', row.studentId),
        plan: row.planType || '',
      });
    }
    payoutHistory.sort((a, b) => new Date(b.date) - new Date(a.date));

    const monthUpfront = payoutHistory
      .filter((p) => p.type === 'upfront' && p.yyyymm === thisMonth)
      .reduce((s, p) => s + (Number(p.amountPhp) || 0), 0);
    const monthRecurring = freshLedger
      .filter((p) => p.yyyymm === thisMonth)
      .reduce((s, p) => s + (Number(p.amountPhp) || 0), 0);

    const balance = await affiliateBalancePhp(affiliate);
    res.json({
      success: true,
      balance,
      affiliate: {
        name: affiliate.name,
        email: affiliate.email,
        phone: affiliate.phone || '',
        referralSlug: slug,
        profileComplete: !!(String(affiliate.name || '').trim() && String(affiliate.email || '').trim() && String(affiliate.phone || '').trim()),
      },
      enrollLink: enrollLinkForSlug(slug, 'https://remoedph.com'),
      metrics: {
        linkClicks: (clickRows || []).reduce((sum, row) => sum + (Number(row.clickCount) || 0), 0),
        activeEnrolledStudents: activeStudents.length,
        estimatedMonthlyEarnings: Math.round((monthUpfront + monthRecurring) * 100) / 100,
        thisMonthUpfront: monthUpfront,
        thisMonthRecurring: monthRecurring,
      },
      activeStudents,
      payoutHistory,
      withdrawalHistory: (affiliate.withdrawals || [])
        .slice()
        .sort((a, b) => new Date(b.paidAt || b.requestedAt || 0) - new Date(a.paidAt || a.requestedAt || 0))
        .map((w) => ({
          id: String(w._id || ''),
          amountPhp: Number(w.amountPhp) || 0,
          method: w.method || '',
          status: w.status === 'paid' ? 'sent' : 'processing',
          requestedAt: w.requestedAt || null,
          paidAt: w.paidAt || null,
          payoutDate: w.payoutDate || '',
        })),
    });
  } catch (err) {
    console.error('Affiliate dashboard error:', err);
    res.status(500).json({ success: false, message: 'Failed to load dashboard' });
  }
});

const { affiliateBalancePhp, nextAffiliatePayoutDate, publicAffiliateName } = require('./utils/affiliateBalance');
const { sendWithdrawalEmailToAccounting } = require('./services/payrollWithdrawService');

router.get('/leaderboard', verifyToken, requireAffiliate, async (req, res) => {
  try {
    const thisMonth = phYyyymm();
    const start = new Date(`${thisMonth}-01T00:00:00+08:00`);
    const rows = await Referral.aggregate([
      {
        $match: {
          ownerType: 'affiliate',
          status: 'successful',
          updatedAt: { $gte: start },
        },
      },
      { $group: { _id: '$ownerId', paidReferrals: { $sum: 1 } } },
      { $sort: { paidReferrals: -1, _id: 1 } },
    ]);
    const ids = rows.map((r) => r._id).filter(Boolean);
    const people = await Affiliate.find({ _id: { $in: ids } }).select('name').lean();
    const names = new Map(people.map((p) => [String(p._id), publicAffiliateName(p.name)]));
    const board = rows.map((r, i) => ({
      rank: i + 1,
      name: names.get(String(r._id)) || 'Affiliate',
      paidReferrals: r.paidReferrals,
      isYou: String(r._id) === String(req.user.affiliateId),
    }));
    const mine = board.find((r) => r.isYou) || null;
    res.json({ success: true, month: thisMonth, leaders: board.slice(0, 10), mine });
  } catch (err) {
    console.error('Affiliate leaderboard error:', err);
    res.status(500).json({ success: false, message: 'Failed to load leaderboard' });
  }
});

router.post('/withdraw', verifyToken, requireAffiliate, async (req, res) => {
  try {
    const affiliate = await Affiliate.findById(req.user.affiliateId);
    if (!affiliate || affiliate.status !== 'active') {
      return res.status(403).json({ success: false, message: 'Affiliate account not active' });
    }
    const amount = Math.round(Number(req.body && req.body.amountPhp) * 100) / 100;
    const method = String((req.body && req.body.method) || '').toLowerCase();
    const accountName = String((req.body && req.body.accountName) || '').trim();
    const qrCode = String((req.body && req.body.qrCode) || '');
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: 'Enter an amount greater than 0' });
    }
    const channel = method === 'wise' ? 'Wise' : method === 'maribank' ? 'MariBank' : method === 'gcash' ? 'GCash' : method === 'bank' ? 'Bank' : '';
    if (!channel) {
      return res.status(400).json({ success: false, message: 'Choose MariBank or Wise' });
    }
    if (accountName.length < 2) {
      return res.status(400).json({ success: false, message: 'Account name is required' });
    }
    const { parsePayoutQr } = require('./services/payrollWithdrawService');
    const qr = parsePayoutQr(qrCode);
    if (!qr.ok) {
      return res.status(400).json({ success: false, message: qr.message });
    }
    const balance = await affiliateBalancePhp(affiliate);
    if (amount > balance.availablePhp) {
      return res.status(400).json({
        success: false,
        message: 'Amount is higher than your available balance',
        availablePhp: balance.availablePhp,
      });
    }
    const payoutDate = nextAffiliatePayoutDate();
    affiliate.payoutMethod = method;
    affiliate.payoutAccountName = '';
    affiliate.payoutAccountNumber = '';
    affiliate.payoutBankName = '';
    affiliate.withdrawals.push({
      amountPhp: amount,
      method,
      accountName,
      accountNumber: '',
      bankName: channel,
      qrCode,
      status: 'requested',
      requestedAt: new Date(),
      payoutDate,
    });
    await affiliate.save();
    const mailed = await sendWithdrawalEmailToAccounting({
      roleLabel: 'Affiliate',
      displayName: affiliate.name,
      username: affiliate.username,
      email: affiliate.email,
      amount,
      periodLabel: payoutDate,
      bankName: channel,
      accountName,
      qrDataUrl: qrCode,
    });
    if (!mailed || !mailed.success) {
      affiliate.withdrawals.pop();
      await affiliate.save();
      return res.status(502).json({
        success: false,
        message: 'Could not email the QR code to support. Nothing was submitted. Try again.',
      });
    }
    res.json({ success: true, nextPayoutDate: payoutDate, availablePhp: balance.availablePhp - amount });
  } catch (err) {
    console.error('Affiliate withdraw error:', err);
    res.status(500).json({ success: false, message: 'Could not request withdrawal' });
  }
});

router.get('/kit', verifyToken, requireAffiliate, async (_req, res) => {
  const Post = require('./models/Post');
  const posts = await Post.find({ affiliateKit: true }).sort({ updatedAt: -1 }).limit(40).select('body language mediaPath').lean();
  res.json({ success: true, posts });
});

/** Public. Creates a new password and emails it to the affiliate's registered address. */
router.post('/forgot-password', passwordResetLimiter, async (req, res) => {
  const generic = {
    success: true,
    message: 'If that account is active, we emailed a new password to the registered address.',
  };
  try {
    const key = String((req.body && (req.body.email || req.body.username)) || '')
      .trim()
      .toLowerCase();
    if (!key) {
      return res.status(400).json({ success: false, message: 'Enter your username or email' });
    }
    const affiliate = await Affiliate.findOne({
      status: 'active',
      $or: [{ email: key }, { username: key }],
    });
    if (!affiliate || !affiliate.email) return res.json(generic);
    const password = crypto.randomBytes(9).toString('base64url');
    const mail = await sendAffiliateCredentialsEmail({
      to: affiliate.email,
      name: affiliate.name,
      username: affiliate.username,
      password,
      reason: 'password_reset',
    });
    if (!mail || !mail.success) {
      console.warn('Affiliate forgot-password email not sent:', (mail && mail.error) || 'unknown');
      return res.json(generic);
    }
    affiliate.passwordHash = await bcrypt.hash(password, 12);
    affiliate.credentialsEmailedAt = new Date();
    await affiliate.save();
    return res.json(generic);
  } catch (err) {
    console.error('Affiliate forgot-password error:', err);
    return res.status(500).json({ success: false, message: 'Could not reset the password' });
  }
});

module.exports = router;
