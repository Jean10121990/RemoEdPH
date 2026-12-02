'use strict';

const mongoose = require('mongoose');
const Teacher = require('../models/Teacher');
const WithdrawalRequest = require('../models/WithdrawalRequest');
const LedgerTransaction = require('../models/LedgerTransaction');
const { encryptPiiString, decryptPiiString, isPiiEncryptionEnabled } = require('../utils/piiCrypto');
const {
  isDisbursed,
  isWithdrawRequested,
  maskAccount,
  validateWithdrawAmount,
  sendWithdrawalEmailToAccounting,
  MIN_WITHDRAW_PHP,
} = require('./payrollWithdrawService');

const SUPPORTED_CURRENCIES = ['PHP', 'USD', 'EUR', 'GBP', 'ZAR', 'TRY', 'XAF', 'NGN', 'KES', 'GHS', 'CAD', 'AUD', 'SGD', 'JPY', 'KRW', 'TWD'];
const OPEN_STATUSES = ['PENDING_ADMIN_APPROVAL', 'APPROVED_READY_FOR_RELEASE', 'PROCESSING'];
const RELEASE_NOTE = 'Withdrawals stay Pending Admin Approval until an admin reviews them. Salary is not released automatically, including when the payroll window is still closed. Transfer and foreign-exchange fees are paid by the teacher.';

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function currencyOk(code) {
  const c = String(code || 'PHP').trim().toUpperCase();
  return SUPPORTED_CURRENCIES.indexOf(c) === -1 ? '' : c;
}

function disbursedRows(teacher) {
  return (teacher.paymentHistory || []).filter((row) => row && isDisbursed(row.status) && Number(row.amount) > 0);
}

function availableFromRows(rows) {
  return round2(rows.reduce((sum, row) => sum + Number(row.amount || 0), 0));
}

function publicProfile(teacher) {
  const profile = (teacher && teacher.payoutProfile) || {};
  if (!profile.methodType) return null;
  return {
    methodType: profile.methodType,
    accountHolderName: profile.accountHolderName || '',
    maskedAccountNumber: profile.maskedAccountNumber || '',
    notes: profile.notes || '',
    targetCurrency: profile.targetCurrency || 'PHP',
    recipientId: profile.recipientId || '',
    recipientSummary: profile.recipientSummary || '',
    deliveryMethod: profile.deliveryMethod || 'BANK_TRANSFER',
  };
}

function pickRows(rows, amount, paymentId) {
  if (paymentId) {
    const row = rows.find((item) => String(item._id) === String(paymentId));
    if (!row) return { ok: false, message: 'That released payment was not found.' };
    if (Math.abs(Number(row.amount) - amount) > 0.009) {
      return { ok: false, message: 'Withdraw the full released amount for this cut-off.' };
    }
    return { ok: true, rows: [row] };
  }
  const total = availableFromRows(rows);
  if (Math.abs(total - amount) > 0.009) {
    return { ok: false, message: 'Withdraw the available released balance.' };
  }
  return { ok: true, rows };
}

function parseWiseQuote(data) {
  const body = data && typeof data === 'object' ? data : {};
  const options = Array.isArray(body.paymentOptions) ? body.paymentOptions : [];
  const balance = options.find((item) => item && item.payIn === 'BALANCE' && !item.disabled)
    || options.find((item) => item && item.payIn === 'BALANCE')
    || null;
  const feePhp = balance && balance.fee ? Number(balance.fee.total) : 0;
  const netTargetAmount = balance ? Number(balance.targetAmount) : 0;
  return {
    quoteId: String(body.id || ''),
    rate: Number(body.rate) || null,
    feePhp: Number.isFinite(feePhp) ? round2(feePhp) : 0,
    netTargetAmount: Number.isFinite(netTargetAmount) ? round2(netTargetAmount) : 0,
    estimatedDelivery: balance && balance.estimatedDelivery ? String(balance.estimatedDelivery) : '',
  };
}

async function wiseQuote(targetCurrency, sourceAmount) {
  const token = String(process.env.WISE_API_TOKEN || '').trim();
  const profileId = String(process.env.WISE_PROFILE_ID || '').trim();
  if (!token || !profileId) {
    return { ok: false, status: 503, message: 'Wise quotes are not configured on this server.' };
  }
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, 15000);
  try {
    const response = await fetch(
      'https://api.wise.com/v3/profiles/' + encodeURIComponent(profileId) + '/quotes',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          sourceCurrency: 'PHP',
          targetCurrency,
          sourceAmount: Number(sourceAmount),
          payOut: 'BANK_TRANSFER',
        }),
        signal: controller.signal,
      }
    );
    const data = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      return { ok: false, status: 502, message: 'Wise could not price this transfer. Try again, or choose MariBank.' };
    }
    const parsed = parseWiseQuote(data);
    if (!parsed.quoteId) {
      return { ok: false, status: 502, message: 'Wise could not price this transfer. Try again, or choose MariBank.' };
    }
    return { ok: true, quote: parsed };
  } catch (_err) {
    return { ok: false, status: 502, message: 'Wise could not price this transfer. Try again, or choose MariBank.' };
  } finally {
    clearTimeout(timer);
  }
}

async function wiseTransferDraft(quoteId, recipientId) {
  const token = String(process.env.WISE_API_TOKEN || '').trim();
  if (!token || !quoteId || !recipientId) return { ok: false };
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, 15000);
  try {
    const response = await fetch('https://api.wise.com/v1/transfers', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        targetAccount: recipientId,
        quoteUuid: quoteId,
        customerTransactionId: new mongoose.Types.ObjectId().toString(),
        details: { reference: 'RemoEd PH' },
      }),
      signal: controller.signal,
    });
    const data = await response.json().catch(function () { return {}; });
    if (!response.ok || !data.id) return { ok: false };
    return { ok: true, id: String(data.id) };
  } catch (_err) {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function wiseFund(transferId) {
  const token = String(process.env.WISE_API_TOKEN || '').trim();
  const profileId = String(process.env.WISE_PROFILE_ID || '').trim();
  if (process.env.WISE_AUTO_FUND !== 'true' || !token || !profileId || !transferId) return { ok: false };
  const controller = new AbortController();
  const timer = setTimeout(function () { controller.abort(); }, 15000);
  try {
    const response = await fetch(
      'https://api.wise.com/v3/profiles/' + encodeURIComponent(profileId) + '/transfers/' + encodeURIComponent(transferId) + '/payments',
      {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ type: 'BALANCE' }),
        signal: controller.signal,
      }
    );
    return { ok: response.ok };
  } catch (_err) {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

async function refreshBalances(teacher) {
  const available = availableFromRows(disbursedRows(teacher));
  const pendingRows = await WithdrawalRequest.find({
    teacherId: teacher.teacherId,
    status: { $in: OPEN_STATUSES },
  }).select('grossPhpAmount').lean();
  const pending = round2(pendingRows.reduce((sum, row) => sum + Number(row.grossPhpAmount || 0), 0));
  teacher.availableBalance = available;
  teacher.pendingWithdrawalBalance = pending;
}

function displayName(teacher) {
  return (teacher.name && String(teacher.name).trim())
    || [teacher.firstName, teacher.lastName].filter(Boolean).join(' ').trim()
    || teacher.username
    || teacher.teacherId;
}

async function saveMethod(teacherId, body) {
  const teacher = await Teacher.findOne({ teacherId });
  if (!teacher) return { ok: false, status: 404, message: 'Teacher not found.' };
  const methodType = String(body.methodType || '').trim().toUpperCase();
  if (methodType !== 'MARIBANK' && methodType !== 'WISE') {
    return { ok: false, status: 400, message: 'Choose MariBank or Wise.' };
  }
  const profile = teacher.payoutProfile || {};
  profile.methodType = methodType;
  profile.accountHolderName = String(body.accountHolderName || body.accountName || '').trim().slice(0, 120);
  profile.notes = String(body.notes || '').trim().slice(0, 300);
  if (methodType === 'MARIBANK') {
    const accountNumber = String(body.accountNumber || '').replace(/\s+/g, '');
    if (profile.accountHolderName.length < 2) {
      return { ok: false, status: 400, message: 'Account holder name is required.' };
    }
    if (accountNumber) {
      if (accountNumber.length < 6) {
        return { ok: false, status: 400, message: 'MariBank account number or mobile number is required.' };
      }
      profile.accountNumberEnc = isPiiEncryptionEnabled() ? encryptPiiString(accountNumber) : '';
      profile.maskedAccountNumber = maskAccount(accountNumber);
    } else if (!profile.maskedAccountNumber) {
      return { ok: false, status: 400, message: 'MariBank account number or mobile number is required.' };
    }
    profile.targetCurrency = 'PHP';
    profile.deliveryMethod = 'BANK_TRANSFER';
  } else {
    const targetCurrency = currencyOk(body.targetCurrency);
    if (!targetCurrency) return { ok: false, status: 400, message: 'Choose a supported Wise currency.' };
    profile.targetCurrency = targetCurrency;
    profile.recipientId = String(body.recipientId || profile.recipientId || '').trim().slice(0, 80);
    profile.recipientSummary = String(body.recipientSummary || profile.recipientSummary || '').trim().slice(0, 160);
    profile.deliveryMethod = 'BANK_TRANSFER';
    if (!profile.recipientSummary && !profile.recipientId) {
      return { ok: false, status: 400, message: 'Add a Wise recipient id or a short account summary.' };
    }
  }
  teacher.payoutProfile = profile;
  teacher.markModified('payoutProfile');
  await refreshBalances(teacher);
  await teacher.save();
  return { ok: true, profile: publicProfile(teacher), availableBalance: teacher.availableBalance };
}

async function requestWithdraw(input) {
  const teacherId = String(input.teacherId || '').trim();
  const teacher = await Teacher.findOne({ teacherId });
  if (!teacher) return { ok: false, status: 404, message: 'Teacher not found.' };
  const methodType = String(input.methodType || (teacher.payoutProfile && teacher.payoutProfile.methodType) || '').toUpperCase();
  if (methodType !== 'MARIBANK' && methodType !== 'WISE') {
    return { ok: false, status: 400, message: 'Save a MariBank or Wise payout method first.' };
  }
  const rows = disbursedRows(teacher);
  const available = availableFromRows(rows);
  const paymentId = String(input.paymentId || '').trim();
  let amount = Number(input.grossPhpAmount);
  if (!Number.isFinite(amount) && paymentId) {
    const match = rows.find((row) => String(row._id) === paymentId);
    amount = match ? Number(match.amount) : NaN;
  }
  const amountCheck = validateWithdrawAmount(amount);
  if (!amountCheck.ok) return { ok: false, status: 400, code: amountCheck.code, message: amountCheck.message };
  if (amountCheck.amount > available + 0.009) {
    return { ok: false, status: 400, message: 'That amount is above the available balance.' };
  }
  const picked = pickRows(rows, amountCheck.amount, paymentId);
  if (!picked.ok) return { ok: false, status: 400, message: picked.message };

  const profile = teacher.payoutProfile || {};
  let quote = null;
  let targetCurrency = 'PHP';
  let feePhp = 0;
  let rate = null;
  let net = amountCheck.amount;
  let accountForEmail = '';
  let accountName = String(input.accountHolderName || input.accountName || profile.accountHolderName || '').trim();

  if (methodType === 'WISE') {
    targetCurrency = currencyOk(input.targetCurrency || profile.targetCurrency);
    if (!targetCurrency) return { ok: false, status: 400, message: 'Choose a supported Wise currency.' };
    if (!profile.recipientId && !profile.recipientSummary && !input.recipientId) {
      return { ok: false, status: 400, message: 'Save a Wise recipient before withdrawing.' };
    }
    const quoted = await wiseQuote(targetCurrency, amountCheck.amount);
    if (!quoted.ok) return { ok: false, status: quoted.status, message: quoted.message };
    quote = quoted.quote;
    feePhp = quote.feePhp;
    rate = quote.rate;
    net = quote.netTargetAmount;
  } else {
    const rawNumber = String(input.accountNumber || '').replace(/\s+/g, '');
    if (rawNumber) {
      if (rawNumber.length < 6 || accountName.length < 2) {
        return { ok: false, status: 400, message: 'Account holder name and MariBank account number are required.' };
      }
      accountForEmail = rawNumber;
      profile.methodType = 'MARIBANK';
      profile.accountHolderName = accountName;
      profile.accountNumberEnc = isPiiEncryptionEnabled() ? encryptPiiString(rawNumber) : '';
      profile.maskedAccountNumber = maskAccount(rawNumber);
      profile.targetCurrency = 'PHP';
    } else if (profile.methodType === 'MARIBANK' && profile.accountNumberEnc) {
      accountForEmail = decryptPiiString(profile.accountNumberEnc);
      accountName = accountName || profile.accountHolderName;
    } else {
      return { ok: false, status: 400, message: 'Save a MariBank account before withdrawing.' };
    }
  }

  const now = new Date();
  picked.rows.forEach((row) => {
    row.status = 'WITHDRAWAL_REQUESTED';
    row.withdrawalRequestedAt = now;
    row.paymentMethod = methodType === 'WISE' ? 'Wise' : 'MariBank';
    row.payoutReference = {
      bankName: methodType === 'WISE' ? 'Wise' : 'MariBank',
      accountName: accountName,
      maskedAccountNumber: methodType === 'WISE'
        ? (profile.recipientSummary || profile.maskedAccountNumber || '')
        : (profile.maskedAccountNumber || maskAccount(accountForEmail)),
    };
  });

  const request = await WithdrawalRequest.create({
    teacherId,
    teacherMongoId: teacher._id,
    paymentHistoryIds: picked.rows.map((row) => row._id),
    grossPhpAmount: amountCheck.amount,
    methodType,
    targetCurrency,
    quotedExchangeRate: rate,
    quotedFeePhp: feePhp,
    estimatedNetTargetAmount: net,
    status: 'PENDING_ADMIN_APPROVAL',
    releaseWindowNote: RELEASE_NOTE,
    wiseQuoteId: quote ? quote.quoteId : '',
    payoutSummary: methodType === 'WISE'
      ? (profile.recipientSummary || profile.recipientId || '')
      : (profile.maskedAccountNumber || maskAccount(accountForEmail)),
  });
  await LedgerTransaction.create({
    teacherId,
    withdrawalId: request._id,
    type: 'RESERVE',
    amountPhp: amountCheck.amount,
    note: 'Reserved for admin approval',
  });
  teacher.payoutProfile = profile;
  teacher.markModified('payoutProfile');
  teacher.markModified('paymentHistory');
  await refreshBalances(teacher);
  await teacher.save();

  const periodLabel = picked.rows.map((row) => row.duration).filter(Boolean).join(', ');
  if (methodType === 'MARIBANK') {
    await sendWithdrawalEmailToAccounting({
      roleLabel: 'Teacher',
      displayName: displayName(teacher),
      username: teacher.username || teacherId,
      email: teacher.email || '',
      amount: amountCheck.amount,
      periodLabel,
      bankName: 'MariBank',
      accountName,
      accountNumber: accountForEmail,
    });
  } else {
    try {
      const emailService = require('../emailService');
      const text = [
        'A Wise withdrawal is pending admin approval.',
        'Teacher: ' + displayName(teacher),
        'Username: ' + (teacher.username || teacherId),
        'Gross PHP: ' + amountCheck.amount,
        'Currency: ' + targetCurrency,
        'Fee PHP: ' + feePhp,
        'Estimated net: ' + net,
        'Recipient: ' + (profile.recipientSummary || profile.recipientId || ''),
        'Do not treat this email as payment.',
      ].join('\n');
      if (typeof emailService.sendRawEmail === 'function') {
        await emailService.sendRawEmail(
          process.env.ACCOUNTING_PAYOUT_EMAIL || 'support@remoedph.com',
          'Wise withdrawal pending — ' + displayName(teacher),
          '<p>A Wise withdrawal is pending admin approval. The teacher pays the transfer fee.</p><pre>' + text.replace(/[&<>]/g, '') + '</pre>',
          text
        );
      }
    } catch (_err) { /* email is a notice, not the approval */ }
  }

  return {
    ok: true,
    request: serializeRequest(request),
    availableBalance: teacher.availableBalance,
    pendingWithdrawalBalance: teacher.pendingWithdrawalBalance,
  };
}

function serializeRequest(row) {
  return {
    id: String(row._id),
    teacherId: row.teacherId,
    grossPhpAmount: row.grossPhpAmount,
    methodType: row.methodType,
    targetCurrency: row.targetCurrency || 'PHP',
    quotedExchangeRate: row.quotedExchangeRate,
    quotedFeePhp: row.quotedFeePhp || 0,
    estimatedNetTargetAmount: row.estimatedNetTargetAmount || 0,
    status: row.status,
    releaseWindowNote: row.releaseWindowNote || RELEASE_NOTE,
    adminRemarks: row.adminRemarks || '',
    reviewedBy: row.reviewedBy || '',
    reviewedAt: row.reviewedAt,
    wiseQuoteId: row.wiseQuoteId || '',
    wiseTransferId: row.wiseTransferId || '',
    payoutSummary: row.payoutSummary || '',
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function listMine(teacherId) {
  const teacher = await Teacher.findOne({ teacherId });
  if (!teacher) return { ok: false, status: 404, message: 'Teacher not found.' };
  await refreshBalances(teacher);
  await teacher.save();
  const rows = await WithdrawalRequest.find({ teacherId }).sort({ createdAt: -1 }).limit(50).lean();
  return {
    ok: true,
    availableBalance: teacher.availableBalance,
    pendingWithdrawalBalance: teacher.pendingWithdrawalBalance,
    profile: publicProfile(teacher),
    requests: rows.map(serializeRequest),
  };
}

async function listAdmin(status) {
  const query = {};
  const wanted = String(status || '').trim();
  if (wanted) query.status = wanted;
  const rows = await WithdrawalRequest.find(query).sort({ createdAt: -1 }).limit(200).lean();
  const ids = [...new Set(rows.map((row) => row.teacherId))];
  const teachers = await Teacher.find({ teacherId: { $in: ids } })
    .select('teacherId username email name firstName lastName payoutProfile')
    .lean();
  const byId = {};
  teachers.forEach((teacher) => { byId[teacher.teacherId] = teacher; });
  return rows.map((row) => {
    const teacher = byId[row.teacherId] || {};
    return Object.assign(serializeRequest(row), {
      teacherName: displayName(teacher),
      username: teacher.username || '',
      email: teacher.email || '',
    });
  });
}

async function review(id, action, adminName, remarks) {
  if (!mongoose.isValidObjectId(id)) return { ok: false, status: 400, message: 'Unknown request.' };
  const request = await WithdrawalRequest.findById(id);
  if (!request) return { ok: false, status: 404, message: 'Withdrawal request not found.' };
  const teacher = await Teacher.findOne({ teacherId: request.teacherId });
  if (!teacher) return { ok: false, status: 404, message: 'Teacher not found.' };
  const note = String(remarks || '').trim().slice(0, 500);

  if (action === 'approve') {
    if (request.status !== 'PENDING_ADMIN_APPROVAL') {
      return { ok: false, status: 400, message: 'Only a pending request can be approved.' };
    }
    request.status = 'APPROVED_READY_FOR_RELEASE';
    request.reviewedBy = String(adminName || '').slice(0, 120);
    request.reviewedAt = new Date();
    if (note) request.adminRemarks = note;
    if (request.methodType === 'WISE' && request.wiseQuoteId) {
      const profile = teacher.payoutProfile || {};
      const draft = await wiseTransferDraft(request.wiseQuoteId, profile.recipientId);
      if (draft.ok) {
        request.wiseTransferId = draft.id;
        request.status = 'PROCESSING';
        if (process.env.WISE_AUTO_FUND === 'true') await wiseFund(draft.id);
      } else if (profile.recipientId) {
        request.adminRemarks = [note, 'Wise draft was not created. Release this transfer manually.'].filter(Boolean).join(' ');
      }
    }
    await request.save();
    return { ok: true, request: serializeRequest(request) };
  }

  if (action === 'paid') {
    if (request.status !== 'APPROVED_READY_FOR_RELEASE' && request.status !== 'PROCESSING') {
      return { ok: false, status: 400, message: 'Approve the request before marking it paid.' };
    }
    const ids = (request.paymentHistoryIds || []).map(String);
    (teacher.paymentHistory || []).forEach((row) => {
      if (ids.indexOf(String(row._id)) === -1) return;
      if (!isWithdrawRequested(row.status)) return;
      row.status = 'COMPLETED';
      row.paymentStatus = 'Completed';
      row.completedAt = new Date();
    });
    request.status = 'PAID';
    request.reviewedBy = request.reviewedBy || String(adminName || '').slice(0, 120);
    request.reviewedAt = request.reviewedAt || new Date();
    if (note) request.adminRemarks = note;
    await LedgerTransaction.create({
      teacherId: teacher.teacherId,
      withdrawalId: request._id,
      type: 'FINALIZE',
      amountPhp: request.grossPhpAmount,
      note: 'Marked paid',
    });
    teacher.markModified('paymentHistory');
    await refreshBalances(teacher);
    await teacher.save();
    await request.save();
    return { ok: true, request: serializeRequest(request) };
  }

  if (action === 'reject') {
    if (OPEN_STATUSES.indexOf(request.status) === -1) {
      return { ok: false, status: 400, message: 'This request can no longer be rejected.' };
    }
    if (!note) return { ok: false, status: 400, message: 'A reason is required to reject a withdrawal.' };
    const ids = (request.paymentHistoryIds || []).map(String);
    (teacher.paymentHistory || []).forEach((row) => {
      if (ids.indexOf(String(row._id)) === -1) return;
      if (!isWithdrawRequested(row.status)) return;
      row.status = 'DISBURSED';
      row.withdrawalRequestedAt = null;
    });
    request.status = 'REJECTED';
    request.adminRemarks = note;
    request.reviewedBy = String(adminName || '').slice(0, 120);
    request.reviewedAt = new Date();
    await LedgerTransaction.create({
      teacherId: teacher.teacherId,
      withdrawalId: request._id,
      type: 'RELEASE',
      amountPhp: request.grossPhpAmount,
      note: note,
    });
    teacher.markModified('paymentHistory');
    await refreshBalances(teacher);
    await teacher.save();
    await request.save();
    return { ok: true, request: serializeRequest(request) };
  }

  return { ok: false, status: 400, message: 'Unknown action.' };
}

async function pendingBlocksComplete(paymentId) {
  if (!paymentId) return false;
  const row = await WithdrawalRequest.findOne({
    paymentHistoryIds: paymentId,
    status: 'PENDING_ADMIN_APPROVAL',
  }).select('_id').lean();
  return !!row;
}

async function syncPaidFromPayment(teacher, paymentId, adminName) {
  const request = await WithdrawalRequest.findOne({
    paymentHistoryIds: paymentId,
    status: { $in: ['PENDING_ADMIN_APPROVAL', 'APPROVED_READY_FOR_RELEASE', 'PROCESSING'] },
  });
  if (!request) return;
  request.status = 'PAID';
  request.reviewedBy = request.reviewedBy || String(adminName || '');
  request.reviewedAt = request.reviewedAt || new Date();
  await LedgerTransaction.create({
    teacherId: teacher.teacherId,
    withdrawalId: request._id,
    type: 'FINALIZE',
    amountPhp: request.grossPhpAmount,
    note: 'Marked paid from payroll history',
  });
  await request.save();
  await refreshBalances(teacher);
  await teacher.save();
}

module.exports = {
  SUPPORTED_CURRENCIES,
  RELEASE_NOTE,
  MIN_WITHDRAW_PHP,
  parseWiseQuote,
  publicProfile,
  saveMethod,
  requestWithdraw,
  listMine,
  listAdmin,
  review,
  wiseQuote,
  pendingBlocksComplete,
  syncPaidFromPayment,
  serializeRequest,
};
