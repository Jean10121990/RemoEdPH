const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcrypt');
const axios = require('axios');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const Student = require('./models/Student');
const PendingRegistration = require('./models/PendingRegistration');
const QrPaymentClaim = require('./models/QrPaymentClaim');
const { qrClaimLimiter } = require('./middleware/apiRateLimits');

const router = express.Router();
const { getJwtSecret } = require('./config/jwtSecret');
const JWT_SECRET = getJwtSecret();
const { isTokenBlacklisted } = require('./services/jwtBlacklist');
const { normalizePlanId, planCreditsMap } = require('./config/planCredits');
const { ensureFresh, readSetting } = require('./services/siteSettings');
const {
  applyExistingStudentPurchase,
  isPaymongoCheckoutPaid,
  extractPaymentIdFromCheckout,
  summarizeCheckoutPaymentsForLog,
} = require('./services/paymongoCreditApply');

/**
 * If Authorization: Bearer is present, verify JWT. Student tokens populate req.studentFromToken;
 * teacher tokens return 403. Invalid token returns 401. No/invalid header → next() (guest flow).
 */
async function optionalVerifyStudent(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return next();
  }
  const token = authHeader.split(' ')[1];
  if (!token) {
    return next();
  }
  if (await isTokenBlacklisted(token)) {
    return res.status(401).json({ success: false, error: 'Session token has been revoked' });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.studentId) {
      req.studentFromToken = decoded;
    } else if (decoded.teacherId) {
      return res.status(403).json({
        success: false,
        error: 'Please sign in as a student to purchase a plan.'
      });
    }
  } catch (e) {
    return res.status(401).json({ success: false, error: 'Invalid or expired session token' });
  }
  next();
}

/** Require a valid student JWT (for confirm-checkout after PayMongo return). */
async function requireVerifyStudent(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ success: false, error: 'Student login required' });
  }
  const token = authHeader.split(' ')[1];
  if (!token) {
    return res.status(401).json({ success: false, error: 'Student login required' });
  }
  if (await isTokenBlacklisted(token)) {
    return res.status(401).json({ success: false, error: 'Session token has been revoked' });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded.studentId) {
      return res.status(403).json({
        success: false,
        error: 'Please sign in as a student to confirm a plan purchase.',
      });
    }
    req.studentFromToken = decoded;
  } catch (e) {
    return res.status(401).json({ success: false, error: 'Invalid or expired session token' });
  }
  next();
}

function getPaymongoSecretKey() {
  return (
    process.env.PAYMONGO_SECRET_KEY ||
    process.env.PAYMONGO_SECRET_TEST_KEY ||
    process.env.PAYMONGO_SECRET ||
    ''
  );
}

function paymongoAuthHeader(secretKey) {
  return 'Basic ' + Buffer.from(`${secretKey}:`).toString('base64');
}

/** Fallback USD → PHP when the live rate is unavailable. */
const EXCHANGE_RATE_PHP = parseFloat(process.env.EXCHANGE_RATE_PHP) || 60.03;

async function currentPhpRate() {
  try {
    const { getRates } = require('./fxRatesRoutes');
    const data = await getRates();
    const live = Number(data && data.rates && data.rates.PHP);
    if (live > 0) return live;
  } catch (_err) { /* use the fallback */ }
  return EXCHANGE_RATE_PHP;
}

/** 1-month list price. Longer plans step down by ₱10 per class. Not phpPerMonth × months. */
const PHP_PER_MONTH = 7700;
const LIST_PHP_PER_CLASS = 350;
const PHP_PER_CLASS_BY_PLAN = {
  spark: 350,
  steady: 340,
  scholar: 330,
  summit: 320,
};
/** Fallback when the settings cache is empty. Seeded values are $7 and $21. */
const USD_PER_CLASS = 7;
const FOUNDER_DISCOUNT_PER_MONTH = 21;

function phpPerMonth() {
  const n = Number(readSetting('phpPerMonth'));
  return Number.isFinite(n) && n > 0 ? n : PHP_PER_MONTH;
}

function usdPerClass() {
  const n = Number(readSetting('usdPerClass'));
  return Number.isFinite(n) && n > 0 ? n : USD_PER_CLASS;
}

function founderDiscountPerMonth() {
  const n = Number(readSetting('founderDiscountPerMonth'));
  return Number.isFinite(n) && n > 0 ? n : FOUNDER_DISCOUNT_PER_MONTH;
}

function sparkFounderDiscount() {
  const n = Number(readSetting('sparkFounderDiscount'));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function planDescription(plan) {
  const planKey = normalizePlanId(plan);
  const row = planCreditsMap()[planKey];
  if (!row) return 'RemoEd Subscription Plan';
  return `${row.label} Plan`;
}

function computePlanTotals(planId, rate) {
  const planKey = normalizePlanId(planId);
  const row = planCreditsMap()[planKey];
  if (!row) return null;

  const lessonCredits = row.credits;
  const months = row.months;
  const phpRate = Number(rate) > 0 ? Number(rate) : EXCHANGE_RATE_PHP;
  const phpPerClass = PHP_PER_CLASS_BY_PLAN[planKey] || LIST_PHP_PER_CLASS;
  const phpTotal = Number((phpPerClass * lessonCredits).toFixed(2));
  const monthPrice = months > 0 ? Number((phpTotal / months).toFixed(2)) : 0;
  const phpList = Number((LIST_PHP_PER_CLASS * lessonCredits).toFixed(2));
  const phpSave = Number((phpList - phpTotal).toFixed(2));
  const usdTotal = Number((phpTotal / phpRate).toFixed(2));
  const usdList = usdTotal;
  const usdFounderDiscount = 0;
  const perClass = lessonCredits > 0 ? Number((usdTotal / lessonCredits).toFixed(2)) : 0;
  const amountCentavos = Math.round(phpTotal * 100);

  return {
    planId: planKey,
    planName: row.label,
    bundleName: row.bundleName,
    months,
    validityMonths: row.validityMonths,
    lessonCredits,
    credits: lessonCredits,
    phpPerMonth: monthPrice,
    phpPerClass,
    phpList,
    phpSave,
    usdPerClass: perClass,
    usdList,
    usdFounderDiscount,
    usdTotal,
    usdPerLesson:
      lessonCredits > 0 ? Number((usdTotal / lessonCredits).toFixed(4)) : 0,
    phpTotal,
    exchangeRatePhp: phpRate,
    amountCentavos,
  };
}

router.post('/create-link', optionalVerifyStudent, async (req, res) => {
  try {
    if (!(await studentPaysWithQr())) {
      return res.status(400).json({
        success: false,
        error: 'Plan checkout uses HitPay. Refresh this page and continue to secure payment.',
      });
    }
    const secretKey =
      process.env.PAYMONGO_SECRET_KEY ||
      process.env.PAYMONGO_SECRET_TEST_KEY ||
      process.env.PAYMONGO_SECRET;
    if (!secretKey) {
      return res.status(500).json({
        success: false,
        error: 'PayMongo secret key is not configured (set PAYMONGO_SECRET_KEY or PAYMONGO_SECRET_TEST_KEY)'
      });
    }

    const {
      userId,
      loggedInUserId,
      username,
      email,
      password,
      parentName = '',
      planId,
      plan,
      description,
      referralCode = '',
      success_url,
      cancel_url
    } = req.body || {};

    /** Session checkout: JWT wins; otherwise body userId / loggedInUserId (e.g. post-registration). */
    let effectiveUserId = null;
    if (req.studentFromToken && req.studentFromToken.studentId) {
      effectiveUserId = req.studentFromToken.studentId;
    } else {
      effectiveUserId = userId || loggedInUserId || null;
    }

    const selectedPlanId = normalizePlanId(planId || plan);
    if (!selectedPlanId) {
      return res.status(400).json({ success: false, error: 'planId is required' });
    }

    try { await ensureFresh(); } catch (_e) { /* catalog constants */ }
    const totals = computePlanTotals(selectedPlanId, await currentPhpRate());
    if (!totals) {
      return res.status(400).json({ success: false, error: 'Invalid planId. Use spark, steady, scholar, or summit.' });
    }

    const registrationId = crypto.randomBytes(16).toString('hex');
    let resolvedStudent = null;
    let resolvedUsername = String(username || '').trim();
    let resolvedEmail = String(email || '').trim();
    let resolvedParentName = String(parentName || '').trim();
    let passwordHash = '';

    if (effectiveUserId) {
      const sid = String(effectiveUserId).trim();
      if (mongoose.isValidObjectId(sid)) {
        resolvedStudent = await Student.findById(sid);
      }
      if (!resolvedStudent) {
        resolvedStudent = await Student.findOne({
          $or: [{ username: sid }, { email: sid }]
        });
      }
      if (!resolvedStudent) {
        return res.status(404).json({ success: false, error: 'Student not found for provided userId' });
      }

      resolvedUsername = resolvedStudent.username || resolvedUsername;
      resolvedEmail = resolvedStudent.email || resolvedEmail;
      resolvedParentName = resolvedStudent.parentName || resolvedParentName;
      passwordHash = resolvedStudent.password || '';
      const { hasCurrentConsent, consentRequiredBody } = require('./config/privacyConsent');
      if (!hasCurrentConsent(resolvedStudent)) {
        return res.status(403).json(consentRequiredBody());
      }
    } else {
      if (!resolvedUsername || !resolvedEmail || !password) {
        return res.status(400).json({ success: false, error: 'username, email, password, and planId are required' });
      }

      const existingUsername = await Student.findOne({ username: resolvedUsername }).lean();
      if (existingUsername) {
        return res.status(409).json({ success: false, error: 'Username already exists' });
      }
      const existingEmail = await Student.findOne({ email: resolvedEmail }).lean();
      if (existingEmail) {
        return res.status(409).json({ success: false, error: 'Email address already registered' });
      }
      passwordHash = await bcrypt.hash(password, 10);
    }

    const safeSuccessUrl = String(success_url || `${req.protocol}://${req.get('host')}/login/`).trim();
    const safeCancelUrl = String(cancel_url || `${req.protocol}://${req.get('host')}/#plans`).trim();
    const lineItemDescription = String(description || planDescription(selectedPlanId)).trim();

    const studentDisplayName = resolvedStudent
      ? [resolvedStudent.firstName, resolvedStudent.lastName].filter(Boolean).join(' ').trim() ||
        resolvedStudent.username ||
        ''
      : '';

    const paymongoPayload = {
      data: {
        attributes: {
          send_email_receipt: true,
          show_description: true,
          show_line_items: true,
          description: lineItemDescription,
          success_url: safeSuccessUrl,
          cancel_url: safeCancelUrl,
          payment_method_types: ['gcash', 'paymaya', 'card'],
          line_items: [
            {
              currency: 'PHP',
              amount: totals.amountCentavos,
              name: lineItemDescription,
              quantity: 1
            }
          ],
          metadata: {
            registrationId: String(registrationId),
            userId: String(resolvedStudent?._id || effectiveUserId || ''),
            username: resolvedUsername,
            email: resolvedEmail,
            parentName: resolvedParentName,
            student_name: studentDisplayName,
            planId: totals.planId,
            plan: totals.planId,
            usd_list: String(totals.usdList),
            usd_founder_discount: String(totals.usdFounderDiscount),
            usd_total: String(totals.usdTotal),
            exchange_rate_used: String(totals.exchangeRatePhp),
            referralCode: String(referralCode || ''),
          }
        }
      }
    };

    const authToken = Buffer.from(`${secretKey}:`).toString('base64');
    const paymongoResponse = await axios.post(
      'https://api.paymongo.com/v1/checkout_sessions',
      paymongoPayload,
      {
        headers: {
          Authorization: `Basic ${authToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        timeout: 15000
      }
    );

    const checkoutData = paymongoResponse.data?.data;
    const checkoutUrl = checkoutData?.attributes?.checkout_url;
    const checkoutId = checkoutData?.id || '';

    if (!checkoutUrl) {
      return res.status(502).json({ success: false, error: 'PayMongo did not return checkout_url' });
    }

    // Persist referral on existing student at checkout time (so webhook refill can award commission).
    const refTrim = String(referralCode || '').trim();
    if (resolvedStudent && refTrim) {
      try {
        const {
          resolveReferralOwner,
          applyReferralFields,
          recordReferralSignup,
        } = require('./utils/awardReferralCommission');
        const owner = await resolveReferralOwner(refTrim);
        if (owner) {
          applyReferralFields(resolvedStudent, owner);
          await resolvedStudent.save();
          await recordReferralSignup(resolvedStudent);
        }
      } catch (refErr) {
        console.warn('[payments/create-link] referral attach failed:', refErr.message);
      }
    }

    await PendingRegistration.create({
      registrationId,
      username: resolvedUsername,
      email: resolvedEmail,
      passwordHash,
      parentName: resolvedParentName,
      plan: totals.planId,
      amount: totals.phpTotal,
      description: lineItemDescription,
      referralCode: refTrim,
      paymongoCheckoutId: checkoutId,
      checkoutUrl,
      status: 'pending'
    });

    return res.json({
      success: true,
      checkout_url: checkoutUrl,
      registrationId,
      pricing: {
        planId: totals.planId,
        usd_total: totals.usdTotal,
        php_total: totals.phpTotal,
        exchange_rate_used: totals.exchangeRatePhp
      }
    });
  } catch (error) {
    const apiError =
      error?.response?.data?.errors?.[0]?.detail ||
      error?.response?.data?.errors?.[0]?.code ||
      error?.message ||
      'Failed to create payment link';
    return res.status(500).json({ success: false, error: apiError });
  }
});

/** True when Settings has student checkout on the MariBank QR. PayMongo stays in the app. */
async function studentPaysWithQr() {
  try {
    const GlobalSettings = require('./models/GlobalSettings');
    const settings = await GlobalSettings.findOne({}).select('studentPaymentMethod').lean();
    const method = settings && settings.studentPaymentMethod;
    if (method === 'hitpay' || method === 'paymongo') return false;
  } catch (err) {
    console.warn('[payments] payment method lookup failed:', err.message || err);
  }
  return true;
}

function normalizeInstapayReference(raw) {
  const s = String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length < 6 || s.length > 40) return '';
  return s;
}

/** Public price list for the landing / plan pages. Same totals as checkout (`computePlanTotals`). No input. */
router.get('/plans', async (req, res) => {
  try { await ensureFresh(); } catch (_e) { /* catalog constants */ }
  const rate = await currentPhpRate();
  const plans = Object.keys(planCreditsMap())
    .map((id) => computePlanTotals(id, rate))
    .filter(Boolean)
    .map((t) => ({
      planId: t.planId,
      planName: t.planName,
      bundleName: t.bundleName,
      months: t.months,
      validityMonths: t.validityMonths,
      lessonCredits: t.lessonCredits,
      phpPerMonth: t.phpPerMonth,
      phpPerClass: t.phpPerClass,
      usdPerClass: t.usdPerClass,
      usdList: t.usdList,
      usdFounderDiscount: t.usdFounderDiscount,
      usdTotal: t.usdTotal,
      phpTotal: t.phpTotal,
      phpList: t.phpList,
      phpSave: t.phpSave,
    }));
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    exchangeRatePhp: rate,
    phpPerMonth: phpPerMonth(),
    usdPerClass: usdPerClass(),
    founderDiscountPerMonth: founderDiscountPerMonth(),
    plans,
  });
});

router.get('/plan-quote', async (req, res) => {
  const selectedPlanId = normalizePlanId(req.query.planId || req.query.plan);
  try { await ensureFresh(); } catch (_e) { /* catalog constants */ }
  const totals = selectedPlanId ? computePlanTotals(selectedPlanId, await currentPhpRate()) : null;
  if (!totals) {
    return res.status(400).json({ success: false, error: 'Invalid planId. Use spark, steady, scholar, or summit.' });
  }
  const qrOverride = await studentPaysWithQr();
  return res.json({
    success: true,
    qrOverride,
    pricing: {
      planId: totals.planId,
      usd_total: totals.usdTotal,
      php_total: totals.phpTotal,
      exchange_rate_used: totals.exchangeRatePhp,
      credits: totals.lessonCredits || 0,
    },
  });
});

/**
 * Soft-launch InstaPay QR. The student JWT identifies the account.
 * Submitting a reference does not add credits. Accounting confirms the bank payment first.
 */
router.post('/qr-claim', qrClaimLimiter, requireVerifyStudent, async (req, res) => {
  try {
    const studentId = String(req.studentFromToken.studentId || '').trim();
    if (!mongoose.isValidObjectId(studentId)) {
      return res.status(401).json({ success: false, error: 'Student login required' });
    }
    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }
    if (!(await studentPaysWithQr())) {
      return res.status(409).json({
        success: false,
        error: 'Plan payments are set to PayMongo. Use Continue to secure payment.',
      });
    }
    const { hasCurrentConsent, consentRequiredBody } = require('./config/privacyConsent');
    if (!hasCurrentConsent(student)) {
      return res.status(403).json(consentRequiredBody());
    }

    const selectedPlanId = normalizePlanId(req.body && (req.body.planId || req.body.plan));
    try { await ensureFresh(); } catch (_e) { /* catalog constants */ }
    const rate = await currentPhpRate();
    const totals = selectedPlanId ? computePlanTotals(selectedPlanId, rate) : null;
    if (!totals) {
      return res.status(400).json({ success: false, error: 'Invalid planId. Use spark, steady, scholar, or summit.' });
    }
    const referenceNormalized = normalizeInstapayReference(req.body && req.body.reference);
    if (!referenceNormalized) {
      return res.status(400).json({
        success: false,
        error: 'Enter the transaction number from your payment (6 to 40 letters or numbers).',
      });
    }

    const open = await QrPaymentClaim.findOne({ studentId: student._id, status: 'pending' }).lean();
    if (open) {
      return res.status(409).json({
        success: false,
        error: 'You already have a payment waiting for confirmation. Credits are added after that one is matched.',
        claimId: String(open._id),
      });
    }
    const used = await QrPaymentClaim.findOne({
      referenceNormalized,
      status: { $in: ['pending', 'confirmed'] },
    }).lean();
    if (used) {
      return res.status(409).json({
        success: false,
        error: 'That transaction number was already submitted. Check the receipt or use a different payment.',
      });
    }

    const referralFromBody = String((req.body && req.body.referralCode) || '').trim();
    const referralFromStudent = String(student.referralCode || '').trim();
    const claim = await QrPaymentClaim.create({
      studentId: student._id,
      username: student.username || '',
      planId: totals.planId,
      amountPhp: totals.phpTotal,
      referenceNormalized,
      referenceDisplay: referenceNormalized,
      referralCode: referralFromBody || referralFromStudent || '',
      proofScreenshot: String((req.body && req.body.proofScreenshot) || '').slice(0, 500000),
      status: 'pending',
    });

    // Persist attribution on the student if claim carried a code and student had none.
    if (!referralFromStudent && !student.referredByStudentId && (referralFromBody || claim.referralCode)) {
      try {
        const studentReferral = require('./services/studentReferralService');
        const attached = await studentReferral.attachInboundReferral(
          student,
          referralFromBody || claim.referralCode
        );
        if (attached.kind) await student.save();
      } catch (refAttachErr) {
        console.warn('[payments/qr-claim] referral attach failed:', refAttachErr.message || refAttachErr);
      }
    }

    try {
      const { notifyAdmin, notifyStudent } = require('./services/notifyService');
      const planLabel = totals.planName || totals.planId;
      await notifyAdmin(
        'qr-payment',
        `InstaPay payment to confirm: ${student.username} · ${planLabel} · ₱${totals.phpTotal.toFixed(2)} · ref ${referenceNormalized}`,
        { actionUrl: '/admin-student-subscriptions.html', importance: 'actionable' }
      );
      await notifyStudent(
        student.username,
        'qr-payment',
        `Transaction number received for ${planLabel}. Credits are added after we match the InstaPay transfer.`,
        { actionUrl: '/student-credits.html', importance: 'normal' }
      );
    } catch (nErr) {
      console.warn('[payments/qr-claim] notify failed:', nErr.message || nErr);
    }

    return res.json({
      success: true,
      claimId: String(claim._id),
      status: 'pending',
      pricing: {
        planId: totals.planId,
        php_total: totals.phpTotal,
        credits: totals.lessonCredits || 0,
      },
    });
  } catch (error) {
    if (error && error.code === 11000) {
      return res.status(409).json({
        success: false,
        error: 'That transaction number was already submitted. Check the receipt or use a different payment.',
      });
    }
    return res.status(500).json({ success: false, error: 'Could not save the transaction number.' });
  }
});

router.get('/qr-claims', requireVerifyStudent, async (req, res) => {
  try {
    const studentId = String(req.studentFromToken.studentId || '').trim();
    if (!mongoose.isValidObjectId(studentId)) {
      return res.status(401).json({ success: false, error: 'Student login required' });
    }
    const claims = await QrPaymentClaim.find({ studentId })
      .sort({ createdAt: -1 })
      .limit(10)
      .select('planId amountPhp referenceDisplay status creditsAdded createdAt confirmedAt')
      .lean();
    return res.json({
      success: true,
      claims: claims.map((c) => ({
        id: String(c._id),
        planId: c.planId,
        amountPhp: c.amountPhp,
        reference: c.referenceDisplay,
        status: c.status,
        creditsAdded: c.creditsAdded || 0,
        createdAt: c.createdAt,
        confirmedAt: c.confirmedAt,
      })),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Could not load payment references.' });
  }
});

/**
 * After PayMongo redirects / student revisits credits, client calls this to apply credits
 * when the webhook never reached the server (common on Dev Tunnel / local).
 * Always verifies payment status with PayMongo before crediting — never trusts the client alone.
 * Primary fulfillment path remains POST /api/webhooks/paymongo.
 */
router.post('/confirm-checkout', requireVerifyStudent, async (req, res) => {
  try {
    const secretKey = getPaymongoSecretKey();
    if (!secretKey) {
      return res.status(500).json({
        success: false,
        error: 'PayMongo secret key is not configured',
      });
    }

    const studentId = String(req.studentFromToken.studentId || '').trim();
    if (!mongoose.isValidObjectId(studentId)) {
      return res.status(400).json({ success: false, error: 'Invalid student session' });
    }

    const student = await Student.findById(studentId);
    if (!student) {
      return res.status(404).json({ success: false, error: 'Student not found' });
    }

    const bodyRegId = String((req.body && req.body.registrationId) || '').trim();
    console.log('[confirm-checkout] start', {
      studentId,
      username: student.username,
      bodyRegId: bodyRegId || '(none)',
    });

    let pending = null;
    if (bodyRegId) {
      pending = await PendingRegistration.findOne({ registrationId: bodyRegId });
      console.log('[confirm-checkout] lookup by registrationId', {
        found: !!pending,
        status: pending?.status || null,
      });
    }

    if (!pending) {
      const candidates = await PendingRegistration.find({
        status: { $in: ['pending', 'paid'] },
        paymongoCheckoutId: { $nin: [null, ''] },
        $or: [{ email: student.email }, { username: student.username }],
      })
        .sort({ createdAt: -1 })
        .limit(10);

      // Prefer newest pending that still needs fulfill; else newest paid (duplicate).
      pending =
        candidates.find((c) => c.status === 'pending') ||
        candidates[0] ||
        null;

      console.log('[confirm-checkout] lookup by student email/username', {
        candidates: candidates.length,
        picked: pending
          ? { registrationId: pending.registrationId, status: pending.status }
          : null,
      });
    }

    if (!pending) {
      console.warn('[confirm-checkout] no pending/paid checkout for student', studentId);
      return res.status(404).json({
        success: false,
        unpaid: true,
        error: 'No pending checkout found to confirm',
      });
    }

    const emailMatch =
      pending.email &&
      student.email &&
      String(pending.email).toLowerCase() === String(student.email).toLowerCase();
    const userMatch =
      pending.username &&
      student.username &&
      String(pending.username).toLowerCase() === String(student.username).toLowerCase();
    if (!emailMatch && !userMatch) {
      console.warn('[confirm-checkout] ownership mismatch', {
        studentId,
        pendingEmail: pending.email,
        pendingUsername: pending.username,
      });
      return res.status(403).json({ success: false, error: 'Checkout does not belong to this student' });
    }

    if (pending.status === 'paid') {
      console.log('[confirm-checkout] pending already paid → duplicate', {
        registrationId: pending.registrationId,
        balance: student.creditBalance,
      });
      return res.json({
        success: true,
        credited: false,
        duplicate: true,
        creditsAdded: 0,
        availableBalance: Math.max(0, Number(student.creditBalance) || 0),
        message: 'Checkout already confirmed',
      });
    }

    const checkoutSessionId = String(pending.paymongoCheckoutId || '').trim();
    if (!checkoutSessionId) {
      return res.status(400).json({ success: false, error: 'Pending checkout has no PayMongo session id' });
    }

    let sessionData;
    try {
      const pmRes = await axios.get(
        `https://api.paymongo.com/v1/checkout_sessions/${encodeURIComponent(checkoutSessionId)}`,
        {
          headers: {
            Authorization: paymongoAuthHeader(secretKey),
            Accept: 'application/json',
          },
          timeout: 15000,
        }
      );
      sessionData = pmRes.data?.data;
    } catch (pmErr) {
      const detail =
        pmErr?.response?.data?.errors?.[0]?.detail ||
        pmErr?.message ||
        'Failed to retrieve PayMongo checkout';
      console.error('[confirm-checkout] PayMongo GET failed', {
        checkoutSessionId,
        detail,
      });
      return res.status(502).json({ success: false, error: detail });
    }

    const snap = summarizeCheckoutPaymentsForLog(sessionData);
    console.log('[confirm-checkout] PayMongo session snapshot', {
      studentId,
      registrationId: pending.registrationId,
      checkoutSessionId,
      ...snap,
      isPaid: isPaymongoCheckoutPaid(sessionData),
    });

    if (!isPaymongoCheckoutPaid(sessionData)) {
      console.log('[confirm-checkout] outcome=unpaid', { checkoutSessionId, snap });
      return res.json({
        success: true,
        credited: false,
        unpaid: true,
        creditsAdded: 0,
        availableBalance: Math.max(0, Number(student.creditBalance) || 0),
        message: 'Payment not confirmed yet at PayMongo',
      });
    }

    const attrs = sessionData.attributes || {};
    const metadata = attrs.metadata || {};
    const metaUid = String(metadata.userId || '').trim();
    if (metaUid && mongoose.isValidObjectId(metaUid) && String(metaUid) !== String(student._id)) {
      console.warn('[confirm-checkout] metadata.userId differs from session student (continuing via email/username ownership)', {
        metaUid,
        studentId: String(student._id),
      });
    }

    const paymongoPaymentId = extractPaymentIdFromCheckout(sessionData);
    const idempotencyKey = String(checkoutSessionId || paymongoPaymentId || pending.registrationId).trim();
    const planId = normalizePlanId(metadata.planId || metadata.plan || pending.plan);

    const applyResult = await applyExistingStudentPurchase({
      student,
      pending,
      planId,
      idempotencyKey,
      paymongoPaymentId,
      checkoutSessionId,
      paymongoEventId: '',
    });

    console.log('[confirm-checkout] apply result', {
      studentId,
      registrationId: pending.registrationId,
      ok: applyResult.ok,
      duplicate: !!applyResult.duplicate,
      credited: !!applyResult.credited,
      creditsAdded: applyResult.creditsAdded,
      availableBalance: applyResult.availableBalance,
      error: applyResult.error || null,
    });

    if (!applyResult.ok && !applyResult.duplicate) {
      return res.status(500).json({
        success: false,
        error: applyResult.error || 'Failed to apply credits',
      });
    }

    const outcome = applyResult.duplicate ? 'duplicate' : 'credited';
    console.log('[confirm-checkout] outcome=' + outcome, {
      creditsAdded: applyResult.creditsAdded || 0,
      availableBalance: applyResult.availableBalance,
    });

    return res.json({
      success: true,
      credited: !!(applyResult.credited && !applyResult.duplicate),
      duplicate: !!applyResult.duplicate,
      creditsAdded: applyResult.creditsAdded || 0,
      availableBalance:
        applyResult.availableBalance != null
          ? applyResult.availableBalance
          : Math.max(0, Number(student.creditBalance) || 0),
    });
  } catch (error) {
    console.error('[confirm-checkout] error', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to confirm checkout',
    });
  }
});

router.computePlanTotals = computePlanTotals;
module.exports = router;
