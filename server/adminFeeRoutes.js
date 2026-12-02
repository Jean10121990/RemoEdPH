/**
 * Admin Fee & Attendance — 2% of subscription gross per bi-monthly cutoff,
 * gated by a time-in of at least 6 hours on every Monday to Friday in the cutoff.
 */
const express = require('express');
const Admin = require('./models/Admin');
const AdminAttendance = require('./models/AdminAttendance');
const AdminPayout = require('./models/AdminPayout');
const Student = require('./models/Student');
const TimeLog = require('./models/TimeLog');
const {
  verifyAdminApiAuth,
  requireAdmin,
  requireAdminTwoFactorSatisfied,
  requireAdminSessionValid,
} = require('./authMiddleware');
const {
  REQUIRED_SHIFT_HOURS,
  syncAdminAttendanceFromTimeLog,
  evaluateWeekdayAttendance,
  countClosedWeekdays,
} = require('./services/adminAttendanceSync');
const {
  isReleased,
  isDisbursed,
  isWithdrawRequested,
  isCompleted,
  uiLifecycleLabel,
  validateWithdrawAmount,
  sendWithdrawalEmailToAccounting,
  parsePayoutQr,
} = require('./services/payrollWithdrawService');

const router = express.Router();

router.use(verifyAdminApiAuth, requireAdmin, requireAdminTwoFactorSatisfied, requireAdminSessionValid);

const COMMISSION_RATE = 2; // percent of subscription gross, for partner admin roles

function adminFeePercent() {
  const n = Number(require('./services/siteSettings').readSetting('adminFeePercent'));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : COMMISSION_RATE;
}
/** Admin QA is an employee (daily rate), not a 2% business-partner fee. */
const QA_EMPLOYEE_ROLE = 'admin_qa';
const QA_DAILY_RATE = 350;
const QA_REQUIRED_HOURS = 3;

function isQaEmployeeRole(role) {
  return String(role || '') === QA_EMPLOYEE_ROLE;
}

function quoteAdminFee(role, stats, attendance, startYmd, endYmd, commissionPool) {
  if (isQaEmployeeRole(role)) {
    const paidDays = countClosedWeekdays(attendance, startYmd, endYmd, QA_REQUIRED_HOURS);
    const amount = Math.round(paidDays * QA_DAILY_RATE * 100) / 100;
    return {
      payBasis: 'daily',
      commissionRate: 0,
      dailyRate: QA_DAILY_RATE,
      dailyRequiredHours: QA_REQUIRED_HOURS,
      paidDays,
      amount,
      eligible: paidDays > 0,
    };
  }
  return {
    payBasis: 'commission',
    commissionRate: adminFeePercent(),
    dailyRate: 0,
    dailyRequiredHours: REQUIRED_SHIFT_HOURS,
    paidDays: 0,
    amount: stats.eligible ? commissionPool : 0,
    eligible: !!stats.eligible,
  };
}

function parsePayPeriodKey(periodKey) {
  const m = String(periodKey || '').match(/^(\d{4})-(\d{2})-(1|2)$/);
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), half: Number(m[3]) };
}

function getPayPeriodBoundsFromKey(periodKey) {
  const p = parsePayPeriodKey(periodKey);
  if (!p) return null;
  const start = new Date(p.year, p.month - 1, p.half === 1 ? 1 : 16, 0, 0, 0, 0);
  const end =
    p.half === 1
      ? new Date(p.year, p.month - 1, 15, 23, 59, 59, 999)
      : new Date(p.year, p.month, 0, 23, 59, 59, 999);
  return { start, end };
}

function getCurrentPayPeriodKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const half = date.getDate() <= 15 ? '1' : '2';
  return `${y}-${m}-${half}`;
}

function ymd(d) {
  const x = d instanceof Date ? d : new Date(d);
  const y = x.getFullYear();
  const m = String(x.getMonth() + 1).padStart(2, '0');
  const day = String(x.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function adminDisplayName(a) {
  const n = `${a.firstName || ''} ${a.lastName || ''}`.trim();
  return n || a.username || 'Admin';
}

function roleLabel(role) {
  const map = {
    super_admin: 'Super-Admin',
    admin_hr: 'HR',
    admin_accounting: 'Accounting',
    admin_qa: 'QA',
    admin_marketing: 'Marketing',
  };
  return map[role] || role || 'Admin';
}

async function sumSubscriptionGross(periodStart, periodEnd) {
  const students = await Student.find({ 'creditHistory.0': { $exists: true } })
    .select('creditHistory')
    .lean();
  let gross = 0;
  let purchaseCount = 0;
  for (const s of students) {
    for (const h of s.creditHistory || []) {
      if (!h) continue;
      const type = String(h.entryType || 'purchase').toLowerCase();
      if (type !== 'purchase') continue;
      const d = h.date ? new Date(h.date) : null;
      if (!d || Number.isNaN(d.getTime())) continue;
      if (d < periodStart || d > periodEnd) continue;
      const amt = Number(h.amountPaid) || 0;
      if (amt <= 0) continue;
      gross += amt;
      purchaseCount += 1;
    }
  }
  return {
    grossSales: Math.round(gross * 100) / 100,
    purchaseCount,
  };
}

async function ensureAttendanceFromTimeLogs(username, startYmd, endYmd) {
  const workerId = `admin:${String(username).toLowerCase()}`;
  const logs = await TimeLog.find({
    teacherId: workerId,
    logOwnerType: 'admin',
    date: { $gte: startYmd, $lte: endYmd },
  }).lean();
  for (const log of logs) {
    await syncAdminAttendanceFromTimeLog(log, username);
  }
}

function summarizeAttendanceRows(rows, startYmd, endYmd) {
  let totalHours = 0;
  let totalShifts = 0;
  let completedShifts = 0;
  for (const r of rows) {
    totalShifts += 1;
    totalHours += Number(r.totalHours) || 0;
    if ((Number(r.totalHours) || 0) >= REQUIRED_SHIFT_HOURS && r.status !== 'clocked_in') completedShifts += 1;
  }
  const weekdays = evaluateWeekdayAttendance(rows, startYmd, endYmd);
  return {
    totalHours: Math.round(totalHours * 100) / 100,
    totalShifts,
    completedShifts,
    requiredDays: weekdays.requiredDays,
    metDays: weekdays.metDays,
    missedDays: weekdays.missedDays,
    pendingDays: weekdays.pendingDays,
    onTrack: weekdays.onTrack,
    weekdayDays: weekdays.days,
    eligible: weekdays.eligible,
  };
}

function weekdayFields(stats) {
  return {
    requiredDays: stats.requiredDays,
    metDays: stats.metDays,
    missedDays: stats.missedDays,
    pendingDays: stats.pendingDays,
    onTrack: stats.onTrack,
  };
}

router.get('/summary', async (req, res) => {
  try {
    const periodKey = String(req.query.period || getCurrentPayPeriodKey()).trim();
    const bounds = getPayPeriodBoundsFromKey(periodKey);
    if (!bounds) {
      return res.status(400).json({
        success: false,
        message: 'period must be YYYY-MM-1 (1st–15th) or YYYY-MM-2 (16th–end).',
      });
    }

    const username = String(req.user.username || '').trim();
    const startYmd = ymd(bounds.start);
    const endYmd = ymd(bounds.end);

    await ensureAttendanceFromTimeLogs(username, startYmd, endYmd);

    const { grossSales, purchaseCount } = await sumSubscriptionGross(bounds.start, bounds.end);
    const commissionPool = Math.round(grossSales * (adminFeePercent() / 100) * 100) / 100;

    const attendance = await AdminAttendance.find({
      adminUsername: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
      date: { $gte: startYmd, $lte: endYmd },
    })
      .sort({ date: -1 })
      .lean();

    const stats = summarizeAttendanceRows(attendance, startYmd, endYmd);
    const admin = await Admin.findOne({ username: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') })
      .select('username email firstName lastName adminRole status')
      .lean();
    const role = (admin && admin.adminRole) || req.user.adminRole || '';
    const quote = quoteAdminFee(role, stats, attendance, startYmd, endYmd, commissionPool);
    const estimatedPayout = quote.amount;

    const existingPayout = await AdminPayout.findOne({
      adminUsername: admin ? admin.username : username,
      periodKey,
    }).lean();

    res.json({
      success: true,
      periodKey,
      periodStart: bounds.start,
      periodEnd: bounds.end,
      periodLabel:
        periodKey.endsWith('-1')
          ? `${startYmd} → ${endYmd} (Period 1 · 1st–15th)`
          : `${startYmd} → ${endYmd} (Period 2 · 16th–end)`,
      requiredShiftHours: REQUIRED_SHIFT_HOURS,
      payBasis: quote.payBasis,
      dailyRate: quote.dailyRate,
      dailyRequiredHours: quote.dailyRequiredHours,
      paidDays: quote.paidDays,
      commissionRate: quote.commissionRate,
      grossSales,
      purchaseCount,
      adminSharePercent: quote.commissionRate,
      adminShareAmount: quote.payBasis === 'daily' ? quote.amount : commissionPool,
      totalEligibleHours: stats.totalHours,
      totalShifts: stats.totalShifts,
      completedShifts: stats.completedShifts,
      ...weekdayFields(stats),
      weekdayDays: stats.weekdayDays,
      eligible: quote.eligible,
      estimatedPayout,
      payoutStatus: existingPayout ? existingPayout.status : 'none',
      payoutId: existingPayout ? String(existingPayout._id) : null,
      canWithdraw: !!(existingPayout && isDisbursed(existingPayout.status) && estimatedPayout > 0),
      withdrawn: !!(
        existingPayout &&
        (isWithdrawRequested(existingPayout.status) || isCompleted(existingPayout.status))
      ),
      walletLabel:
        existingPayout && (isWithdrawRequested(existingPayout.status) || isCompleted(existingPayout.status))
          ? 'Withdrawn'
          : existingPayout && isDisbursed(existingPayout.status)
            ? 'Withdrawable this cut-off'
            : 'Pending earnings',
      payoutLifecycleLabel: existingPayout
        ? uiLifecycleLabel(existingPayout.status)
        : 'Pending Admin Release',
      admin: admin
        ? {
            username: admin.username,
            email: admin.email || '',
            name: adminDisplayName(admin),
            role: admin.adminRole,
            roleLabel: roleLabel(admin.adminRole),
          }
        : {
            username,
            email: '',
            name: username,
            role: req.user.adminRole || '',
            roleLabel: roleLabel(req.user.adminRole),
          },
      attendance,
    });
  } catch (e) {
    console.error('GET /admin-fee/summary', e);
    res.status(500).json({ success: false, message: e.message || 'Failed to load admin fee summary' });
  }
});

router.get('/attendance', async (req, res) => {
  try {
    const periodKey = String(req.query.period || getCurrentPayPeriodKey()).trim();
    const bounds = getPayPeriodBoundsFromKey(periodKey);
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid period key' });
    }
    const username = String(req.user.username || '').trim();
    const startYmd = ymd(bounds.start);
    const endYmd = ymd(bounds.end);
    await ensureAttendanceFromTimeLogs(username, startYmd, endYmd);

    const rows = await AdminAttendance.find({
      adminUsername: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
      date: { $gte: startYmd, $lte: endYmd },
    })
      .sort({ date: -1 })
      .lean();

    res.json({
      success: true,
      periodKey,
      requiredShiftHours: REQUIRED_SHIFT_HOURS,
      attendance: rows.map((r) => ({
        date: r.date,
        timeIn: r.timeIn,
        timeOut: r.timeOut,
        timeInLabel: r.timeInLabel,
        timeOutLabel: r.timeOutLabel,
        totalHours: r.totalHours,
        status: r.status,
        metEightHours: r.metEightHours,
        statusLabel:
          r.status === 'completed'
            ? REQUIRED_SHIFT_HOURS + 'h met'
            : r.status === 'short_shift'
              ? 'Under ' + REQUIRED_SHIFT_HOURS + 'h'
              : r.status === 'clocked_in'
                ? 'In progress'
                : 'Incomplete',
      })),
    });
  } catch (e) {
    console.error('GET /admin-fee/attendance', e);
    res.status(500).json({ success: false, message: e.message || 'Failed to load attendance' });
  }
});

router.get('/payslip', async (req, res) => {
  try {
    const periodKey = String(req.query.period || getCurrentPayPeriodKey()).trim();
    const bounds = getPayPeriodBoundsFromKey(periodKey);
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid period key' });
    }
    const username = String(req.user.username || '').trim();
    const startYmd = ymd(bounds.start);
    const endYmd = ymd(bounds.end);
    await ensureAttendanceFromTimeLogs(username, startYmd, endYmd);

    const { grossSales, purchaseCount } = await sumSubscriptionGross(bounds.start, bounds.end);
    const commissionPool = Math.round(grossSales * (adminFeePercent() / 100) * 100) / 100;

    const attendance = await AdminAttendance.find({
      adminUsername: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
      date: { $gte: startYmd, $lte: endYmd },
    })
      .sort({ date: 1 })
      .lean();
    const stats = summarizeAttendanceRows(attendance, startYmd, endYmd);
    const admin = await Admin.findOne({ username: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') })
      .select('username email firstName lastName adminRole')
      .lean();
    const role = (admin && admin.adminRole) || req.user.adminRole || '';
    const quote = quoteAdminFee(role, stats, attendance, startYmd, endYmd, commissionPool);
    const netPayout = quote.amount;

    res.json({
      success: true,
      payslip: {
        company: 'RemoEdPH',
        periodKey,
        periodStart: bounds.start,
        periodEnd: bounds.end,
        periodLabel: `${startYmd} to ${endYmd}`,
        admin: {
          name: admin ? adminDisplayName(admin) : username,
          username: admin ? admin.username : username,
          email: (admin && admin.email) || '',
          role: admin ? roleLabel(admin.adminRole) : roleLabel(req.user.adminRole),
        },
        shiftSummary: {
          totalShifts: stats.totalShifts,
          completedShifts: stats.completedShifts,
          totalHours: stats.totalHours,
          requiredHoursPerShift: REQUIRED_SHIFT_HOURS,
          ...weekdayFields(stats),
          payBasis: quote.payBasis,
          paidDays: quote.paidDays,
          dailyRate: quote.dailyRate,
          dailyRequiredHours: quote.dailyRequiredHours,
          eligible: quote.eligible,
        },
        sales: {
          grossSubscriptionSales: grossSales,
          purchaseCount,
          payBasis: quote.payBasis,
          dailyRate: quote.dailyRate,
          paidDays: quote.paidDays,
          commissionRate: quote.commissionRate,
          commissionAmount: quote.payBasis === 'daily' ? 0 : commissionPool,
          dailyPay: quote.payBasis === 'daily' ? quote.amount : 0,
        },
        netPayout,
        generatedAt: new Date(),
      },
    });
  } catch (e) {
    console.error('GET /admin-fee/payslip', e);
    res.status(500).json({ success: false, message: e.message || 'Failed to build payslip' });
  }
});

/** Persist a payslip snapshot for the current admin (idempotent per period). */
router.post('/record-payout', async (req, res) => {
  try {
    const periodKey = String(req.body.period || req.body.periodKey || getCurrentPayPeriodKey()).trim();
    const bounds = getPayPeriodBoundsFromKey(periodKey);
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid period key' });
    }
    const username = String(req.user.username || '').trim();
    const startYmd = ymd(bounds.start);
    const endYmd = ymd(bounds.end);
    await ensureAttendanceFromTimeLogs(username, startYmd, endYmd);

    const { grossSales } = await sumSubscriptionGross(bounds.start, bounds.end);
    const commissionPool = Math.round(grossSales * (adminFeePercent() / 100) * 100) / 100;
    const attendance = await AdminAttendance.find({
      adminUsername: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
      date: { $gte: startYmd, $lte: endYmd },
    }).lean();
    const stats = summarizeAttendanceRows(attendance, startYmd, endYmd);
    const admin = await Admin.findOne({ username: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i') })
      .select('_id username adminRole')
      .lean();
    const quote = quoteAdminFee((admin && admin.adminRole) || req.user.adminRole || '', stats, attendance, startYmd, endYmd, commissionPool);
    const totalAmount = quote.amount;

    const doc = await AdminPayout.findOneAndUpdate(
      {
        adminUsername: admin ? admin.username : username,
        periodKey,
      },
      {
        $set: {
          adminId: admin ? admin._id : null,
          adminUsername: admin ? admin.username : username,
          periodKey,
          periodStart: bounds.start,
          periodEnd: bounds.end,
          grossSales,
          commissionRate: quote.commissionRate,
          totalAmount,
          totalHours: stats.totalHours,
          totalShifts: stats.totalShifts,
          completedShifts: stats.completedShifts,
          eligible: quote.eligible,
          status: 'generated',
          generatedAt: new Date(),
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    res.json({ success: true, payout: doc });
  } catch (e) {
    console.error('POST /admin-fee/record-payout', e);
    res.status(500).json({ success: false, message: e.message || 'Failed to record payout' });
  }
});

/**
 * Accounting Hub — list every admin's fee for a cutoff (like teachers-weekly-salaries).
 */
router.get('/payroll', async (req, res) => {
  try {
    const periodKey = String(req.query.period || getCurrentPayPeriodKey()).trim();
    const bounds = getPayPeriodBoundsFromKey(periodKey);
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid period key' });
    }
    const startYmd = ymd(bounds.start);
    const endYmd = ymd(bounds.end);
    const { grossSales, purchaseCount } = await sumSubscriptionGross(bounds.start, bounds.end);
    const commissionPool = Math.round(grossSales * (adminFeePercent() / 100) * 100) / 100;

    const admins = await Admin.find({ status: { $ne: 'suspended' } })
      .select('_id username email firstName lastName adminRole status')
      .lean();

    const existing = await AdminPayout.find({ periodKey }).lean();
    const byUser = {};
    existing.forEach((p) => {
      byUser[String(p.adminUsername || '').toLowerCase()] = p;
    });

    const rows = [];
    for (const a of admins) {
      await ensureAttendanceFromTimeLogs(a.username, startYmd, endYmd);
      const attendance = await AdminAttendance.find({
        adminUsername: new RegExp('^' + String(a.username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
        date: { $gte: startYmd, $lte: endYmd },
      }).lean();
      const stats = summarizeAttendanceRows(attendance, startYmd, endYmd);
      const quote = quoteAdminFee(a.adminRole, stats, attendance, startYmd, endYmd, commissionPool);
      const amount = quote.amount;
      const prev = byUser[String(a.username).toLowerCase()];
      let paymentStatus = 'Ineligible';
      let payoutLifecycle = 'pending';
      if (prev && isReleased(prev.status)) {
        paymentStatus = 'Paid'; // dispense-locked
        payoutLifecycle = isCompleted(prev.status)
          ? 'completed'
          : isWithdrawRequested(prev.status)
            ? 'withdrawal_requested'
            : 'disbursed';
      } else if (amount > 0) {
        paymentStatus = 'Pending';
      }
      rows.push({
        adminId: String(a._id),
        username: a.username,
        name: adminDisplayName(a),
        email: a.email || '',
        role: roleLabel(a.adminRole),
        adminRole: a.adminRole,
        totalHours: stats.totalHours,
        totalShifts: stats.totalShifts,
        completedShifts: stats.completedShifts,
        ...weekdayFields(stats),
        eligible: quote.eligible,
        payBasis: quote.payBasis,
        dailyRate: quote.dailyRate,
        paidDays: quote.paidDays,
        grossSales,
        commissionRate: quote.commissionRate,
        feeAmount: amount,
      paymentStatus,
      payoutLifecycle,
      withdrawn: payoutLifecycle === 'withdrawal_requested' || payoutLifecycle === 'completed',
      earnings: amount,
        payoutLifecycleLabel: uiLifecycleLabel(
          payoutLifecycle === 'completed'
            ? 'completed'
            : payoutLifecycle === 'withdrawal_requested'
              ? 'withdrawal_requested'
              : payoutLifecycle === 'disbursed'
                ? 'disbursed'
                : ''
        ),
        payoutId: prev ? String(prev._id) : null,
        paidAt: prev && (prev.paidAt || prev.disbursedAt) ? prev.paidAt || prev.disbursedAt : null,
      });
    }

    rows.sort((x, y) => String(x.name).localeCompare(String(y.name)));

    res.json({
      success: true,
      periodKey,
      periodStart: bounds.start,
      periodEnd: bounds.end,
      weekPeriod: `${startYmd} to ${endYmd}`,
      grossSales,
      purchaseCount,
      commissionPool,
      requiredShiftHours: REQUIRED_SHIFT_HOURS,
      admins: rows,
    });
  } catch (e) {
    console.error('GET /admin-fee/payroll', e);
    res.status(500).json({ success: false, message: e.message || 'Failed to load admin payroll' });
  }
});

/**
 * Dispense admin fees for the period — releases funds (disbursed) for MariBank withdraw.
 */
router.post('/dispense', async (req, res) => {
  try {
    const periodKey = String(req.body.period || req.body.periodKey || getCurrentPayPeriodKey()).trim();
    const bounds = getPayPeriodBoundsFromKey(periodKey);
    if (!bounds) {
      return res.status(400).json({ success: false, message: 'Invalid period key' });
    }
    const startYmd = ymd(bounds.start);
    const endYmd = ymd(bounds.end);
    const { grossSales } = await sumSubscriptionGross(bounds.start, bounds.end);
    const commissionPool = Math.round(grossSales * (adminFeePercent() / 100) * 100) / 100;
    const paidBy = String(req.user.username || '');

    const admins = await Admin.find({ status: { $ne: 'suspended' } })
      .select('_id username email firstName lastName adminRole')
      .lean();

    const dispensed = [];
    const skipped = [];
    let notifyTeacher = null;
    try {
      notifyTeacher = require('./services/notifyService').notifyTeacher;
    } catch (_e) {}

    for (const a of admins) {
      await ensureAttendanceFromTimeLogs(a.username, startYmd, endYmd);
      const attendance = await AdminAttendance.find({
        adminUsername: new RegExp('^' + String(a.username).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
        date: { $gte: startYmd, $lte: endYmd },
      }).lean();
      const stats = summarizeAttendanceRows(attendance, startYmd, endYmd);
      const quote = quoteAdminFee(a.adminRole, stats, attendance, startYmd, endYmd, commissionPool);
      const amount = quote.amount;

      const existing = await AdminPayout.findOne({
        adminUsername: a.username,
        periodKey,
      });

      if (existing && isReleased(existing.status)) {
        skipped.push({ username: a.username, reason: 'already_released', amount: existing.totalAmount });
        continue;
      }
      if (amount <= 0) {
        skipped.push({ username: a.username, reason: 'ineligible', amount: 0 });
        continue;
      }

      const now = new Date();
      const doc = await AdminPayout.findOneAndUpdate(
        { adminUsername: a.username, periodKey },
        {
          $set: {
            adminId: a._id,
            adminUsername: a.username,
            periodKey,
            periodStart: bounds.start,
            periodEnd: bounds.end,
            grossSales,
            commissionRate: quote.commissionRate,
            totalAmount: amount,
            totalHours: stats.totalHours,
            totalShifts: stats.totalShifts,
            completedShifts: stats.completedShifts,
            eligible: true,
            status: 'disbursed',
            generatedAt: existing && existing.generatedAt ? existing.generatedAt : now,
            disbursedAt: now,
            paidAt: now,
            paidBy,
            notes: `Disbursed (released for MariBank withdraw) by ${paidBy}`,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );

      if (typeof notifyTeacher === 'function') {
        try {
          await notifyTeacher(
            a.username,
            'salary',
            `Your ${quote.payBasis === 'daily' ? 'daily pay' : 'admin fee'} of ₱${amount.toFixed(2)} for ${startYmd} – ${endYmd} has been released. Open Admin Fee → Withdraw via MariBank.`
          );
        } catch (nErr) {
          console.warn('Admin fee notify failed:', a.username, nErr && nErr.message);
        }
      }

      dispensed.push({
        username: a.username,
        name: adminDisplayName(a),
        amount,
        payoutId: String(doc._id),
      });
    }

    res.json({
      success: true,
      periodKey,
      weekPeriod: `${startYmd} to ${endYmd}`,
      grossSales,
      commissionPool,
      dispensedAdmins: dispensed,
      skipped,
      message: `Released fees for ${dispensed.length} admin(s).`,
    });
  } catch (e) {
    console.error('POST /admin-fee/dispense', e);
    res.status(500).json({ success: false, message: e.message || 'Failed to dispense admin fees' });
  }
});

/**
 * Admin self-serve MariBank withdraw for a disbursed AdminPayout.
 * Body: { payoutId, accountName, methodType, qrCode }
 */
router.post('/withdraw', async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const payoutId = String(req.body.payoutId || req.body.id || '').trim();
    const accountName = String(req.body.accountName || '').trim();
    const methodType = String(req.body.methodType || req.body.bankName || 'MARIBANK').toUpperCase();
    const channel = methodType === 'WISE' ? 'Wise' : 'MariBank';
    const qr = parsePayoutQr(req.body.qrCode || req.body.qrDataUrl);
    if (accountName.length < 2) {
      return res.status(400).json({ success: false, message: 'Enter the account holder name.' });
    }
    if (!qr.ok) {
      return res.status(400).json({ success: false, message: qr.message });
    }
    if (!payoutId || !mongoose.Types.ObjectId.isValid(payoutId)) {
      return res.status(400).json({ success: false, message: 'payoutId is required' });
    }

    const username = String(req.user.username || '').trim();
    const payout = await AdminPayout.findById(payoutId);
    if (!payout) {
      return res.status(404).json({ success: false, message: 'Payout not found' });
    }
    if (String(payout.adminUsername || '').toLowerCase() !== username.toLowerCase()) {
      return res.status(403).json({ success: false, message: 'You can only withdraw your own fees.' });
    }
    if (!isDisbursed(payout.status)) {
      return res.status(400).json({
        success: false,
        message: 'Funds are not available for withdrawal or have already been requested.',
      });
    }
    const amountCheck = validateWithdrawAmount(payout.totalAmount);
    if (!amountCheck.ok) {
      return res.status(400).json({
        success: false,
        code: amountCheck.code,
        message: amountCheck.message,
      });
    }

    const now = new Date();
    payout.status = 'withdrawal_requested';
    payout.withdrawalRequestedAt = now;
    payout.payoutReference = {
      bankName: channel,
      accountName: '',
      maskedAccountNumber: '',
    };
    payout.notes = [payout.notes, `Withdrawal requested ${now.toISOString()}`].filter(Boolean).join('\n').slice(0, 2000);
    await payout.save();

    const admin = await Admin.findOne({
      username: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
    })
      .select('username email firstName lastName adminRole')
      .lean();

    const mailed = await sendWithdrawalEmailToAccounting({
      roleLabel: 'Admin',
      displayName: adminDisplayName(admin || { username }),
      username,
      email: (admin && admin.email) || '',
      amount: payout.totalAmount,
      periodLabel: payout.periodKey,
      bankName: channel,
      accountName,
      qrDataUrl: req.body.qrCode || req.body.qrDataUrl,
    });
    if (!mailed || !mailed.success) {
      payout.status = 'disbursed';
      payout.withdrawalRequestedAt = null;
      payout.payoutReference = { bankName: '', accountName: '', maskedAccountNumber: '' };
      await payout.save();
      return res.status(502).json({
        success: false,
        message: 'Could not email the QR code to support. Nothing was submitted. Try again.',
      });
    }

    res.json({
      success: true,
      message: 'Withdrawal request emailed to support@remoedph.com with your QR code.',
      payoutId: String(payout._id),
      status: payout.status,
    });
  } catch (e) {
    console.error('POST /admin-fee/withdraw', e);
    res.status(500).json({ success: false, message: e.message || 'Withdrawal failed' });
  }
});

/**
 * Accounting marks admin payout completed after MariBank transfer.
 * Body: { payoutId }
 */
router.post('/complete', async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const payoutId = String(req.body.payoutId || req.body.id || '').trim();
    if (!payoutId || !mongoose.Types.ObjectId.isValid(payoutId)) {
      return res.status(400).json({ success: false, message: 'payoutId is required' });
    }
    const payout = await AdminPayout.findById(payoutId);
    if (!payout) {
      return res.status(404).json({ success: false, message: 'Payout not found' });
    }
    if (!isWithdrawRequested(payout.status)) {
      return res.status(400).json({
        success: false,
        message: 'Only withdrawal_requested payouts can be marked completed.',
      });
    }
    payout.status = 'completed';
    payout.completedAt = new Date();
    payout.paidAt = payout.paidAt || new Date();
    payout.notes = [payout.notes, `Completed by ${req.user.username}`].filter(Boolean).join('\n').slice(0, 2000);
    await payout.save();

    try {
      const notifyTeacher = require('./services/notifyService').notifyTeacher;
      await notifyTeacher(
        payout.adminUsername,
        'salary',
        `Your MariBank admin fee of ₱${Number(payout.totalAmount || 0).toFixed(2)} (${payout.periodKey}) is complete.`
      );
    } catch (_n) { /* ignore */ }

    res.json({ success: true, message: 'Admin fee marked completed', payoutId: String(payout._id) });
  } catch (e) {
    console.error('POST /admin-fee/complete', e);
    res.status(500).json({ success: false, message: e.message || 'Complete failed' });
  }
});

/**
 * Payment history for Admin Payroll (mirrors teacher payment-history filters).
 * Query: username (optional), status=paid|pending|all (optional).
 */
router.get('/payment-history', async (req, res) => {
  try {
    const usernameFilter = String(req.query.username || req.query.adminUsername || '').trim();
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const periodKey = String(req.query.period || req.query.periodKey || '').trim();
    const q = {};
    if (usernameFilter) {
      q.adminUsername = new RegExp(
        '^' + usernameFilter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$',
        'i'
      );
    }
    if (periodKey && parsePayPeriodKey(periodKey)) {
      q.periodKey = periodKey;
    }
    if (statusFilter === 'paid' || statusFilter === 'success' || statusFilter === 'completed') {
      q.status = { $in: ['paid', 'completed'] };
    } else if (statusFilter === 'withdrawn') {
      q.status = { $in: ['withdrawal_requested', 'completed', 'paid'] };
    } else if (statusFilter === 'pending') {
      q.status = { $in: ['draft', 'generated', 'disbursed', 'withdrawal_requested'] };
    } else if (statusFilter === 'withdrawal_requested' || statusFilter === 'processing') {
      q.status = 'withdrawal_requested';
    } else if (statusFilter === 'disbursed') {
      q.status = 'disbursed';
    } else if (statusFilter === 'void') {
      q.status = 'void';
    }

    const rows = await AdminPayout.find(q).sort({ periodKey: -1, paidAt: -1, updatedAt: -1 }).limit(200).lean();
    const payments = rows.map((p) => {
      let statusLabel = 'Pending';
      if (isCompleted(p.status)) statusLabel = 'Success';
      else if (isWithdrawRequested(p.status)) statusLabel = 'WithdrawalRequested';
      else if (isDisbursed(p.status)) statusLabel = 'Disbursed';
      else if (p.status === 'void') statusLabel = 'Void';
      return {
        _id: String(p._id),
        adminUsername: p.adminUsername,
        period: p.periodKey,
        periodKey: p.periodKey,
        periodStart: p.periodStart,
        periodEnd: p.periodEnd,
        amount: Number(p.totalAmount) || 0,
        grossSales: Number(p.grossSales) || 0,
        completedShifts: Number(p.completedShifts) || 0,
        totalHours: Number(p.totalHours) || 0,
        status: statusLabel,
        rawStatus: p.status,
        payoutReference: p.payoutReference || null,
        issueDate: p.paidAt || p.disbursedAt || p.generatedAt || p.updatedAt || p.createdAt,
        paidBy: p.paidBy || '',
        notes: p.notes || '',
        canMarkCompleted: isWithdrawRequested(p.status),
        withdrawn: isWithdrawRequested(p.status) || isCompleted(p.status),
      };
    });

    res.json({ success: true, payments });
  } catch (e) {
    console.error('GET /admin-fee/payment-history', e);
    res.status(500).json({ success: false, message: e.message || 'Failed to load payment history' });
  }
});

/** Signed-in admin's own fee history (Admin Fee page). */
router.get('/my-payment-history', async (req, res) => {
  try {
    const username = String(req.user.username || '').trim();
    if (!username) {
      return res.status(400).json({ success: false, message: 'Admin username missing' });
    }
    const rows = await AdminPayout.find({
      adminUsername: new RegExp('^' + username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
    })
      .sort({ periodKey: -1, updatedAt: -1 })
      .limit(40)
      .lean();
    const payments = rows.map((p) => ({
      _id: String(p._id),
      period: p.periodKey,
      periodKey: p.periodKey,
      amount: Number(p.totalAmount) || 0,
      status: p.status,
      withdrawn: isWithdrawRequested(p.status) || isCompleted(p.status),
      released: isReleased(p.status),
      issueDate: p.paidAt || p.disbursedAt || p.generatedAt || p.updatedAt || p.createdAt,
      walletLabel:
        isWithdrawRequested(p.status) || isCompleted(p.status)
          ? 'Withdrawn'
          : isDisbursed(p.status)
            ? 'Available to Withdraw'
            : 'Pending',
    }));
    res.json({ success: true, payments });
  } catch (e) {
    console.error('GET /admin-fee/my-payment-history', e);
    res.status(500).json({ success: false, message: e.message || 'Failed to load payment history' });
  }
});

/** Lightweight admin list for payment-history filter dropdown. */
router.get('/admins-filter-list', async (req, res) => {
  try {
    const admins = await Admin.find({ status: { $ne: 'suspended' } })
      .select('username email firstName lastName adminRole')
      .sort({ username: 1 })
      .lean();
    res.json({
      success: true,
      admins: admins.map((a) => ({
        username: a.username,
        email: a.email || '',
        name: adminDisplayName(a),
        role: roleLabel(a.adminRole),
      })),
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message || 'Failed to load admins' });
  }
});

module.exports = router;
module.exports.getCurrentPayPeriodKey = getCurrentPayPeriodKey;
module.exports.parsePayPeriodKey = parsePayPeriodKey;
