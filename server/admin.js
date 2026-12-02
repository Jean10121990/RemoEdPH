const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');
const router = express.Router();
const Teacher = require('./models/Teacher');
const Student = require('./models/Student');
const Admin = require('./models/Admin');
const LoginLog = require('./models/LoginLog');
const { availablePortalUsername } = require('./utils/portalUsername');
const CancellationRequest = require('./models/CancellationRequest');
const Booking = require('./models/Booking');
const Notification = require('./models/Notification');
const PeerMessage = require('./models/PeerMessage');
const IssueReport = require('./models/IssueReport');
const TimeLog = require('./models/TimeLog');
const { syncAdminAttendanceFromTimeLog } = require('./services/adminAttendanceSync');
const {
  isReleased,
  isDisbursed,
  isWithdrawRequested,
  isCompleted,
  uiLifecycleLabel,
  validateMariBankWithdrawBody,
  sendWithdrawalEmailToAccounting,
  collectCarryForwardFromHistory,
  ALLOWED_BANK,
} = require('./services/payrollWithdrawService');
const Referral = require('./models/Referral');
const AdminAuditLog = require('./models/AdminAuditLog');
const { decryptPiiString } = require('./utils/piiCrypto');
const { execFile } = require('child_process');
const util = require('util');
const os = require('os');
const execFileAsync = util.promisify(execFile);
const {
  verifyAdminApiAuth,
  requireAdmin,
  verifyToken,
  requireTeacher,
  adminRoleGate,
  requireAdminTwoFactorSatisfied,
  requireAdminSessionValid,
  requireSuperAdminDb,
} = require('./authMiddleware');
const { getIo } = require('./realtime');
const {
  peerMessageAttachUpload,
  attachmentFromMulterFile,
  serializeAttachment,
} = require('./utils/peerMessageAttachment');
const { getAverageApiLatencyMs, getSampleCount } = require('./middleware/apiLatencyTracker');
const { getCpuLoadPercent, getMemoryMetrics, getDiskForCwd } = require('./utils/hostMetrics');
const {
  computeRatePer25Min,
  derivePayoutFromHourlyRate25,
  effectivePayoutFields,
  ratePer25FromTeacher,
  TIER_VALUES: PAYOUT_TIER_VALUES,
} = require('./utils/teacherPayoutTier');
const QRCode = require('qrcode');
const { authenticator } = require('otplib');
const { encryptTotpSecret, decryptTotpSecret } = require('./utils/twoFactorSecretCrypto');
const { ADMIN_2FA_ENROLLMENT_PURPOSE } = require('./utils/adminForce2fa');
const { recordAdminLoginActivity, getAdminSessionVersion } = require('./services/adminLoginActivity');
const { generateReferralCode } = require('./utils/referralCode');
const { creditsForPlan, normalizePlanId, PLAN_CREDITS } = require('./config/planCredits');
const { buildTeacherInvitationSignupUrl } = require('./utils/frontendBaseUrl');
const TeacherSlot = require('./models/TeacherSlot');
const { normalizeId } = require('./utils/normalizeId');
const { applyBookingFirstSlotOverlay, padSlotTime } = require('./utils/bookingFirstSlotOverlay');
const { tutorCancellationDeductionPeso, lateMinutePeso } = require('./utils/tutorCancellationDeduction');
const { resolveToCanonicalTeacherId } = require('./services/teacherSlotResolve');
// Allow slight device clock drift during enrollment/verification.
authenticator.options = { window: 2 };
const path = require('path');
const JWT_SECRET = require('./config/jwtSecret').getJwtSecret();
const { ADMIN_JWT_EXPIRES_IN } = require('./config/authTokens');
const multer = require('multer');
const { createGridFsStorage } = require('./services/gridFsMulterStorage');
const { deleteUpload } = require('./services/uploadStore');

/** Safe substring match for Mongo $regex user search */
function escapeRegexForSearch(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** YYYY-MM-DD bounds for the current calendar month (booking.date format). */
function currentMonthDateBounds() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const pad = (n) => String(n).padStart(2, '0');
  const startStr = `${y}-${pad(m + 1)}-01`;
  const lastD = new Date(y, m + 1, 0).getDate();
  const endStr = `${y}-${pad(m + 1)}-${pad(lastD)}`;
  return { startStr, endStr, year: y, month: m + 1 };
}

/** All PeerMessage id variants for a teacher, student, or admin (admin thread + read receipts). */
async function peerMessageLookupKeysForUser(raw) {
  const s = String(raw || '').trim();
  const keys = new Set();
  if (s) keys.add(s);

  if (s.toLowerCase().startsWith('admin:')) {
    const uname = s.slice(6).trim();
    if (uname) {
      keys.add('admin:' + uname);
      keys.add('admin:' + uname.toLowerCase());
      const adminByUser = await Admin.findOne({
        $or: [
          { username: uname },
          { username: new RegExp(`^${escapeRegexForSearch(uname)}$`, 'i') },
          { email: new RegExp(`^${escapeRegexForSearch(uname)}$`, 'i') },
        ],
      })
        .select('username email')
        .lean();
      if (adminByUser) {
        if (adminByUser.username) {
          keys.add('admin:' + String(adminByUser.username));
          keys.add('admin:' + String(adminByUser.username).toLowerCase());
        }
        if (adminByUser.email) {
          keys.add('admin:' + String(adminByUser.email).trim().toLowerCase());
        }
      }
    }
    return Array.from(keys).filter(Boolean);
  }

  const t = await Teacher.findOne({
    $or: [
      { teacherId: s },
      { username: s },
      { email: new RegExp(`^${escapeRegexForSearch(s)}$`, 'i') },
    ],
  })
    .select('teacherId username email')
    .lean();
  if (t) {
    if (t.teacherId) keys.add(String(t.teacherId));
    if (t.username) keys.add(String(t.username));
    if (t.email) keys.add(String(t.email).trim().toLowerCase());
  }

  const st = await Student.findOne({
    $or: [
      { username: s },
      { email: new RegExp(`^${escapeRegexForSearch(s)}$`, 'i') },
    ],
  })
    .select('username email')
    .lean();
  if (st) {
    if (st.username) keys.add(String(st.username));
    if (st.email) keys.add(String(st.email).trim().toLowerCase());
  }

  const admin = await Admin.findOne({
    $or: [
      { username: s },
      { email: new RegExp(`^${escapeRegexForSearch(s)}$`, 'i') },
      { username: new RegExp(`^${escapeRegexForSearch(s)}$`, 'i') },
    ],
  })
    .select('username email')
    .lean();
  if (admin && admin.username) {
    keys.add('admin:' + String(admin.username));
    keys.add('admin:' + String(admin.username).toLowerCase());
    if (admin.email) keys.add('admin:' + String(admin.email).trim().toLowerCase());
  }

  return Array.from(keys).filter(Boolean);
}

/** Canonical id stored in PeerMessage (teacherId for teachers, username for students, admin:username for admins). */
async function canonicalPeerRecipientId(raw) {
  const s = String(raw || '').trim();
  if (!s) return s;
  if (s.toLowerCase().startsWith('admin:')) {
    return 'admin:' + s.slice(6).trim().toLowerCase();
  }
  const admin = await Admin.findOne({
    $or: [
      { username: s },
      { email: new RegExp(`^${escapeRegexForSearch(s)}$`, 'i') },
      { username: new RegExp(`^${escapeRegexForSearch(s)}$`, 'i') },
    ],
  })
    .select('username')
    .lean();
  if (admin && admin.username) {
    return 'admin:' + String(admin.username).trim().toLowerCase();
  }
  const t = await Teacher.findOne({
    $or: [
      { teacherId: s },
      { username: s },
      { email: new RegExp(`^${escapeRegexForSearch(s)}$`, 'i') },
    ],
  })
    .select('teacherId username')
    .lean();
  if (t && t.teacherId) return String(t.teacherId);
  const st = await Student.findOne({
    $or: [
      { username: s },
      { email: new RegExp(`^${escapeRegexForSearch(s)}$`, 'i') },
    ],
  })
    .select('username')
    .lean();
  if (st && st.username) return String(st.username);
  return s;
}

/** Turn stored issue screenshot (absolute path or /uploads/...) into a browser URL */
function normalizeIssueScreenshotUrl(stored) {
  if (stored == null || stored === '') return null;
  const s = String(stored).trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  const normalized = s.replace(/\\/g, '/');
  if (normalized.startsWith('/uploads/')) return normalized.replace(/\/{2,}/g, '/');
  const idx = normalized.toLowerCase().indexOf('/uploads/');
  if (idx !== -1) return normalized.slice(idx).replace(/\/{2,}/g, '/');
  return null;
}

function parseEnrollmentToken(req) {
  const b = req.body || {};
  // Accept token via body or Authorization header.
  const rawBody = b.enrollmentToken || b.token || '';
  if (rawBody) return String(rawBody).trim();
  const auth = req.headers && (req.headers.authorization || req.headers.Authorization);
  const s = typeof auth === 'string' ? auth.trim() : '';
  if (/^bearer\s+/i.test(s)) return s.replace(/^bearer\s+/i, '').trim();
  return '';
}

async function loadAdminFromEnrollmentToken(req) {
  const raw = parseEnrollmentToken(req);
  if (!raw) {
    return { error: 'enrollmentToken is required' };
  }
  let decoded;
  try {
    decoded = jwt.verify(raw, JWT_SECRET);
  } catch (_e) {
    return { error: 'Invalid or expired enrollment token' };
  }
  if (decoded.purpose !== ADMIN_2FA_ENROLLMENT_PURPOSE || !decoded.adminId) {
    return { error: 'Invalid enrollment token' };
  }
  const admin = await Admin.findById(String(decoded.adminId));
  if (!admin) {
    return { error: 'Admin not found' };
  }
  if (admin.isTwoFactorEnabled === true) {
    return { error: 'Two-factor is already enabled. Sign in from the login page.' };
  }
  return { admin };
}

async function loadAdminFromEnrollmentSessionOrToken(req) {
  if (req.session && req.session.admin2faEnroll === true && req.session.admin2faEnrollAdminId) {
    const admin = await Admin.findById(String(req.session.admin2faEnrollAdminId));
    if (!admin) return { error: 'Admin not found' };
    if (admin.isTwoFactorEnabled === true) {
      return { error: 'Two-factor is already enabled. Sign in from the login page.' };
    }
    return { admin };
  }
  return loadAdminFromEnrollmentToken(req);
}

/**
 * Passwordless 2FA enrollment (after admin-login returns enrollmentToken). Must run before adminRouterRbac.
 */
router.post('/2fa-setup-enrollment', async (req, res) => {
  try {
    const { admin, error } = await loadAdminFromEnrollmentSessionOrToken(req);
    if (error) {
      return res.status(401).json({ success: false, message: error });
    }
    let secretPlain;
    if (admin.twoFactorSecret) {
      secretPlain = decryptTotpSecret(admin.twoFactorSecret);
      if (!secretPlain) {
        // Secret was stored in an older/invalid format or encryption key rotated: re-enroll.
        secretPlain = authenticator.generateSecret();
        admin.twoFactorSecret = encryptTotpSecret(secretPlain);
        admin.isTwoFactorEnabled = false;
        admin.twoFactorEnabledAt = null;
        await admin.save();
      }
    } else {
      secretPlain = authenticator.generateSecret();
      admin.twoFactorSecret = encryptTotpSecret(secretPlain);
      admin.isTwoFactorEnabled = false;
      admin.twoFactorEnabledAt = null;
      await admin.save();
    }
    const otpauth = authenticator.keyuri(admin.username, 'RemoEdPH Admin', secretPlain);
    const qrCodeData = await QRCode.toDataURL(otpauth);
    return res.json({ qrCodeData, secret: secretPlain });
  } catch (err) {
    console.error('POST /2fa-setup-enrollment:', err);
    res.status(500).json({ success: false, message: '2FA setup failed' });
  }
});

/**
 * First-time 2FA verification: sets isTwoFactorEnabled and issues admin session + JWT (no prior portal JWT).
 */
router.post('/verify-2fa', async (req, res) => {
  try {
    const { admin, error } = await loadAdminFromEnrollmentSessionOrToken(req);
    if (error) {
      console.log('verify-2fa missing/invalid enrollment token:', {
        hasSession: !!(req.session && req.session.admin2faEnroll),
        authHeaderPresent: !!(req.headers && req.headers.authorization),
        bodyKeys: Object.keys(req.body || {}),
      });
      return res.status(401).json({ success: false, message: error });
    }
    console.log('verify-2fa admin:', { adminId: String(admin._id), username: admin.username });
    console.log('Received Code:', req.body && req.body.code);
    const code = (req.body && req.body.code != null && String(req.body.code).replace(/\s/g, '')) || '';
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ success: false, message: 'Enter a valid 6-digit code.' });
    }
    const plain = decryptTotpSecret(admin.twoFactorSecret);
    if (!plain) {
      return res.status(400).json({ success: false, message: 'Complete QR setup first (POST /api/admin/2fa-setup-enrollment).' });
    }
    const ok = authenticator.verify({ token: code, secret: plain });
    console.log('verify-2fa result:', { ok });
    if (!ok) {
      return res.status(400).json({
        success: false,
        message:
          'Invalid authentication code. Make sure you are using the latest “RemoEdPH Admin” entry you just scanned, and that your device time is set to automatic.',
      });
    }
    admin.isTwoFactorEnabled = true;
    admin.twoFactorEnabledAt = new Date();
    await admin.save();

    const adminRole = admin.adminRole || 'super_admin';
    const sessionVersion = await getAdminSessionVersion(admin._id);
    const token = jwt.sign(
      {
        username: admin.username,
        isAdmin: true,
        role: 'admin',
        adminRole,
        adminId: String(admin._id),
        twoFactorVerified: true,
        sessionVersion,
      },
      JWT_SECRET,
      { expiresIn: ADMIN_JWT_EXPIRES_IN }
    );

    req.session.regenerate((regenErr) => {
      if (regenErr) {
        console.error('Session regenerate error (enrollment verify-2fa):', regenErr);
        return res.status(500).json({ success: false, message: 'Could not create session' });
      }
      req.session.adminAuth = true;
      req.session.adminUsername = admin.username;
      req.session.adminId = String(admin._id);
      req.session.adminRole = adminRole;
      req.session.admin2faVerified = true;
      req.session.adminSessionVersion = sessionVersion;

      req.session.save(async (saveErr) => {
        if (saveErr) {
          console.error('Session save error (enrollment verify-2fa):', saveErr);
          return res.status(500).json({ success: false, message: 'Could not save session' });
        }
        try {
          await recordAdminLoginActivity(req, admin);
        } catch (logErr) {
          console.error('Admin enrollment login activity:', logErr);
        }
        res.json({
          success: true,
          token,
          username: admin.username,
          adminRole,
          message: 'Two-factor authentication is enabled. You are signed in.',
        });
      });
    });
  } catch (err) {
    console.error('POST /verify-2fa (enrollment):', err);
    res.status(500).json({ success: false, message: 'Verification failed' });
  }
});

/** Same chain as adminRouterRbac for routes registered before that middleware. */
function requireAdminApiChain(req, res, next) {
  return verifyAdminApiAuth(req, res, () => {
    requireAdminTwoFactorSatisfied(req, res, () => {
      requireAdminSessionValid(req, res, () => {
        requireAdmin(req, res, next);
      });
    });
  });
}

/**
 * Live lessons right now: Socket.IO rooms with ≥2 clients where at least one socket is teacher and one student.
 * (Mongo "both entered + sessionEndedAt null" over-counts stale bookings that never got sessionEndedAt.)
 */
function countLiveClassroomRooms(io) {
  if (!io || !io.sockets || !io.sockets.adapter || !io.sockets.adapter.rooms) return 0;
  const rooms = io.sockets.adapter.rooms;
  const byId = io.sockets.sockets;
  let n = 0;
  for (const [roomName, clientSet] of rooms) {
    if (!clientSet || clientSet.size < 2) continue;
    const r = String(roomName || '');
    if (!r || r === 'default-room') continue;
    if (r.startsWith('teacher-msg:')) continue;
    let hasTeacher = false;
    let hasStudent = false;
    for (const sid of clientSet) {
      const sock = byId.get(sid);
      if (!sock) continue;
      if (sock.userType === 'teacher') hasTeacher = true;
      if (sock.userType === 'student') hasStudent = true;
    }
    if (hasTeacher && hasStudent) n += 1;
  }
  return n;
}

/**
 * Super-Admin system monitor (registered before global adminRouterRbac so the path always resolves).
 */
router.get('/system-stats', requireAdminApiChain, requireSuperAdminDb, async (req, res) => {
  try {
    const io = getIo();
    let activeSocketConnections = 0;
    const studentKeys = new Set();
    const teacherKeys = new Set();
    const adminKeys = new Set();
    if (io && io.sockets && io.sockets.sockets) {
      activeSocketConnections = io.sockets.sockets.size;
      for (const s of io.sockets.sockets.values()) {
        if (!s) continue;
        const type = String(s.userType || '').toLowerCase();
        const key = s.presenceKey || `${type}:${s.id}`;
        if (type === 'student') studentKeys.add(key);
        else if (type === 'teacher') teacherKeys.add(key);
        else if (type === 'admin') adminKeys.add(key);
      }
    }

    const ongoingClasses = countLiveClassroomRooms(io);

    const memory = getMemoryMetrics();
    const cpuPercent = getCpuLoadPercent();
    const disk = await getDiskForCwd();

    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      hardware: {
        cpuPercent,
        memory,
        disk,
        hostname: os.hostname(),
        platform: process.platform,
        nodeVersion: process.version,
        processUptimeSec: Math.floor(process.uptime()),
      },
      live: {
        activeSocketConnections,
        ongoingClasses,
        studentsOnline: studentKeys.size,
        teachersOnline: teacherKeys.size,
        adminsOnline: adminKeys.size,
      },
      api: {
        averageLatencyMs: getAverageApiLatencyMs(),
        latencySampleCount: getSampleCount(),
        latencyWindowMax: 100,
      },
    });
  } catch (err) {
    console.error('GET /system-stats:', err);
    res.status(500).json({ success: false, message: 'Failed to read system stats.' });
  }
});

const PM2_PROCESS_NAME_RAW = String(process.env.SUPER_MONITOR_PM2_PROCESS || 'remoed-api').trim() || 'remoed-api';
const PM2_PROCESS_NAME = /^[a-zA-Z0-9_.-]+$/.test(PM2_PROCESS_NAME_RAW) ? PM2_PROCESS_NAME_RAW : 'remoed-api';
const PM2_RESTART_DISABLED =
  process.env.SUPER_MONITOR_PM2_RESTART_ENABLED === '0' ||
  String(process.env.SUPER_MONITOR_PM2_RESTART_ENABLED || '').toLowerCase() === 'false';

function stripAnsi(s) {
  return String(s || '').replace(/\u001b\[[0-9;]*m/g, '').trim();
}

async function listPm2ProcessNames() {
  try {
    const { stdout } = await execFileAsync('pm2', ['jlist'], {
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    const list = JSON.parse(String(stdout || '[]'));
    if (!Array.isArray(list)) return [];
    return list
      .map((p) => (p && p.name ? String(p.name) : ''))
      .filter(Boolean);
  } catch (_) {
    return [];
  }
}

router.post('/system-emergency-pm2-restart', requireAdminApiChain, requireSuperAdminDb, async (req, res) => {
  if (PM2_RESTART_DISABLED) {
    return res.status(503).json({
      success: false,
      message: 'Emergency PM2 restart is disabled. Set SUPER_MONITOR_PM2_RESTART_ENABLED=1 (or unset) to allow.',
    });
  }
  const username = req.user && req.user.username ? String(req.user.username) : '';
  try {
    const { stdout, stderr } = await execFileAsync('pm2', ['restart', PM2_PROCESS_NAME], {
      timeout: 120000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    await AdminAuditLog.create({
      action: 'emergency_pm2_restart',
      actorUsername: username,
      actorAdminId: String((req.user && req.user.adminId) || ''),
      ip: String(req.ip || ''),
      userAgent: String(req.get('user-agent') || ''),
      subjectType: 'student',
      details: {
        process: PM2_PROCESS_NAME,
        stdout: String(stdout || '').slice(0, 2000),
        stderr: String(stderr || '').slice(0, 500),
      },
    }).catch(() => {});
    return res.json({
      success: true,
      message: `PM2 restart completed for "${PM2_PROCESS_NAME}".`,
      output: stripAnsi(stdout).slice(0, 8000),
      stderr: stripAnsi(stderr).slice(0, 2000),
    });
  } catch (err) {
    console.error('POST /system-emergency-pm2-restart:', err);
    const raw = stripAnsi((err && err.stderr) || (err && err.message) || 'PM2 restart failed');
    let message = raw || 'PM2 restart failed. Ensure PM2 is installed and on PATH.';
    if (/not found/i.test(raw)) {
      const names = await listPm2ProcessNames();
      message =
        `PM2 process "${PM2_PROCESS_NAME}" not found.` +
        (names.length
          ? ` Running processes: ${names.join(', ')}. Set SUPER_MONITOR_PM2_PROCESS to the correct name.`
          : ' Set SUPER_MONITOR_PM2_PROCESS in .env to your PM2 app name (e.g. remoed-api).');
    }
    return res.status(500).json({
      success: false,
      message,
    });
  }
});

/**
 * RBAC for /api/admin/* — default: admin session/JWT only.
 * Exception: GET /teacher-rate (global rate only, no auth) for reliable service-fee UI.
 * Exception: GET /teacher-rate/:id for authenticated teachers/admins (per-teacher rate).
 */
function adminRouterRbac(req, res, next) {
  const p = req.path || '';
  if (req.method === 'GET' && p === '/teacher-rate') {
    return next();
  }
  const teacherRateRead = req.method === 'GET' && p.startsWith('/teacher-rate/');
  if (teacherRateRead) {
    if (req.session && req.session.adminAuth === true && req.session.adminUsername) {
      req.user = {
        username: req.session.adminUsername,
        isAdmin: true,
        role: 'admin',
        adminId: req.session.adminId || null,
        adminRole: req.session.adminRole || 'super_admin',
        sessionVersion: req.session.adminSessionVersion,
      };
      return requireAdminTwoFactorSatisfied(req, res, () => {
        requireAdminSessionValid(req, res, next);
      });
    }
    return verifyToken(req, res, () => {
      const isAdmin = req.user && (req.user.isAdmin === true || req.user.role === 'admin');
      if (isAdmin) {
        return requireAdminTwoFactorSatisfied(req, res, () => {
          requireAdminSessionValid(req, res, next);
        });
      }
      requireTeacher(req, res, next);
    });
  }
  return verifyAdminApiAuth(req, res, () => {
    requireAdminTwoFactorSatisfied(req, res, () => {
      requireAdminSessionValid(req, res, () => {
        requireAdmin(req, res, next);
      });
    });
  });
}

router.use(adminRouterRbac);
router.use(adminRoleGate);

const adminProfileUploadDir = path.join(__dirname, '../uploads/admin-profiles');
try {
  require('fs').mkdirSync(adminProfileUploadDir, { recursive: true });
} catch (e) {
  /* ignore */
}

const adminProfileStorage = createGridFsStorage({
  prefix: 'admin-profiles',
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '') || '.bin';
    const safe = String(req.user && req.user.username ? req.user.username : 'admin').replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `${safe}-${Date.now()}${ext}`);
  },
});
const adminProfileUpload = multer({
  storage: adminProfileStorage,
  limits: { fileSize: 8 * 1024 * 1024 },
});

const emergencyProofStorage = createGridFsStorage({
  prefix: 'issue-screenshots',
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
    cb(null, 'proof-' + Date.now() + ext);
  },
});
const emergencyProofUpload = multer({
  storage: emergencyProofStorage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (['.jpg', '.jpeg', '.png', '.gif', '.webp', '.pdf'].includes(ext)) return cb(null, true);
    return cb(new Error('Proof must be an image or PDF.'));
  },
});

function optionalEmergencyProof(req, res, next) {
  const ct = String(req.headers['content-type'] || '');
  if (!ct.includes('multipart/form-data')) return next();
  emergencyProofUpload.single('proof')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ success: false, message: err.message || 'Could not upload proof' });
    }
    return next();
  });
}

function adminPublicUploadUrl(stored) {
  if (!stored) return null;
  const s = String(stored).replace(/\\/g, '/');
  if (s.startsWith('/uploads/')) return s;
  return `/uploads/${s.replace(/^\//, '')}`;
}

/** Resolve Admin doc from session adminId, JWT adminId, or username (case-insensitive). */
async function resolveAdminDoc(req) {
  const id = (req.user && req.user.adminId) || (req.session && req.session.adminId);
  if (id && mongoose.isValidObjectId(String(id))) {
    const byId = await Admin.findById(id);
    if (byId) return byId;
  }
  const u = req.user && req.user.username && String(req.user.username).trim();
  if (u) {
    let a = await Admin.findOne({ username: u });
    if (a) return a;
    const esc = u.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    a = await Admin.findOne({ username: new RegExp(`^${esc}$`, 'i') });
    if (a) return a;
  }
  return null;
}

function adminProfileJson(admin) {
  const o = admin.toObject();
  delete o.password;
  delete o.passwordHash;
  delete o.passwordSetupTokenHash;
  delete o.twoFactorSecret;
  o.profilePictureUrl = adminPublicUploadUrl(o.profilePicturePath);
  o.idDocumentUrl = adminPublicUploadUrl(o.idDocumentPath);
  o.nbiClearanceDocumentUrl = adminPublicUploadUrl(o.nbiClearanceDocumentPath);
  return o;
}

/** Current admin profile (password hashes and setup tokens never returned). */
router.get('/me', async (req, res) => {
  try {
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({
        success: false,
        message: 'Could not resolve your admin account. Log out and sign in again.',
      });
    }
    res.json({ success: true, profile: adminProfileJson(admin) });
  } catch (err) {
    console.error('GET /admin/me:', err);
    res.status(500).json({ success: false, message: 'Failed to load profile' });
  }
});

const LEGAL_ADMIN_TOS_VERSION = 'admin-ica-2026-09';
const LEGAL_ADMIN_PRIVACY_VERSION = 'admin-privacy-2026-09';

function parseAdminLegalEffectiveDate(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const d = new Date(String(raw).trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

async function acceptAdminLegalDocument(req, res, fieldKey, version, { requireAssignedRole = false } = {}) {
  try {
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({ success: false, error: 'Could not resolve your admin account.' });
    }

    const legalName = typeof req.body.legalName === 'string' ? req.body.legalName.trim() : '';
    const effectiveDate = parseAdminLegalEffectiveDate(req.body.effectiveDate);
    const assignedRole =
      typeof req.body.assignedRole === 'string' ? req.body.assignedRole.trim() : '';

    if (!legalName) {
      return res.status(400).json({ success: false, error: 'Full legal name is required.' });
    }
    if (!effectiveDate) {
      return res.status(400).json({ success: false, error: 'Effective date is required.' });
    }
    if (requireAssignedRole && !assignedRole) {
      return res.status(400).json({ success: false, error: 'Assigned role / title is required.' });
    }

    const existing = admin[fieldKey] || {};
    if (existing.accepted && existing.version === version) {
      return res.status(409).json({
        success: false,
        error: 'This document has already been signed for the current version.',
        [fieldKey]: existing,
      });
    }

    const payload = {
      accepted: true,
      acceptedAt: new Date(),
      effectiveDate,
      legalName,
      version,
    };
    if (requireAssignedRole) payload.assignedRole = assignedRole;

    admin.set(fieldKey, payload);
    await admin.save();

    res.json({
      success: true,
      message: 'Agreement accepted and saved.',
      [fieldKey]: payload,
    });
  } catch (err) {
    console.error(`Error accepting admin legal document (${fieldKey}):`, err);
    res.status(500).json({ success: false, error: 'Failed to save agreement acceptance.' });
  }
}

router.post('/legal/tos/accept', (req, res) =>
  acceptAdminLegalDocument(req, res, 'tosAgreement', LEGAL_ADMIN_TOS_VERSION, {
    requireAssignedRole: true,
  })
);

router.post('/legal/privacy/accept', (req, res) =>
  acceptAdminLegalDocument(req, res, 'privacyPolicy', LEGAL_ADMIN_PRIVACY_VERSION)
);

/** Some clients request GET on the upload URL; redirect to the static file. */
router.get('/me/profile-picture', async (req, res) => {
  try {
    const admin = await resolveAdminDoc(req);
    if (!admin || !admin.profilePicturePath) {
      return res.status(404).json({ success: false, message: 'No profile picture' });
    }
    const url = adminPublicUploadUrl(admin.profilePicturePath);
    return res.redirect(302, url);
  } catch (err) {
    console.error('GET /me/profile-picture:', err);
    res.status(500).end();
  }
});

/** Return QR for existing secret, or generate and save secret if missing. Enable with POST /2fa-verify. */
router.post('/2fa-setup', async (req, res) => {
  try {
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({ success: false, message: 'Could not resolve your admin account.' });
    }
    let secret;
    if (admin.twoFactorSecret) {
      secret = decryptTotpSecret(admin.twoFactorSecret);
      if (!secret) {
        return res.status(500).json({
          success: false,
          message: 'Stored authenticator secret is unreadable. Contact support.',
        });
      }
    } else {
      secret = authenticator.generateSecret();
      admin.twoFactorSecret = encryptTotpSecret(secret);
      admin.isTwoFactorEnabled = false;
      admin.twoFactorEnabledAt = null;
      await admin.save();
    }
    const otpauth = authenticator.keyuri(admin.username, 'RemoEdPH Admin', secret);
    const qrDataUrl = await QRCode.toDataURL(otpauth);
    res.json({
      success: true,
      qrDataUrl,
      manualEntryKey: secret,
      message: 'Scan the QR code, then confirm with POST /api/admin/2fa-verify and your 6-digit code.',
    });
  } catch (err) {
    console.error('POST /2fa-setup:', err);
    res.status(500).json({ success: false, message: '2FA setup failed' });
  }
});

/** Confirm enrollment: verifies code against stored secret and sets isTwoFactorEnabled true. */
router.post('/2fa-verify', async (req, res) => {
  try {
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({ success: false, message: 'Could not resolve your admin account.' });
    }
    const code = (req.body && req.body.code != null && String(req.body.code).replace(/\s/g, '')) || '';
    if (!/^\d{6}$/.test(code)) {
      return res.status(400).json({ success: false, message: 'Enter a valid 6-digit code.' });
    }
    const plain = decryptTotpSecret(admin.twoFactorSecret);
    if (!plain) {
      return res.status(400).json({ success: false, message: 'Run 2FA setup first.' });
    }
    const ok = authenticator.verify({ token: code, secret: plain });
    if (!ok) {
      return res.status(400).json({ success: false, message: 'Invalid authentication code.' });
    }
    admin.isTwoFactorEnabled = true;
    admin.twoFactorEnabledAt = new Date();
    await admin.save();
    if (req.session && req.session.adminAuth) {
      req.session.admin2faVerified = true;
      await new Promise((resolve, reject) => {
        req.session.save((e) => (e ? reject(e) : resolve()));
      });
    }
    const adminRole = admin.adminRole || 'super_admin';
    const sessionVersion = Number(admin.sessionVersion) || 0;
    const token = jwt.sign(
      {
        username: admin.username,
        isAdmin: true,
        role: 'admin',
        adminRole,
        adminId: String(admin._id),
        twoFactorVerified: true,
        sessionVersion,
      },
      JWT_SECRET,
      { expiresIn: ADMIN_JWT_EXPIRES_IN }
    );
    res.json({
      success: true,
      message: 'Two-factor authentication is enabled for your account.',
      token,
      adminRole,
    });
  } catch (err) {
    console.error('POST /2fa-verify:', err);
    res.status(500).json({ success: false, message: '2FA verification failed' });
  }
});

/** Recent admin sign-ins (device / IP) for Security settings UI. */
router.get('/security/login-logs', async (req, res) => {
  try {
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit || '15'), 10) || 15));
    const logs = await LoginLog.find({ adminId: admin._id })
      .sort({ timestamp: -1 })
      .limit(limit)
      .lean();
    res.json({ success: true, logs });
  } catch (err) {
    console.error('GET /security/login-logs:', err);
    res.status(500).json({ success: false, message: 'Failed to load login activity' });
  }
});

/** Bump sessionVersion so other browsers lose cookie/JWT validity; current session refreshed. */
router.post('/security/logout-other-sessions', async (req, res) => {
  try {
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    admin.sessionVersion = (Number(admin.sessionVersion) || 0) + 1;
    await admin.save();
    const sv = Number(admin.sessionVersion) || 0;
    if (req.session && req.session.adminAuth) {
      req.session.adminSessionVersion = sv;
      await new Promise((resolve, reject) => {
        req.session.save((e) => (e ? reject(e) : resolve()));
      });
    }
    const adminRole = admin.adminRole || 'super_admin';
    const token = jwt.sign(
      {
        username: admin.username,
        isAdmin: true,
        role: 'admin',
        adminRole,
        adminId: String(admin._id),
        twoFactorVerified: true,
        sessionVersion: sv,
      },
      JWT_SECRET,
      { expiresIn: ADMIN_JWT_EXPIRES_IN }
    );
    res.json({ success: true, token, adminRole, message: 'Other sessions were signed out.' });
  } catch (err) {
    console.error('POST /security/logout-other-sessions:', err);
    res.status(500).json({ success: false, message: 'Could not revoke other sessions' });
  }
});

router.put('/me', async (req, res) => {
  try {
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({
        success: false,
        message: 'Could not resolve your admin account. Log out and sign in again.',
      });
    }

    const b = req.body || {};
    const stringFields = [
      'firstName',
      'lastName',
      'email',
      'address',
      'contactPhone',
      'education',
      'experience',
      'certificates',
    ];
    stringFields.forEach((k) => {
      if (b[k] !== undefined) admin[k] = String(b[k]);
    });
    if (b.birthday !== undefined) {
      admin.birthday = b.birthday ? new Date(b.birthday) : null;
    }
    if (b.nbiClearanceStatus !== undefined) {
      const allowed = ['none', 'pending', 'submitted', 'verified'];
      if (allowed.includes(String(b.nbiClearanceStatus))) {
        admin.nbiClearanceStatus = b.nbiClearanceStatus;
      }
    }

    const newPassword = b.newPassword && String(b.newPassword).trim();
    if (newPassword) {
      const pwdRe = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
      if (!pwdRe.test(newPassword)) {
        return res.status(400).json({
          success: false,
          message: 'New password must be 8+ chars with uppercase, lowercase, a number, and a symbol.',
        });
      }
      const hash = admin.passwordHash || admin.password;
      if (hash) {
        const cur = b.currentPassword && String(b.currentPassword);
        if (!cur || !(await bcrypt.compare(cur, hash))) {
          return res.status(400).json({ success: false, message: 'Current password is incorrect.' });
        }
      }
      admin.passwordHash = await bcrypt.hash(newPassword, 12);
      admin.password = undefined;
      admin.mustSetPassword = false;
      admin.hasGeneratedPassword = false;
    }

    await admin.save();
    res.json({ success: true, profile: adminProfileJson(admin) });
  } catch (err) {
    console.error('PUT /admin/me:', err);
    res.status(500).json({ success: false, message: 'Failed to update profile' });
  }
});

router.post('/me/profile-picture', adminProfileUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file' });
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({ success: false, message: 'Could not resolve your admin account.' });
    }
    const rel = `admin-profiles/${req.file.filename}`;
    admin.profilePicturePath = rel;
    await admin.save();
    res.json({ success: true, profilePictureUrl: adminPublicUploadUrl(rel) });
  } catch (err) {
    console.error('POST /me/profile-picture:', err);
    res.status(500).json({ success: false, message: 'Upload failed' });
  }
});

router.post('/me/id-document', adminProfileUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file' });
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({ success: false, message: 'Could not resolve your admin account.' });
    }
    const rel = `admin-profiles/${req.file.filename}`;
    admin.idDocumentPath = rel;
    if (admin.nbiClearanceStatus === 'none') admin.nbiClearanceStatus = 'submitted';
    await admin.save();
    res.json({ success: true, idDocumentUrl: adminPublicUploadUrl(rel) });
  } catch (err) {
    console.error('POST /me/id-document:', err);
    res.status(500).json({ success: false, message: 'Upload failed' });
  }
});

router.post('/me/nbi-document', adminProfileUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ success: false, message: 'No file' });
    const admin = await resolveAdminDoc(req);
    if (!admin) {
      return res.status(401).json({ success: false, message: 'Could not resolve your admin account.' });
    }
    const rel = `admin-profiles/${req.file.filename}`;
    admin.nbiClearanceDocumentPath = rel;
    if (admin.nbiClearanceStatus === 'none' || admin.nbiClearanceStatus === 'pending') {
      admin.nbiClearanceStatus = 'submitted';
    }
    await admin.save();
    res.json({ success: true, nbiClearanceDocumentUrl: adminPublicUploadUrl(rel) });
  } catch (err) {
    console.error('POST /me/nbi-document:', err);
    res.status(500).json({ success: false, message: 'Upload failed' });
  }
});

/** Recent admin audit events (credit grants, etc.). Query: ?action=&limit= */
router.get('/audit-logs', async (req, res) => {
  try {
    const lim = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const filter = {};
    if (req.query.action) filter.action = String(req.query.action);
    const logs = await AdminAuditLog.find(filter).sort({ createdAt: -1 }).limit(lim).lean();
    res.json({ success: true, logs });
  } catch (err) {
    console.error('Admin audit-logs error:', err);
    res.status(500).json({ success: false, message: 'Failed to load audit logs' });
  }
});

const bcrypt = require('bcrypt');
const Application = require('./models/Application');
const InvitationToken = require('./models/InvitationToken');
const {
  sendTeacherRegistrationEmail,
  sendTeacherPipelineWelcomeEmail,
  sendTeacherPipelineFailEmail
} = require('./emailService');
const {
  releaseReservedCreditForBooking,
  consumeReservedCreditForBooking,
} = require('./services/bookingCreditLedger');

// Function to create notifications (teacher / admin username bucket)
async function createNotification(userId, type, message, extra = {}) {
  try {
    const { notifyTeacher } = require('./services/notifyService');
    await notifyTeacher(String(userId), type, message, extra);
    console.log(`✅ Notification created for ${userId}: ${type}`);
  } catch (error) {
    console.error('❌ Error creating notification:', error);
  }
}

// Import generateStrongPassword function from auth.js
function generateStrongPassword() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let password = '';
  for (let i = 0; i < 10; i++) {
    password += chars.charAt(crypto.randomInt(0, chars.length));
  }
  return password;
}

// Import GlobalSettings model
const GlobalSettings = require('./models/GlobalSettings');

const TEACHER_PIPELINE_STAGES = ['applied', 'testing', 'interviewing', 'demo', 'documentation', 'passed', 'failed'];

function toProgressPercent(stage) {
  const idx = TEACHER_PIPELINE_STAGES.indexOf(stage);
  if (idx < 0) return 0;
  if (stage === 'failed') return 100;
  return Math.round((idx / (TEACHER_PIPELINE_STAGES.length - 2)) * 100);
}

// ——— Admin time tracking (registered early; midnight PHT business day) ———
function adminTimeWorkerId(username) {
  return `admin:${String(username || 'unknown').toLowerCase()}`;
}

function getPhilippineDateAdmin(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function getPhilippineHourAdmin(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    hour12: false,
    hour: '2-digit'
  }).formatToParts(date);
  const hourPart = parts.find(p => p.type === 'hour');
  return Number(hourPart ? hourPart.value : '0');
}

function getPhilippineBusinessDateAdmin(cutoffHour = 0) {
  const now = new Date();
  const phHour = getPhilippineHourAdmin(now);
  const effective = phHour < cutoffHour
    ? new Date(now.getTime() - (24 * 60 * 60 * 1000))
    : now;
  return getPhilippineDateAdmin(effective);
}

function getPhilippineTimeStringAdmin() {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    hour12: true,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).format(new Date());
}

router.post('/time-tracking/clock-in', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const workerId = adminTimeWorkerId(req.user.username);
    const phDate = getPhilippineBusinessDateAdmin(0);
    const currentTime = getPhilippineTimeStringAdmin();

    const attendanceBlock = await require('./services/attendanceExceptionService').findBlocking(workerId);
    if (attendanceBlock) {
      return res.status(403).json({
        success: false,
        code: 'ATTENDANCE_EXCEPTION_REQUIRED',
        error: 'A missed time-out must be reviewed before you can time in. Your account stays active.',
        exception: require('./services/attendanceExceptionService').publicException(attendanceBlock, { includeReviewNotes: false }),
      });
    }

    const existingLog = await TimeLog.findOne({
      teacherId: workerId,
      date: phDate,
      logOwnerType: 'admin'
    });

    if (existingLog) {
      return res.status(400).json({
        success: false,
        error: 'Already clocked in today. You can only time in once per day.'
      });
    }

    const timeLog = await TimeLog.create({
      teacherId: workerId,
      logOwnerType: 'admin',
      date: phDate,
      clockIn: { time: currentTime, timestamp: new Date() },
      status: 'clocked-in'
    });

    try {
      await syncAdminAttendanceFromTimeLog(timeLog, req.user.username);
    } catch (syncErr) {
      console.warn('Admin attendance sync (clock-in):', syncErr && syncErr.message);
    }

    await createNotification(req.user.username, 'time-tracking', `Admin clocked in at ${currentTime}`);

    res.json({ success: true, message: 'Successfully clocked in', timeLog });
  } catch (err) {
    console.error('Admin clock-in error:', err);
    res.status(500).json({ error: 'Failed to clock in', details: err.message });
  }
});

router.post('/time-tracking/clock-out', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const workerId = adminTimeWorkerId(req.user.username);
    const currentTime = getPhilippineTimeStringAdmin();

    const timeLog = await TimeLog.findOne({
      teacherId: workerId,
      logOwnerType: 'admin',
      status: 'clocked-in'
    }).sort({ 'clockIn.timestamp': -1 });

    if (!timeLog) {
      return res.status(400).json({ success: false, error: 'Not currently clocked in' });
    }

    const clockInTime = new Date(timeLog.clockIn.timestamp);
    const clockOutTime = new Date();
    const totalHours = (clockOutTime - clockInTime) / (1000 * 60 * 60);

    timeLog.clockOut = { time: currentTime, timestamp: clockOutTime };
    timeLog.clockOutSource = 'EMPLOYEE';
    timeLog.totalHours = Math.round(totalHours * 100) / 100;
    timeLog.status = 'clocked-out';
    await timeLog.save();

    try {
      await syncAdminAttendanceFromTimeLog(timeLog, req.user.username);
    } catch (syncErr) {
      console.warn('Admin attendance sync (clock-out):', syncErr && syncErr.message);
    }

    await createNotification(req.user.username, 'time-tracking', `Admin clocked out at ${currentTime} (${timeLog.totalHours} hours)`);

    res.json({ success: true, message: 'Successfully clocked out', timeLog });
  } catch (err) {
    console.error('Admin clock-out error:', err);
    res.status(500).json({ error: 'Failed to clock out' });
  }
});

router.get('/time-tracking/status', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const workerId = adminTimeWorkerId(req.user.username);
    const phDate = getPhilippineBusinessDateAdmin(0);

    const openLog = await TimeLog.findOne({
      teacherId: workerId,
      logOwnerType: 'admin',
      status: 'clocked-in'
    }).sort({ 'clockIn.timestamp': -1 });

    const todayLog = await TimeLog.findOne({
      teacherId: workerId,
      logOwnerType: 'admin',
      date: phDate
    });

    let isClockedIn = false;
    let currentLog = null;
    let canTimeIn = false;
    let canTimeOut = false;
    let dailyCompleted = false;

    if (openLog) {
      isClockedIn = true;
      currentLog = openLog;
      canTimeOut = true;
    } else if (todayLog && todayLog.status === 'clocked-out') {
      dailyCompleted = true;
    } else {
      canTimeIn = true;
    }

    const attendanceBlock = await require('./services/attendanceExceptionService').findBlocking(workerId);
    if (attendanceBlock) canTimeIn = false;

    res.json({
      success: true,
      isClockedIn,
      currentLog,
      canTimeIn,
      canTimeOut,
      dailyCompleted,
      phDate,
      attendanceBlock: attendanceBlock
        ? require('./services/attendanceExceptionService').publicException(attendanceBlock, { includeReviewNotes: false })
        : null,
    });
  } catch (err) {
    console.error('Admin time status error:', err);
    res.status(500).json({ error: 'Failed to fetch time tracking status' });
  }
});

router.get('/time-tracking/history', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const workerId = adminTimeWorkerId(req.user.username);
    const { startDate, endDate } = req.query;

    let query = { teacherId: workerId, logOwnerType: 'admin' };
    if (startDate && endDate) {
      query.date = { $gte: startDate, $lte: endDate };
    }

    const timeLogs = await TimeLog.find(query)
      .sort({ date: -1, 'clockIn.timestamp': -1 })
      .limit(50)
      .lean();

    res.json({ success: true, timeLogs });
  } catch (err) {
    console.error('Admin time history error:', err);
    res.status(500).json({ error: 'Failed to fetch time log history' });
  }
});

function adminUsernameFromWorkerId(teacherId) {
  const s = String(teacherId || '');
  if (s.toLowerCase().startsWith('admin:')) return s.slice(6);
  return s;
}

/** Build a Date for Asia/Manila from YYYY-MM-DD + HH:MM[:SS] (24h). */
function phDateTimeFromYmdAndHm(ymd, hm) {
  const parts = String(hm || '').trim().split(':').map((x) => Number(x));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || '')) || parts.length < 2 || parts.some((n) => Number.isNaN(n))) {
    return null;
  }
  const h = Math.min(23, Math.max(0, parts[0]));
  const m = Math.min(59, Math.max(0, parts[1]));
  const sec = parts.length >= 3 ? Math.min(59, Math.max(0, parts[2] || 0)) : 0;
  return new Date(
    `${ymd}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}+08:00`
  );
}

function formatPhTime12FromDate(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    hour12: true,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).format(date);
}

/**
 * Super-Admin: list any admin's time logs (accidental Time Out corrections, audits).
 * Query: username (optional), startDate, endDate
 */
router.get('/time-tracking/manage', verifyAdminApiAuth, requireAdmin, requireSuperAdminDb, async (req, res) => {
  try {
    const { startDate, endDate, username } = req.query;
    const query = { logOwnerType: 'admin' };
    if (username && String(username).trim()) {
      query.teacherId = adminTimeWorkerId(String(username).trim());
    }
    if (startDate && endDate) {
      query.date = { $gte: String(startDate), $lte: String(endDate) };
    }
    const timeLogs = await TimeLog.find(query)
      .sort({ date: -1, 'clockIn.timestamp': -1 })
      .limit(100)
      .lean();
    const rows = timeLogs.map((log) => ({
      ...log,
      adminUsername: adminUsernameFromWorkerId(log.teacherId),
    }));
    res.json({ success: true, timeLogs: rows });
  } catch (err) {
    console.error('Admin time manage list error:', err);
    res.status(500).json({ error: 'Failed to fetch admin time logs' });
  }
});

/**
 * Super-Admin: correct an admin TimeLog after accidental Time Out (or wrong times).
 * Body: { action: 'reopen' | 'edit', clockIn?: 'HH:MM', clockOut?: 'HH:MM'|null, note?: string }
 * - reopen: clears clock-out so the admin can continue / Time Out again today
 * - edit: set In/Out times on the log's business date (omit clockOut or null to leave open)
 */
router.patch('/time-tracking/logs/:id', verifyAdminApiAuth, requireAdmin, requireSuperAdminDb, async (req, res) => {
  try {
    const id = String(req.params.id || '').trim();
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid log id' });
    }
    const timeLog = await TimeLog.findById(id);
    if (!timeLog || timeLog.logOwnerType !== 'admin') {
      return res.status(404).json({ success: false, error: 'Admin time log not found' });
    }

    const action = String(req.body.action || 'edit').trim().toLowerCase();
    const note = String(req.body.note || '').trim();
    const targetUsername = adminUsernameFromWorkerId(timeLog.teacherId);
    const ymd = timeLog.date;

    if (action === 'reopen') {
      const reopenNote = `Reopened by Super-Admin ${req.user.username} at ${getPhilippineTimeStringAdmin()}` +
        (note ? ` — ${note}` : '');
      const notes = [timeLog.notes, reopenNote].filter(Boolean).join('\n').slice(0, 2000);
      await TimeLog.updateOne(
        { _id: timeLog._id },
        {
          $unset: { clockOut: 1 },
          $set: { totalHours: 0, status: 'clocked-in', notes },
        }
      );
      const fresh = await TimeLog.findById(timeLog._id);
      try {
        await syncAdminAttendanceFromTimeLog(fresh, targetUsername);
      } catch (syncErr) {
        console.warn('Admin attendance sync (reopen):', syncErr && syncErr.message);
      }
      return res.json({
        success: true,
        message: `Shift reopened for ${targetUsername}. They can Time Out when finished.`,
        timeLog: fresh,
      });
    }

    // edit
    let clockInTs = timeLog.clockIn && timeLog.clockIn.timestamp
      ? new Date(timeLog.clockIn.timestamp)
      : null;
    if (req.body.clockIn != null && String(req.body.clockIn).trim() !== '') {
      clockInTs = phDateTimeFromYmdAndHm(ymd, req.body.clockIn);
      if (!clockInTs || Number.isNaN(clockInTs.getTime())) {
        return res.status(400).json({ success: false, error: 'Invalid clockIn time (use HH:MM)' });
      }
      timeLog.clockIn = { time: formatPhTime12FromDate(clockInTs), timestamp: clockInTs };
    }

    const clearOut =
      req.body.clockOut === null ||
      req.body.clockOut === '' ||
      String(req.body.clockOut || '').toLowerCase() === 'null';

    const editNote = `Edited by Super-Admin ${req.user.username} at ${getPhilippineTimeStringAdmin()}` +
      (note ? ` — ${note}` : '');
    const notes = [timeLog.notes, editNote].filter(Boolean).join('\n').slice(0, 2000);

    if (clearOut) {
      await TimeLog.updateOne(
        { _id: timeLog._id },
        {
          $unset: { clockOut: 1 },
          $set: {
            clockIn: timeLog.clockIn,
            totalHours: 0,
            status: 'clocked-in',
            notes,
          },
        }
      );
      const freshOpen = await TimeLog.findById(timeLog._id);
      try {
        await syncAdminAttendanceFromTimeLog(freshOpen, targetUsername);
      } catch (syncErr) {
        console.warn('Admin attendance sync (edit open):', syncErr && syncErr.message);
      }
      return res.json({
        success: true,
        message: `Time log updated for ${targetUsername}`,
        timeLog: freshOpen,
      });
    }

    if (req.body.clockOut != null && String(req.body.clockOut).trim() !== '') {
      const clockOutTs = phDateTimeFromYmdAndHm(ymd, req.body.clockOut);
      if (!clockOutTs || Number.isNaN(clockOutTs.getTime())) {
        return res.status(400).json({ success: false, error: 'Invalid clockOut time (use HH:MM)' });
      }
      if (clockInTs && clockOutTs < clockInTs) {
        return res.status(400).json({ success: false, error: 'Clock out must be after clock in' });
      }
      const hours = clockInTs ? (clockOutTs - clockInTs) / (1000 * 60 * 60) : 0;
      timeLog.clockOut = { time: formatPhTime12FromDate(clockOutTs), timestamp: clockOutTs };
      timeLog.totalHours = Math.round(hours * 100) / 100;
      timeLog.status = 'clocked-out';
    }

    timeLog.notes = notes;
    await timeLog.save();

    try {
      await syncAdminAttendanceFromTimeLog(timeLog, targetUsername);
    } catch (syncErr) {
      console.warn('Admin attendance sync (edit):', syncErr && syncErr.message);
    }

    res.json({
      success: true,
      message: `Time log updated for ${targetUsername}`,
      timeLog,
    });
  } catch (err) {
    console.error('Admin time log patch error:', err);
    res.status(500).json({ success: false, error: 'Failed to update time log', details: err.message });
  }
});

// ——— Admin notifications (same Notification collection; teacherId = admin username) ———
router.get('/notifications', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { enrichNotificationList, countActionableUnread, RETENTION_DAYS } = require('./services/notifyService');
    const username = req.user.username;
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const raw = await Notification.find({
      teacherId: username,
      createdAt: { $gte: cutoff },
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    let notifications = enrichNotificationList(raw);
    try {
      const Admin = require('./models/Admin');
      const { adminAccountReminders } = require('./services/accountReminders');
      const me = await Admin.findOne({ username }).select(
        'firstName lastName address contactPhone birthday email tosAgreement privacyPolicy'
      );
      if (me) notifications = adminAccountReminders(me).concat(notifications);
    } catch (_e) { /* ignore */ }
    const unreadCount = notifications.filter(n => !n.read).length;
    res.json({
      success: true,
      notifications,
      unreadCount,
      actionableUnreadCount: countActionableUnread(notifications),
      retentionDays: RETENTION_DAYS,
    });
  } catch (err) {
    console.error('Admin notifications list error:', err);
    res.status(500).json({ error: 'Failed to load notifications' });
  }
});

/** Delivery health: last 24h sent / skipped / failed counts */
router.get('/notification-health', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const NotificationDeliveryLog = require('./models/NotificationDeliveryLog');
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await NotificationDeliveryLog.aggregate([
      { $match: { createdAt: { $gte: since } } },
      { $group: { _id: { status: '$status', type: '$type' }, count: { $sum: 1 } } },
      { $sort: { count: -1 } },
    ]);
    const byStatus = {};
    for (const r of rows) {
      const st = r._id.status;
      byStatus[st] = (byStatus[st] || 0) + r.count;
    }
    res.json({ success: true, since, byStatus, breakdown: rows });
  } catch (err) {
    console.error('notification-health:', err);
    res.status(500).json({ error: 'Failed to load notification health' });
  }
});

// -----------------------------
// Teacher Pipeline (Applications)
// -----------------------------
function isActivatedPipelineApplicant(applicant) {
  return String(applicant && applicant.teacherActivationStatus ? applicant.teacherActivationStatus : '') === 'Active Teacher';
}

router.get('/teacher-pipeline/applicants', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const typeRaw = String(req.query.applicantType || '').trim().toLowerCase();
    const query = { teacherActivationStatus: { $ne: 'Active Teacher' } };
    if (typeRaw === 'affiliate' || typeRaw === 'teacher') {
      query.applicantType = typeRaw;
    } else if (typeRaw) {
      return res.status(400).json({ success: false, error: 'applicantType must be teacher or affiliate' });
    }
    const applicants = await Application.find(query)
      .sort({ updatedAt: -1 })
      .lean();

    const rows = applicants.map((a) => ({
      _id: a._id,
      fullName: a.fullName || '',
      email: a.email || '',
      contactNo: a.contactNo || '',
      referrerName: a.referrerName || '',
      createdAt: a.createdAt || null,
      currentStage: a.currentStage || 'applied',
      status: Boolean(a.status),
      progress: toProgressPercent(a.currentStage),
      hiredAt: a.hiredAt || null,
      passedAt: a.passedAt || null,
      failedAt: a.failedAt || null,
      reapplyEligibleAt: a.reapplyEligibleAt || null,
      applicantType: a.applicantType === 'affiliate' ? 'affiliate' : 'teacher',
      updatedAt: a.updatedAt
    }));

    res.json({ success: true, applicants: rows });
  } catch (error) {
    console.error('❌ Failed to load teacher pipeline applicants:', error);
    res.status(500).json({ success: false, error: 'Failed to load applicants' });
  }
});

router.get('/teacher-pipeline/applicants/:id', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const applicant = await Application.findById(req.params.id).lean();
    if (!applicant) {
      return res.status(404).json({ success: false, error: 'Applicant not found' });
    }
    if (isActivatedPipelineApplicant(applicant)) {
      return res.status(404).json({ success: false, error: 'Applicant not found' });
    }
    const safe = { ...applicant };
    delete safe.password;
    if (safe.uploadedDocuments && safe.uploadedDocuments.nationalId) {
      const { decryptPiiString } = require('./utils/piiCrypto');
      safe.uploadedDocuments = {
        ...safe.uploadedDocuments,
        nationalId: decryptPiiString(safe.uploadedDocuments.nationalId),
      };
    }
    res.json({ success: true, applicant: safe });
  } catch (error) {
    console.error('❌ Failed to load applicant details:', error);
    res.status(500).json({ success: false, error: 'Failed to load applicant details' });
  }
});

router.post('/teacher-pipeline/applicants/:id/fail', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const applicant = await Application.findById(req.params.id);
    if (!applicant) {
      return res.status(404).json({ success: false, error: 'Applicant not found' });
    }
    if (isActivatedPipelineApplicant(applicant)) {
      return res.status(400).json({
        success: false,
        error: 'This applicant already has a teacher account in User Management.',
      });
    }

    const now = new Date();
    const reapplyEligibleAt = new Date(now);
    reapplyEligibleAt.setMonth(reapplyEligibleAt.getMonth() + 3);

    applicant.currentStage = 'failed';
    applicant.status = false;
    applicant.failedAt = now;
    applicant.reapplyEligibleAt = reapplyEligibleAt;
    applicant.passedAt = null;
    await applicant.save();

    await InvitationToken.deleteMany({ applicationId: applicant._id });

    const rawFailMail =
      applicant.email ??
      applicant.applicantEmail ??
      applicant.contactEmail ??
      '';
    const failTargetEmail = String(rawFailMail).trim().toLowerCase();
    let emailResult = { success: false, error: 'No recipient email on file' };
    if (failTargetEmail && applicant.applicantType === 'affiliate') {
      const { sendRawEmail } = require('./emailService');
      emailResult = await sendRawEmail(
        failTargetEmail,
        'RemoEdPH affiliate application',
        `<p>Hello ${String(applicant.fullName || '').replace(/</g, '')},</p><p>Thank you for applying to the RemoEd Independent Growth Affiliate program. We are not able to approve this application. You may write to support@remoedph.com if you have a question.</p>`,
        `Hello ${applicant.fullName || ''},\n\nThank you for applying. We are not able to approve this affiliate application.`
      );
    } else if (failTargetEmail) {
      emailResult = await sendTeacherPipelineFailEmail(failTargetEmail, applicant.fullName, reapplyEligibleAt, applicant.firstName);
    }

    res.json({
      success: true,
      message: 'Applicant marked as failed',
      reapplyEligibleAt,
      emailResult
    });
  } catch (error) {
    console.error('❌ Failed to mark applicant as failed:', error);
    res.status(500).json({ success: false, error: 'Failed to mark applicant as failed' });
  }
});

router.post('/teacher-pipeline/applicants/:id/pass', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const applicant = await Application.findById(req.params.id);
    if (!applicant) {
      return res.status(404).json({ success: false, error: 'Applicant not found' });
    }
    if (isActivatedPipelineApplicant(applicant)) {
      return res.status(400).json({
        success: false,
        error: 'This applicant already has a teacher account in User Management.',
      });
    }

    const applicantData = applicant;

    // Applicant is not a User yet — always use the email stored on the Application document (not req.user).
    let recipientEmail = String(applicantData.email ?? '').trim().toLowerCase();
    if (!recipientEmail && applicantData.applicantEmail) {
      console.warn('⚠️ Application missing .email; using legacy applicantEmail for pipeline mail.');
      recipientEmail = String(applicantData.applicantEmail).trim().toLowerCase();
    }
    if (!recipientEmail && applicantData.contactEmail) {
      console.warn('⚠️ Application missing .email; using legacy contactEmail for pipeline mail.');
      recipientEmail = String(applicantData.contactEmail).trim().toLowerCase();
    }
    if (!recipientEmail) {
      console.error('❌ Pass applicant: recipientEmail is empty (Application schema field is `email`).');
      return res.status(400).json({
        success: false,
        error: 'Applicant has no email address on file. Update the record before marking passed.',
      });
    }

    console.log('Attempting to send registration link to Applicant:', recipientEmail);

    if (applicant.applicantType === 'affiliate') {
      const bcrypt = require('bcrypt');
      const Affiliate = require('./models/Affiliate');
      const { allocateAffiliateReferralSlug, ensureRandomAffiliateSlug } = require('./utils/affiliateReferralSlug');
      const { sendAffiliateCredentialsEmail } = require('./emailService');
      const tempPassword = crypto.randomBytes(9).toString('base64url');
      let affiliate = await Affiliate.findOne({ email: recipientEmail });
      if (!affiliate) {
        affiliate = new Affiliate({
          name: applicant.fullName,
          email: recipientEmail,
          phone: applicant.contactNo || '',
          username: recipientEmail,
          referralSlug: await allocateAffiliateReferralSlug(),
          status: 'active',
        });
      }
      affiliate.status = 'active';
      affiliate.name = applicant.fullName || affiliate.name;
      affiliate.passwordHash = await bcrypt.hash(tempPassword, 12);
      await ensureRandomAffiliateSlug(affiliate);
      const mail = await sendAffiliateCredentialsEmail({
        to: recipientEmail,
        name: affiliate.name,
        username: affiliate.username,
        password: tempPassword,
        reason: 'first_login',
      });
      if (mail && mail.success) affiliate.credentialsEmailedAt = new Date();
      await affiliate.save();
      applicant.currentStage = 'passed';
      applicant.status = true;
      applicant.passedAt = new Date();
      applicant.failedAt = null;
      applicant.reapplyEligibleAt = null;
      await applicant.save();
      return res.json({
        success: true,
        message: mail && mail.success
          ? 'Affiliate passed and login email sent.'
          : 'Affiliate passed. Login email failed — share the temporary password manually.',
        emailResult: mail,
        temporaryPassword: mail && mail.success ? undefined : tempPassword,
      });
    }

    applicant.currentStage = 'passed';
    applicant.status = true;
    applicant.passedAt = new Date();
    applicant.failedAt = null;
    applicant.reapplyEligibleAt = null;
    await applicant.save();

    // Reuse an active unused token if available, otherwise generate a new one.
    const now = new Date();
    let invitation = await InvitationToken.findOne({
      applicationId: applicant._id,
      isUsed: false,
      expiresAt: { $gt: now }
    }).sort({ createdAt: -1 });

    if (!invitation) {
      invitation = await InvitationToken.create({
        applicationId: applicant._id,
        email: recipientEmail,
        token: crypto.randomBytes(24).toString('hex'),
        isUsed: false,
        expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 7) // 7 days
      });
    }

    const signupLink = buildTeacherInvitationSignupUrl(invitation.token, req);

    const emailResult = await sendTeacherPipelineWelcomeEmail(
      recipientEmail,
      applicant.fullName,
      signupLink,
      applicant.firstName
    );

    const emailSent = !!(emailResult && emailResult.success);
    res.json({
      success: true,
      message: emailSent
        ? 'Applicant passed and invitation email sent.'
        : 'Applicant passed. Invitation email failed — copy signupLink and send manually.',
      invitationToken: invitation.token,
      signupLink,
      emailResult
    });
  } catch (error) {
    console.error('❌ Failed to pass applicant:', error);
    res.status(500).json({ success: false, error: 'Failed to pass applicant' });
  }
});

function resolveApplicantRecipientEmail(applicantData) {
  let recipientEmail = String(applicantData.email ?? '').trim().toLowerCase();
  if (!recipientEmail && applicantData.applicantEmail) {
    recipientEmail = String(applicantData.applicantEmail).trim().toLowerCase();
  }
  if (!recipientEmail && applicantData.contactEmail) {
    recipientEmail = String(applicantData.contactEmail).trim().toLowerCase();
  }
  return recipientEmail;
}

async function getOrCreatePipelineInvitation(applicantId, recipientEmail) {
  const now = new Date();
  let invitation = await InvitationToken.findOne({
    applicationId: applicantId,
    isUsed: false,
    expiresAt: { $gt: now },
  }).sort({ createdAt: -1 });

  if (!invitation) {
    invitation = await InvitationToken.create({
      applicationId: applicantId,
      email: recipientEmail,
      token: crypto.randomBytes(24).toString('hex'),
      isUsed: false,
      expiresAt: new Date(Date.now() + 1000 * 60 * 60 * 24 * 7),
    });
  }

  return invitation;
}

router.post('/teacher-pipeline/applicants/:id/resend-invitation', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const applicant = await Application.findById(req.params.id);
    if (!applicant) {
      return res.status(404).json({ success: false, error: 'Applicant not found' });
    }
    if (isActivatedPipelineApplicant(applicant)) {
      return res.status(400).json({
        success: false,
        error: 'This applicant already has a teacher account in User Management.',
      });
    }

    if (String(applicant.currentStage || '').toLowerCase() === 'failed') {
      return res.status(400).json({
        success: false,
        error: 'Failed applicants cannot receive an invitation email.',
      });
    }

    const stage = String(applicant.currentStage || '').toLowerCase();
    if (stage !== 'passed') {
      applicant.currentStage = 'passed';
      applicant.status = true;
      applicant.passedAt = new Date();
      applicant.failedAt = null;
      applicant.reapplyEligibleAt = null;
      await applicant.save();
    }

    const recipientEmail = resolveApplicantRecipientEmail(applicant);
    if (!recipientEmail) {
      return res.status(400).json({
        success: false,
        error: 'Applicant has no email address on file.',
      });
    }

    const invitation = await getOrCreatePipelineInvitation(applicant._id, recipientEmail);
    const signupLink = buildTeacherInvitationSignupUrl(invitation.token, req);

    console.log('Resending pipeline invitation to:', recipientEmail);

    const emailResult = await sendTeacherPipelineWelcomeEmail(
      recipientEmail,
      applicant.fullName,
      signupLink,
      applicant.firstName
    );

    const emailSent = !!(emailResult && emailResult.success);
    res.json({
      success: true,
      message: emailSent
        ? 'Invitation email resent successfully.'
        : 'Invitation email failed — copy signupLink and send manually.',
      signupLink,
      emailResult,
    });
  } catch (error) {
    console.error('❌ Failed to resend pipeline invitation:', error);
    res.status(500).json({ success: false, error: 'Failed to resend invitation email' });
  }
});

async function deleteTeacherPipelineApplicant(req, res) {
  try {
    const id = String(req.params.id || '').trim();
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid applicant id' });
    }
    const applicant = await Application.findById(id).select('_id teacherActivationStatus currentStage email fullName');
    if (!applicant) {
      return res.status(404).json({ success: false, error: 'Applicant not found' });
    }
    if (isActivatedPipelineApplicant(applicant)) {
      return res.status(400).json({
        success: false,
        error: 'This applicant already has a teacher account. Remove them from User Management instead.',
      });
    }
    await InvitationToken.deleteMany({ applicationId: applicant._id });
    const result = await Application.deleteOne({ _id: applicant._id });
    if (!result || !result.deletedCount) {
      return res.status(404).json({ success: false, error: 'Applicant not found' });
    }
    res.json({ success: true, message: 'Applicant removed from pipeline' });
  } catch (error) {
    console.error('❌ Failed to delete applicant:', error);
    res.status(500).json({
      success: false,
      error: error && error.message ? String(error.message) : 'Failed to delete applicant',
    });
  }
}

router.delete('/teacher-pipeline/applicants/:id', verifyAdminApiAuth, requireAdmin, deleteTeacherPipelineApplicant);
// POST alias: some reverse proxies / tunnels block DELETE; UI uses this path by default
router.post('/teacher-pipeline/applicants/:id/delete', verifyAdminApiAuth, requireAdmin, deleteTeacherPipelineApplicant);

// --- Referral / Commission tracking ---
async function ensureTeacherReferralCode(teacher) {
  if (teacher.referralCode) return teacher.referralCode;
  let code = generateReferralCode();
  for (let i = 0; i < 5; i++) {
    const exists = await Teacher.findOne({ referralCode: code }).lean();
    if (!exists) break;
    code = generateReferralCode();
  }
  teacher.referralCode = code;
  await teacher.save();
  return code;
}

async function ensureAdminReferralCode(admin) {
  if (admin.referralCode) return admin.referralCode;
  let code = generateReferralCode();
  for (let i = 0; i < 5; i++) {
    const existsTeacher = await Teacher.findOne({ referralCode: code }).lean();
    const existsAdmin = await Admin.findOne({ referralCode: code }).lean();
    if (!existsTeacher && !existsAdmin) break;
    code = generateReferralCode();
  }
  admin.referralCode = code;
  await admin.save();
  return code;
}

function adminRoleDisplayLabel(slug) {
  const key = String(slug || 'admin').trim().toLowerCase();
  const labels = {
    super_admin: 'Super-Admin',
    admin_hr: 'Admin — HR',
    admin_accounting: 'Admin — Accounting',
    admin_qa: 'Admin — QA',
    admin_marketing: 'Admin — Marketing',
  };
  if (labels[key]) return labels[key];
  if (!key) return 'Admin';
  return key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

router.get('/referrals', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { teacherId, from, to } = req.query;
    const referrerKey = String(teacherId || '').trim();

    // Best-effort backfill so paid referral checkouts appear even if Referral rows were never written.
    try {
      const { reconcileReferralsForOwner } = require('./utils/awardReferralCommission');
      const teacherFilter = referrerKey ? { teacherId: referrerKey } : {};
      const teachers = await Teacher.find(teacherFilter)
        .select('teacherId referralCode')
        .limit(referrerKey ? 1 : 200)
        .lean();
      for (const t of teachers) {
        if (!t.referralCode) continue;
        await reconcileReferralsForOwner({
          ownerType: 'teacher',
          ownerId: String(t.teacherId),
          referralCode: String(t.referralCode),
        });
      }
    } catch (reconcileErr) {
      console.warn('Admin referral reconcile failed:', reconcileErr.message);
    }

    const filter = {};
    if (referrerKey) {
      filter.$or = [{ teacherId: referrerKey }, { ownerId: referrerKey }];
    }
    if (from || to) {
      filter.createdAt = {};
      if (from != null && String(from).trim() !== '') {
        if (isNaN(Date.parse(from))) {
          return res.status(400).json({ error: 'Invalid from date' });
        }
        filter.createdAt.$gte = new Date(String(from));
      }
      if (to != null && String(to).trim() !== '') {
        if (isNaN(Date.parse(to))) {
          return res.status(400).json({ error: 'Invalid to date' });
        }
        filter.createdAt.$lte = new Date(String(to));
      }
    }

    const referrals = await Referral.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    const ownerKeys = Array.from(
      new Set(referrals.flatMap((r) => [String(r.ownerId || ''), String(r.teacherId || '')].filter(Boolean)))
    );
    const objectIds = ownerKeys.filter((id) => mongoose.isValidObjectId(id));

    const Affiliate = require('./models/Affiliate');
    const [teachers, admins, affiliates] = await Promise.all([
      Teacher.find({ teacherId: { $in: ownerKeys } })
        .select('teacherId firstName lastName fullname username referralCode')
        .lean(),
      Admin.find({ username: { $in: ownerKeys } })
        .select('username firstName lastName email referralCode')
        .lean(),
      objectIds.length
        ? Affiliate.find({ _id: { $in: objectIds } })
            .select('name email username referralSlug')
            .lean()
        : Promise.resolve([]),
    ]);
    const teacherMap = new Map(teachers.map((t) => [String(t.teacherId), t]));
    const adminMap = new Map(admins.map((a) => [String(a.username), a]));
    const affiliateMap = new Map(affiliates.map((a) => [String(a._id), a]));

    function referrerDisplay(r) {
      const ownerType = String(r.ownerType || 'teacher').toLowerCase();
      const oid = String(r.ownerId || r.teacherId || '');
      if (ownerType === 'affiliate') {
        const a = affiliateMap.get(oid);
        const name =
          (a && (a.name || a.username || a.email || a.referralSlug)) || oid || 'Affiliate';
        return { referrerName: name, referrerRole: 'Affiliate', referrerId: oid };
      }
      if (ownerType === 'admin') {
        const a = adminMap.get(oid);
        const name =
          (a &&
            (`${a.firstName || ''} ${a.lastName || ''}`.trim() || a.username || a.email)) ||
          oid ||
          'Admin';
        return { referrerName: name, referrerRole: 'Admin', referrerId: oid };
      }
      const t = teacherMap.get(oid) || teacherMap.get(String(r.teacherId || ''));
      const name =
        (t &&
          (t.fullname ||
            `${t.firstName || ''} ${t.lastName || ''}`.trim() ||
            t.username ||
            t.teacherId)) ||
        oid ||
        String(r.teacherId || 'Teacher');
      return { referrerName: name, referrerRole: 'Teacher', referrerId: oid || String(r.teacherId || '') };
    }

    const rows = referrals.map((r) => {
      const display = referrerDisplay(r);
      return {
        ...r,
        teacherName: display.referrerName,
        referrerName: display.referrerName,
        referrerRole: display.referrerRole,
        referrerId: display.referrerId,
        studentContact: decryptPiiString(r.studentContact || ''),
      };
    });

    const totals = rows.reduce(
      (acc, r) => {
        acc.count += 1;
        acc.totalAmountPaid += Number(r.amountPaid || 0) || 0;
        acc.totalCommission += Number(r.commissionAmount || 0) || 0;
        return acc;
      },
      { count: 0, totalAmountPaid: 0, totalCommission: 0 }
    );

    res.json({ success: true, referrals: rows, totals });
  } catch (err) {
    console.error('Admin referrals error:', err);
    res.status(500).json({ success: false, message: 'Failed to load referrals' });
  }
});

router.get('/referrals/teachers', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const Affiliate = require('./models/Affiliate');
    const { enrollLinkForSlug } = require('./utils/affiliateReferralSlug');
    const teachers = await Teacher.find({})
      .select('teacherId firstName lastName fullname username referralCode')
      .sort({ createdAt: -1 })
      .lean();

    const out = [];
    for (const t of teachers) {
      if (!t.referralCode) {
        const teacherDoc = await Teacher.findOne({ teacherId: t.teacherId });
        if (teacherDoc) {
          t.referralCode = await ensureTeacherReferralCode(teacherDoc);
        }
      }
      const teacherName =
        t.fullname || `${t.firstName || ''} ${t.lastName || ''}`.trim() || t.username || t.teacherId;
      out.push({
        teacherId: t.teacherId,
        teacherName,
        referrerName: teacherName,
        referrerRole: 'Teacher',
        referralCode: t.referralCode || '',
        subscriptionLink: `/index.html?ref=${encodeURIComponent(t.referralCode || '')}#assessment`,
      });
    }

    const admins = await Admin.find({ referralCode: { $nin: [null, ''] } })
      .select('username firstName lastName email referralCode')
      .lean();
    for (const a of admins) {
      const name =
        `${a.firstName || ''} ${a.lastName || ''}`.trim() || a.username || a.email || 'Admin';
      out.push({
        teacherId: a.username,
        teacherName: `${name} (Admin)`,
        referrerName: name,
        referrerRole: 'Admin',
        referralCode: a.referralCode || '',
        subscriptionLink: `/index.html?ref=${encodeURIComponent(a.referralCode || '')}#assessment`,
      });
    }

    const { ensureRandomAffiliateSlug } = require('./utils/affiliateReferralSlug');
    const affiliates = await Affiliate.find({ status: { $nin: ['inactive', 'suspended'] } });
    for (const a of affiliates) {
      await ensureRandomAffiliateSlug(a);
      const name = a.name || a.username || a.email || 'Affiliate';
      out.push({
        teacherId: String(a._id),
        teacherName: `${name} (Affiliate)`,
        referrerName: name,
        referrerRole: 'Affiliate',
        referralCode: a.referralSlug || '',
        subscriptionLink: enrollLinkForSlug(a.referralSlug, ''),
      });
    }

    out.sort((a, b) => String(a.teacherName).localeCompare(String(b.teacherName)));
    res.json({ success: true, teachers: out, referrers: out });
  } catch (err) {
    console.error('Admin referrals teachers error:', err);
    res.status(500).json({ success: false, message: 'Failed to load teachers referral links' });
  }
});

router.get('/referral-link/stats', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const username = String(req.user.username || '').trim();
    if (!username) {
      return res.status(401).json({ success: false, message: 'Admin identity missing from token' });
    }
    const admin = await Admin.findOne({ username });
    if (!admin) {
      return res.status(404).json({ success: false, message: 'Admin not found' });
    }
    if (!admin.referralCode) {
      let code = generateReferralCode();
      for (let i = 0; i < 5; i++) {
        const existsTeacher = await Teacher.findOne({ referralCode: code }).lean();
        const existsAdmin = await Admin.findOne({ referralCode: code }).lean();
        if (!existsTeacher && !existsAdmin) break;
        code = generateReferralCode();
      }
      admin.referralCode = code;
      await admin.save();
    }
    const referralCode = String(admin.referralCode || '');
    try {
      const { reconcileReferralsForOwner } = require('./utils/awardReferralCommission');
      await reconcileReferralsForOwner({
        ownerType: 'admin',
        ownerId: username,
        referralCode,
      });
    } catch (reconcileErr) {
      console.warn('Admin referral reconcile failed:', reconcileErr.message);
    }

    const { from, to } = req.query;
    const filter = {
      ownerType: 'admin',
      $or: [{ ownerId: username }],
    };
    if (referralCode) filter.$or.push({ referralCode });
    if (from || to) {
      filter.createdAt = {};
      if (from != null && String(from).trim() !== '') {
        if (isNaN(Date.parse(from))) {
          return res.status(400).json({ error: 'Invalid from date' });
        }
        filter.createdAt.$gte = new Date(String(from));
      }
      if (to != null && String(to).trim() !== '') {
        if (isNaN(Date.parse(to))) {
          return res.status(400).json({ error: 'Invalid to date' });
        }
        const end = new Date(String(to));
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    const list = await Referral.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    const seen = new Set();
    const unique = [];
    for (const r of list) {
      const id = String(r._id);
      if (seen.has(id)) continue;
      seen.add(id);
      unique.push(r);
    }
    const totals = unique.reduce(
      (acc, r) => {
        acc.count += 1;
        acc.totalAmountPaid += Number(r.amountPaid || 0) || 0;
        if (String(r.status || '') === 'successful') {
          acc.totalCommission += Number(r.commissionAmount || 0) || 0;
          acc.successfulCount += 1;
        }
        return acc;
      },
      { count: 0, successfulCount: 0, totalAmountPaid: 0, totalCommission: 0, linkClicks: 0 }
    );
    try {
      const { getReferralClickCount } = require('./services/referralLinkClicks');
      totals.linkClicks = await getReferralClickCount(referralCode);
    } catch (clickErr) {
      console.warn('Admin referral click count:', clickErr && clickErr.message);
    }
    const referrals = unique.map((r) => {
      const id = String(r._id);
      return {
        id,
        referenceNumber: `RM-${id.toUpperCase().slice(-10)}`,
        referralCode: r.referralCode,
        studentName: r.studentName || '',
        studentEmail: r.studentEmail || '',
        studentContact: decryptPiiString(r.studentContact || ''),
        subscriptionPlan: r.subscriptionPlan || '',
        amountPaid: Number(r.amountPaid || 0) || 0,
        commissionAmount: Number(r.commissionAmount || 0) || 0,
        status: r.status || 'successful',
        createdAt: r.createdAt,
      };
    });
    res.json({ success: true, referrals, totals, referralCode });
  } catch (err) {
    console.error('Admin referral stats error:', err);
    res.status(500).json({ success: false, message: 'Failed to load referral stats' });
  }
});

/**
 * Marketing Hub: rank every shareable referral owner by successful subscriptions, then link clicks.
 * Auth: admin JWT + mkt:commissions_view (via adminRoleGate /referral-link rule).
 */
router.get('/referral-link/leaderboard', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const ReferralLinkClick = require('./models/ReferralLinkClick');
    const StudentReferralReward = require('./models/StudentReferralReward');

    // All active admins (HR, QA, Accounting, Marketing, Super-Admin, custom roles) —
    // not only those who already opened the dashboard and received a lazy referralCode.
    const [clickRows, commissionAgg, studentRewardAgg, teachers, adminDocs, students] = await Promise.all([
      ReferralLinkClick.find({}).select('referralCode clickCount ownerType ownerId').lean(),
      Referral.aggregate([
        { $match: { status: 'successful' } },
        {
          $group: {
            _id: {
              ownerType: '$ownerType',
              ownerId: '$ownerId',
              referralCode: '$referralCode',
            },
            successfulSubscriptions: { $sum: 1 },
            totalCommission: { $sum: { $ifNull: ['$commissionAmount', 0] } },
          },
        },
      ]),
      StudentReferralReward.aggregate([
        { $match: { reversedAt: null } },
        {
          $group: {
            _id: '$referrerId',
            successfulSubscriptions: { $sum: 1 },
          },
        },
      ]),
      Teacher.find({ referralCode: { $nin: [null, ''] } })
        .select('teacherId firstName lastName fullname username email referralCode')
        .lean(),
      Admin.find({ status: { $ne: 'suspended' } }).select(
        'username firstName lastName email referralCode adminRole status'
      ),
      Student.find({ shareCode: { $nin: [null, ''] } })
        .select('_id username firstName lastName email parentEmail shareCode')
        .lean(),
    ]);

    const admins = [];
    for (const adminDoc of adminDocs) {
      try {
        if (!adminDoc.referralCode) {
          await ensureAdminReferralCode(adminDoc);
        }
      } catch (ensureErr) {
        console.warn(
          'Leaderboard ensureAdminReferralCode failed for',
          adminDoc.username,
          ensureErr && ensureErr.message
        );
      }
      admins.push(adminDoc.toObject ? adminDoc.toObject() : adminDoc);
    }

    const clicksByCode = new Map();
    for (const row of clickRows) {
      const code = String(row.referralCode || '').trim();
      if (!code) continue;
      clicksByCode.set(code, Number(row.clickCount) || 0);
    }

    const teacherSuccessById = new Map();
    const teacherSuccessByCode = new Map();
    const adminSuccessById = new Map();
    const adminSuccessByCode = new Map();
    for (const row of commissionAgg) {
      const ownerType = String((row._id && row._id.ownerType) || '').toLowerCase();
      const ownerId = String((row._id && row._id.ownerId) || '').trim();
      const code = String((row._id && row._id.referralCode) || '').trim();
      const successful = Number(row.successfulSubscriptions) || 0;
      const commission = Number(row.totalCommission) || 0;
      if (ownerType === 'teacher') {
        if (ownerId) {
          const prev = teacherSuccessById.get(ownerId) || { successfulSubscriptions: 0, totalCommission: 0 };
          prev.successfulSubscriptions += successful;
          prev.totalCommission += commission;
          teacherSuccessById.set(ownerId, prev);
        }
        if (code) {
          const prev = teacherSuccessByCode.get(code) || { successfulSubscriptions: 0, totalCommission: 0 };
          prev.successfulSubscriptions += successful;
          prev.totalCommission += commission;
          teacherSuccessByCode.set(code, prev);
        }
      } else if (ownerType === 'admin') {
        if (ownerId) {
          const prev = adminSuccessById.get(ownerId) || { successfulSubscriptions: 0, totalCommission: 0 };
          prev.successfulSubscriptions += successful;
          prev.totalCommission += commission;
          adminSuccessById.set(ownerId, prev);
        }
        if (code) {
          const prev = adminSuccessByCode.get(code) || { successfulSubscriptions: 0, totalCommission: 0 };
          prev.successfulSubscriptions += successful;
          prev.totalCommission += commission;
          adminSuccessByCode.set(code, prev);
        }
      }
    }

    const studentSuccessById = new Map();
    for (const row of studentRewardAgg) {
      studentSuccessById.set(String(row._id), Number(row.successfulSubscriptions) || 0);
    }

    function displayName(parts) {
      const joined = parts.filter(Boolean).join(' ').trim();
      return joined || '—';
    }

    const rows = [];

    for (const t of teachers) {
      const code = String(t.referralCode || '').trim();
      const tid = String(t.teacherId || '');
      const byId = teacherSuccessById.get(tid);
      const byCode = teacherSuccessByCode.get(code);
      const successfulSubscriptions = Math.max(
        Number(byId && byId.successfulSubscriptions) || 0,
        Number(byCode && byCode.successfulSubscriptions) || 0
      );
      const totalCommission = Math.max(
        Number(byId && byId.totalCommission) || 0,
        Number(byCode && byCode.totalCommission) || 0
      );
      const linkClicks = clicksByCode.get(code) || 0;
      rows.push({
        role: 'teacher',
        roleLabel: 'Teacher',
        ownerId: tid,
        name: displayName([t.fullname, `${t.firstName || ''} ${t.lastName || ''}`.trim(), t.username, tid]),
        email: t.email || '',
        referralCode: code,
        linkClicks,
        successfulSubscriptions,
        totalCommission,
      });
    }

    for (const a of admins) {
      const code = String(a.referralCode || '').trim();
      const uid = String(a.username || '');
      const byId = adminSuccessById.get(uid);
      const byCode = adminSuccessByCode.get(code);
      const successfulSubscriptions = Math.max(
        Number(byId && byId.successfulSubscriptions) || 0,
        Number(byCode && byCode.successfulSubscriptions) || 0
      );
      const totalCommission = Math.max(
        Number(byId && byId.totalCommission) || 0,
        Number(byCode && byCode.totalCommission) || 0
      );
      const linkClicks = code ? clicksByCode.get(code) || 0 : 0;
      const adminRole = a.adminRole || 'super_admin';
      rows.push({
        role: 'admin',
        roleLabel: adminRoleDisplayLabel(adminRole),
        ownerId: uid,
        name: displayName([`${a.firstName || ''} ${a.lastName || ''}`.trim(), a.username]),
        email: a.email || '',
        referralCode: code,
        linkClicks,
        successfulSubscriptions,
        totalCommission,
        adminRole,
      });
    }

    for (const s of students) {
      const code = String(s.shareCode || '').trim();
      const sid = String(s._id);
      const successfulSubscriptions = studentSuccessById.get(sid) || 0;
      const linkClicks = clicksByCode.get(code) || 0;
      rows.push({
        role: 'student',
        roleLabel: 'Student',
        ownerId: sid,
        name: displayName([`${s.firstName || ''} ${s.lastName || ''}`.trim(), s.username]),
        email: s.email || s.parentEmail || '',
        referralCode: code,
        linkClicks,
        successfulSubscriptions,
        totalCommission: 0,
      });
    }

    rows.sort((a, b) => {
      if (b.successfulSubscriptions !== a.successfulSubscriptions) {
        return b.successfulSubscriptions - a.successfulSubscriptions;
      }
      if (b.linkClicks !== a.linkClicks) return b.linkClicks - a.linkClicks;
      return String(a.name).localeCompare(String(b.name));
    });

    const leaderboard = rows.map((row, index) => ({
      rank: index + 1,
      ...row,
    }));

    const summary = leaderboard.reduce(
      (acc, row) => {
        acc.people += 1;
        acc.linkClicks += Number(row.linkClicks) || 0;
        acc.successfulSubscriptions += Number(row.successfulSubscriptions) || 0;
        return acc;
      },
      { people: 0, linkClicks: 0, successfulSubscriptions: 0 }
    );

    res.json({
      success: true,
      summary,
      sort: ['successfulSubscriptions_desc', 'linkClicks_desc', 'name_asc'],
      leaderboard,
    });
  } catch (err) {
    console.error('Admin referral leaderboard error:', err);
    res.status(500).json({ success: false, message: 'Failed to load referral leaderboard' });
  }
});

// ——— Independent Growth Affiliates (Marketing Hub) ———
router.get('/affiliates', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const Affiliate = require('./models/Affiliate');
    const { enrollLinkForSlug, ensureRandomAffiliateSlug } = require('./utils/affiliateReferralSlug');
    const docs = await Affiliate.find({}).sort({ createdAt: -1 });
    for (const doc of docs) {
      await ensureRandomAffiliateSlug(doc);
    }
    const rows = docs;
    res.json({
      success: true,
      affiliates: rows.map((a) => ({
        id: String(a._id),
        name: a.name,
        email: a.email || '',
        phone: a.phone || '',
        username: a.username,
        referralSlug: a.referralSlug,
        status: a.status,
        christianValuesBackground: !!a.christianValuesBackground,
        notes: a.notes || '',
        enrollLink: enrollLinkForSlug(a.referralSlug, 'https://remoedph.com'),
        createdAt: a.createdAt,
        withdrawals: (a.withdrawals || []).map((w) => ({
          id: String(w._id),
          amountPhp: w.amountPhp,
          method: w.method,
          status: w.status,
          requestedAt: w.requestedAt,
          paidAt: w.paidAt,
          payoutDate: w.payoutDate,
        })),
      })),
    });
  } catch (err) {
    console.error('Admin affiliates list error:', err);
    res.status(500).json({ success: false, message: 'Failed to load affiliates' });
  }
});

router.post('/affiliates', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const bcrypt = require('bcrypt');
    const Affiliate = require('./models/Affiliate');
    const {
      allocateAffiliateReferralSlug,
      enrollLinkForSlug,
      affiliateSlugExactRe,
    } = require('./utils/affiliateReferralSlug');

    const name = String((req.body && req.body.name) || '').trim();
    const email = String((req.body && req.body.email) || '')
      .trim()
      .toLowerCase();
    const phone = String((req.body && req.body.phone) || '').trim();
    const usernameRaw = await availablePortalUsername(Affiliate, { name, email });
    const password = String((req.body && req.body.password) || '');
    const status = String((req.body && req.body.status) || 'pending').toLowerCase();
    const notes = String((req.body && req.body.notes) || '').trim();
    const christianValuesBackground =
      req.body && req.body.christianValuesBackground === false ? false : true;

    if (!name) {
      return res.status(400).json({ success: false, message: 'Name is required' });
    }
    if (!email && !name) {
      return res.status(400).json({ success: false, message: 'Email or name is required for the referral link' });
    }
    if (!usernameRaw) {
      return res.status(400).json({ success: false, message: 'Username is required' });
    }
    if (!password || password.length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    }
    const allowedStatus = ['pending', 'active', 'inactive'];
    if (!allowedStatus.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    if (email) {
      const emailTaken = await Affiliate.findOne({ email: affiliateSlugExactRe(email) }).lean();
      if (emailTaken) {
        return res.status(409).json({
          success: false,
          message: 'An affiliate already uses this email',
        });
      }
    }
    const referralSlug = await allocateAffiliateReferralSlug();

    const userTaken = await Affiliate.findOne({ username: usernameRaw }).lean();
    if (userTaken) {
      return res.status(409).json({ success: false, message: 'Username already in use' });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const affiliate = await Affiliate.create({
      name,
      email: email || null,
      phone,
      username: usernameRaw,
      passwordHash,
      referralSlug,
      christianValuesBackground,
      notes,
      status,
    });

    res.status(201).json({
      success: true,
      affiliate: {
        id: String(affiliate._id),
        name: affiliate.name,
        email: affiliate.email || '',
        username: affiliate.username,
        referralSlug: affiliate.referralSlug,
        status: affiliate.status,
        enrollLink: enrollLinkForSlug(affiliate.referralSlug, 'https://remoedph.com'),
      },
    });
  } catch (err) {
    console.error('Admin create affiliate error:', err);
    if (err && err.code === 11000) {
      return res.status(409).json({ success: false, message: 'Affiliate username or referral link already exists' });
    }
    res.status(500).json({ success: false, message: 'Failed to create affiliate' });
  }
});

router.patch('/affiliates/:id', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const bcrypt = require('bcrypt');
    const mongoose = require('mongoose');
    const Affiliate = require('./models/Affiliate');
    const { enrollLinkForSlug, ensureRandomAffiliateSlug } = require('./utils/affiliateReferralSlug');

    const id = String(req.params.id || '');
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: 'Invalid affiliate id' });
    }
    const affiliate = await Affiliate.findById(id);
    if (!affiliate) {
      return res.status(404).json({ success: false, message: 'Affiliate not found' });
    }

    if (req.body.name != null) affiliate.name = String(req.body.name).trim() || affiliate.name;
    if (req.body.email != null) {
      const em = String(req.body.email).trim().toLowerCase();
      affiliate.email = em || null;
    }
    if (req.body.phone != null) affiliate.phone = String(req.body.phone).trim();
    if (req.body.notes != null) affiliate.notes = String(req.body.notes).trim();
    if (req.body.christianValuesBackground != null) {
      affiliate.christianValuesBackground = !!req.body.christianValuesBackground;
    }
    if (req.body.status != null) {
      const st = String(req.body.status).toLowerCase();
      if (!['pending', 'active', 'inactive'].includes(st)) {
        return res.status(400).json({ success: false, message: 'Invalid status' });
      }
      affiliate.status = st;
    }
    if (req.body.password) {
      const pw = String(req.body.password);
      if (pw.length < 8) {
        return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
      }
      affiliate.passwordHash = await bcrypt.hash(pw, 12);
    }

    await ensureRandomAffiliateSlug(affiliate);
    await affiliate.save();
    res.json({
      success: true,
      affiliate: {
        id: String(affiliate._id),
        name: affiliate.name,
        email: affiliate.email || '',
        username: affiliate.username,
        referralSlug: affiliate.referralSlug,
        status: affiliate.status,
        enrollLink: enrollLinkForSlug(affiliate.referralSlug, 'https://remoedph.com'),
      },
    });
  } catch (err) {
    console.error('Admin patch affiliate error:', err);
    res.status(500).json({ success: false, message: 'Failed to update affiliate' });
  }
});

router.post('/affiliates/:id/withdrawals/:withdrawalId/paid', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const mongoose = require('mongoose');
    const Affiliate = require('./models/Affiliate');
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid affiliate id' });
    }
    const affiliate = await Affiliate.findById(req.params.id);
    if (!affiliate) return res.status(404).json({ success: false, message: 'Affiliate not found' });
    const row = (affiliate.withdrawals || []).id(req.params.withdrawalId);
    if (!row) return res.status(404).json({ success: false, message: 'Withdrawal not found' });
    row.status = 'paid';
    row.paidAt = new Date();
    await affiliate.save();
    res.json({ success: true, withdrawalId: String(row._id), status: 'paid' });
  } catch (err) {
    console.error('Mark affiliate withdrawal paid:', err);
    res.status(500).json({ success: false, message: 'Failed to mark withdrawal paid' });
  }
});

router.get('/referral-link', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const username = req.user.username;
    const admin = await Admin.findOne({ username });
    if (!admin) {
      return res.status(404).json({ success: false, message: 'Admin not found' });
    }

    if (!admin.referralCode) {
      let code = generateReferralCode();
      for (let i = 0; i < 5; i++) {
        const existsTeacher = await Teacher.findOne({ referralCode: code }).lean();
        const existsAdmin = await Admin.findOne({ referralCode: code }).lean();
        if (!existsTeacher && !existsAdmin) break;
        code = generateReferralCode();
      }
      admin.referralCode = code;
      await admin.save();
    }

    const code = admin.referralCode;
    let linkClicks = 0;
    let successfulSubscriptions = 0;
    try {
      const { getReferralClickCount } = require('./services/referralLinkClicks');
      linkClicks = await getReferralClickCount(code);
    } catch (clickErr) {
      console.warn('Admin referral-link click count:', clickErr && clickErr.message);
    }
    try {
      successfulSubscriptions = await Referral.countDocuments({
        status: 'successful',
        ownerType: 'admin',
        $or: [
          { ownerId: String(admin.username) },
          ...(code ? [{ referralCode: code }] : []),
        ],
      });
    } catch (subErr) {
      console.warn('Admin referral successful count:', subErr && subErr.message);
    }
    res.json({
      success: true,
      ownerType: 'admin',
      ownerId: admin.username,
      referralCode: code,
      linkClicks,
      successfulSubscriptions,
      // Referral link opens the Free Level Assessment. The code is saved for signup.
      subscriptionLink: `/index.html?ref=${encodeURIComponent(code)}#assessment`
    });
  } catch (err) {
    console.error('Admin referral-link error:', err);
    res.status(500).json({ success: false, message: 'Failed to generate referral link' });
  }
});

router.patch('/notifications/mark-all-read', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    await Notification.updateMany(
      { teacherId: req.user.username, read: false },
      { $set: { read: true } }
    );
    res.json({ success: true });
  } catch (err) {
    console.error('Admin mark-all-read error:', err);
    res.status(500).json({ error: 'Failed to mark notifications read' });
  }
});

router.patch('/notifications/:notificationId/read', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const n = await Notification.findOneAndUpdate(
      { _id: req.params.notificationId, teacherId: req.user.username },
      { read: true },
      { new: true }
    );
    if (!n) {
      return res.status(404).json({ error: 'Notification not found' });
    }
    res.json({ success: true, notification: n });
  } catch (err) {
    console.error('Admin notification read error:', err);
    res.status(500).json({ error: 'Failed to update notification' });
  }
});

// GET global rate
router.get('/global-rate', async (req, res) => {
  try {
    // Get rate from database
    const settings = await GlobalSettings.findOne({});
    const rate = settings ? settings.globalRate : 100; // Default to 100 if no settings exist
    
    res.json({
      success: true,
      rate: rate
    });
  } catch (error) {
    console.error('Error getting global rate:', error);
    res.status(500).json({
      success: false,
      message: 'Error retrieving global rate'
    });
  }
});

// GET global rate (for teacher service fee page)
router.get('/teacher-rate', async (req, res) => {
  try {
    // Get rate from database
    const settings = await GlobalSettings.findOne({});
    const rate = settings ? settings.globalRate : 100; // Default to 100 if no settings exist
    
    res.json({
      success: true,
      rate: rate
    });
  } catch (error) {
    console.error('Error getting global rate for teacher:', error);
    res.status(500).json({
      success: false,
      message: 'Error retrieving global rate'
    });
  }
});

// POST update global rate
router.post('/update-global-rate', async (req, res) => {
  try {
    const { rate } = req.body;
    
    if (typeof rate !== 'number' || rate < 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid rate value'
      });
    }
    
    // Save to database first
    await GlobalSettings.findOneAndUpdate(
      {}, // Find any existing document
      { 
        globalRate: rate,
        updatedAt: new Date()
      },
      { 
        upsert: true, // Create if doesn't exist
        new: true 
      }
    );
    
    // Update all teachers' rates in the database
    const updateResult = await Teacher.updateMany(
      {}, // Update all teachers
      { $set: { hourlyRate: rate } }
    );
    
    console.log(`Updated ${updateResult.modifiedCount} teachers with new rate: ${rate}`);
    
    res.json({
      success: true,
      message: `Global rate updated to ${rate}`,
      updatedTeachers: updateResult.modifiedCount
    });
  } catch (error) {
    console.error('Error updating global rate:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating global rate'
    });
  }
});

// POST save global rate to database
router.post('/save-global-rate', async (req, res) => {
  try {
    const { rate } = req.body;
    
    if (typeof rate !== 'number' || rate < 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid rate value'
      });
    }
    
    // Update or create global settings
    await GlobalSettings.findOneAndUpdate(
      {}, // Find any existing document
      { 
        globalRate: rate,
        updatedAt: new Date()
      },
      { 
        upsert: true, // Create if doesn't exist
        new: true 
      }
    );
    
    // Rate is now saved to database
    
    console.log(`Global rate saved to database: ${rate}`);
    
    res.json({
      success: true,
      message: `Global rate saved to database: ${rate}`,
      rate: rate
    });
  } catch (error) {
    console.error('Error saving global rate:', error);
    res.status(500).json({
      success: false,
      message: 'Error saving global rate'
    });
  }
});

/** Completed booking statuses used by admin reports (legacy capitalized values included). */
const REPORT_COMPLETED_STATUSES = ['completed', 'Completed'];

function isReportCompletedStatus(status) {
  return String(status || '').toLowerCase() === 'completed';
}

function isReportCancelledStatus(status) {
  const s = String(status || '').toLowerCase();
  return s === 'cancelled' || s === 'cancelled_by_student_emergency' || s.startsWith('cancelled');
}

/** Prefer YYYY-MM from booking.date string; fall back to Date parse. */
function monthKeyFromBookingDate(dateStr) {
  const s = String(dateStr || '').trim();
  if (/^\d{4}-\d{2}/.test(s)) return s.slice(0, 7);
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return d.toISOString().slice(0, 7);
}

function studentDisplayName(student) {
  if (!student) return 'Unknown';
  const full = `${student.firstName || ''} ${student.lastName || ''}`.trim();
  return full || student.username || student.email || 'Unknown';
}

// GET user activity report
router.get('/reports/user-activity', async (req, res) => {
  try {
    const [teachers, students, bookings] = await Promise.all([
      Teacher.countDocuments(),
      Student.countDocuments(),
      Booking.countDocuments()
    ]);
    
    const recentBookings = await Booking.find()
      .sort({ createdAt: -1 })
      .limit(10)
      .lean();
    
    const teacherIds = [...new Set(recentBookings.map((b) => b.teacherId).filter(Boolean))];
    const studentIds = [...new Set(recentBookings.map((b) => b.studentId).filter(Boolean))];
    
    const [teachersData, studentsData] = await Promise.all([
      Teacher.find({ teacherId: { $in: teacherIds } }, 'teacherId username fullname').lean(),
      Student.find(
        {
          $or: [
            { username: { $in: studentIds } },
            { email: { $in: studentIds } },
          ],
        },
        'username email firstName lastName'
      ).lean(),
    ]);
    
    const teacherMap = {};
    teachersData.forEach((teacher) => {
      teacherMap[teacher.teacherId] = teacher.fullname || teacher.username;
    });
    
    const studentMap = {};
    studentsData.forEach((student) => {
      const name = studentDisplayName(student);
      if (student.username) studentMap[student.username] = name;
      if (student.email) studentMap[student.email] = name;
    });
    
    res.json({
      success: true,
      data: {
        totalUsers: teachers + students,
        totalTeachers: teachers,
        totalStudents: students,
        totalBookings: bookings,
        recentBookings: recentBookings.map((booking) => ({
          id: booking._id,
          teacher: teacherMap[booking.teacherId] || 'Unknown',
          student: studentMap[booking.studentId] || booking.studentId || 'Unknown',
          date: booking.date,
          time: booking.time,
          status: booking.status,
          createdAt: booking.createdAt
        }))
      }
    });
  } catch (error) {
    console.error('Error generating user activity report:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating user activity report'
    });
  }
});

// GET financial report
router.get('/reports/financial', async (req, res) => {
  try {
    const settings = await GlobalSettings.findOne().lean();
    const globalRate = settings?.globalRate || 100;
    
    const bookings = await Booking.find({ status: { $in: REPORT_COMPLETED_STATUSES } })
      .select('date status')
      .lean();
    const totalEarnings = bookings.length * globalRate;
    
    const monthlyEarnings = {};
    bookings.forEach((booking) => {
      const month = monthKeyFromBookingDate(booking.date);
      monthlyEarnings[month] = (monthlyEarnings[month] || 0) + globalRate;
    });
    
    res.json({
      success: true,
      data: {
        globalRate,
        totalCompletedClasses: bookings.length,
        totalEarnings,
        monthlyEarnings,
        averageEarningsPerClass: bookings.length > 0 ? totalEarnings / bookings.length : 0
      }
    });
  } catch (error) {
    console.error('Error generating financial report:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating financial report'
    });
  }
});

// GET class performance report
router.get('/reports/class-performance', async (req, res) => {
  try {
    const Feedback = require('./models/Feedback');
    const [bookings, teachers, ratingAgg] = await Promise.all([
      Booking.find().select('teacherId status').lean(),
      Teacher.find().select('teacherId username fullname averageRating').lean(),
      Feedback.aggregate([
        { $match: { feedbackRole: 'student_to_teacher', rating: { $gte: 1 } } },
        {
          $group: {
            _id: '$teacherId',
            averageRating: { $avg: '$rating' },
            ratingCount: { $sum: 1 },
          },
        },
      ]),
    ]);

    const ratingMap = {};
    ratingAgg.forEach((row) => {
      ratingMap[String(row._id)] = {
        averageRating: Number(row.averageRating.toFixed(2)),
        ratingCount: row.ratingCount,
      };
    });
    
    const performanceData = teachers.map((teacher) => {
      const tid = teacher.teacherId;
      const teacherBookings = bookings.filter((b) => b.teacherId === tid);
      const completed = teacherBookings.filter((b) => isReportCompletedStatus(b.status)).length;
      const total = teacherBookings.length;
      const fromFeedback = ratingMap[String(tid)];
      
      return {
        teacher: teacher.fullname || teacher.username,
        totalClasses: total,
        completedClasses: completed,
        completionRate: total > 0 ? (completed / total * 100).toFixed(2) : 0,
        averageRating: fromFeedback
          ? fromFeedback.averageRating
          : (teacher.averageRating || 0),
        ratingCount: fromFeedback ? fromFeedback.ratingCount : 0,
      };
    });

    const completedClasses = bookings.filter((b) => isReportCompletedStatus(b.status)).length;
    const cancelledClasses = bookings.filter((b) => isReportCancelledStatus(b.status)).length;
    
    const overallStats = {
      totalClasses: bookings.length,
      completedClasses,
      cancelledClasses,
      averageCompletionRate: bookings.length > 0
        ? ((completedClasses / bookings.length) * 100).toFixed(2)
        : 0
    };
    
    res.json({
      success: true,
      data: {
        overallStats,
        teacherPerformance: performanceData
      }
    });
  } catch (error) {
    console.error('Error generating class performance report:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating class performance report'
    });
  }
});

// GET weekly summary report
router.get('/reports/weekly-summary', async (req, res) => {
  try {
    const Announcement = require('./models/Announcement');
    
    const oneWeekAgo = new Date();
    oneWeekAgo.setDate(oneWeekAgo.getDate() - 7);
    
    const [newTeachers, newStudents, newBookings, newAnnouncements, completedBookings] = await Promise.all([
      Teacher.countDocuments({ createdAt: { $gte: oneWeekAgo } }),
      Student.countDocuments({ createdAt: { $gte: oneWeekAgo } }),
      Booking.countDocuments({ createdAt: { $gte: oneWeekAgo } }),
      Announcement.countDocuments({ createdAt: { $gte: oneWeekAgo } }),
      Booking.countDocuments({
        status: { $in: REPORT_COMPLETED_STATUSES },
        createdAt: { $gte: oneWeekAgo }
      }),
    ]);
    
    res.json({
      success: true,
      data: {
        period: 'Last 7 days',
        newUsers: {
          teachers: newTeachers,
          students: newStudents,
          total: newTeachers + newStudents
        },
        bookings: {
          total: newBookings,
          completed: completedBookings,
          completionRate: newBookings > 0 ? (completedBookings / newBookings * 100).toFixed(2) : 0
        },
        announcements: newAnnouncements,
        summary: `In the last 7 days, ${newTeachers + newStudents} new users joined, ${newBookings} classes were booked, and ${completedBookings} classes were completed.`
      }
    });
  } catch (error) {
    console.error('Error generating weekly summary report:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating weekly summary report'
    });
  }
});

// GET debug teacher IDs
router.get('/debug/teacher-ids', async (req, res) => {
  try {
    const allBookings = await Booking.find();
    const allTeachers = await Teacher.find();
    
    const bookingTeacherIds = [...new Set(allBookings.map(b => b.teacherId))];
    const teacherIds = allTeachers.map(t => t.teacherId);
    
    const missingTeacherIds = bookingTeacherIds.filter(id => !teacherIds.includes(id));
    
    res.json({
      bookingTeacherIds,
      teacherIds,
      missingTeacherIds,
      totalBookings: allBookings.length,
      totalTeachers: allTeachers.length
    });
  } catch (error) {
    console.error('Error in debug endpoint:', error);
    res.status(500).json({ error: 'Debug endpoint failed' });
  }
});

// POST fix orphaned bookings
router.post('/fix-orphaned-bookings', async (req, res) => {
  try {
    // Find all bookings with orphaned teacher IDs
    const allBookings = await Booking.find();
    const allTeachers = await Teacher.find();
    const validTeacherIds = allTeachers.map(t => t.teacherId);
    
    let fixedCount = 0;
    for (const booking of allBookings) {
      if (!validTeacherIds.includes(booking.teacherId)) {
        const closestTeacherId = validTeacherIds.find(Boolean);
        if (closestTeacherId) {
          booking.teacherId = closestTeacherId;
          await booking.save();
          fixedCount++;
        }
      }
    }
    
    res.json({
      success: true,
      message: `Fixed ${fixedCount} orphaned bookings`,
      fixedCount
    });
  } catch (error) {
    console.error('Error fixing orphaned bookings:', error);
    res.status(500).json({ error: 'Failed to fix orphaned bookings' });
  }
});

// POST custom report
router.post('/reports/custom', async (req, res) => {
  try {
    const { reportType, startDate, endDate } = req.body;
    
    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        message: 'Start date and end date are required'
      });
    }

    const startDateStr = String(startDate).slice(0, 10);
    const endDateStr = String(endDate).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDateStr) || !/^\d{4}-\d{2}-\d{2}$/.test(endDateStr)) {
      return res.status(400).json({
        success: false,
        message: 'Dates must be YYYY-MM-DD'
      });
    }
    if (startDateStr > endDateStr) {
      return res.status(400).json({
        success: false,
        message: 'Start date must be on or before end date'
      });
    }
    
    const start = new Date(`${startDateStr}T00:00:00.000Z`);
    const end = new Date(`${endDateStr}T23:59:59.999Z`);
    
    let data = {};
    
    switch (reportType) {
      case 'user-activity': {
        const [teachers, students, bookings] = await Promise.all([
          Teacher.countDocuments({ createdAt: { $gte: start, $lte: end } }),
          Student.countDocuments({ createdAt: { $gte: start, $lte: end } }),
          Booking.countDocuments({ createdAt: { $gte: start, $lte: end } })
        ]);
        
        data = {
          newTeachers: teachers,
          newStudents: students,
          newBookings: bookings,
          period: `${startDateStr} to ${endDateStr}`
        };
        break;
      }
        
      case 'financial': {
        const financialCompletedBookings = await Booking.find({
          status: { $in: REPORT_COMPLETED_STATUSES },
          date: { $gte: startDateStr, $lte: endDateStr }
        }).select('_id').lean();
        
        const settings = await GlobalSettings.findOne().lean();
        const rate = settings?.globalRate || 100;
        
        data = {
          completedClasses: financialCompletedBookings.length,
          totalEarnings: financialCompletedBookings.length * rate,
          rate,
          period: `${startDateStr} to ${endDateStr}`
        };
        break;
      }
        
      case 'class-performance': {
        const allBookings = await Booking.find({
          date: { $gte: startDateStr, $lte: endDateStr }
        }).select('teacherId status').lean();
        
        const teacherIds = [...new Set(allBookings.map((b) => b.teacherId).filter(Boolean))];
        const teacherData = await Teacher.find(
          { teacherId: { $in: teacherIds } },
          'teacherId username fullname'
        ).lean();
        
        const teacherMap = {};
        teacherData.forEach((teacher) => {
          teacherMap[teacher.teacherId] = teacher.fullname || teacher.username;
        });
        
        const teacherStats = {};
        allBookings.forEach((booking) => {
          const teacherName = teacherMap[booking.teacherId] || 'Unknown';
          if (!teacherStats[teacherName]) {
            teacherStats[teacherName] = { total: 0, completed: 0 };
          }
          teacherStats[teacherName].total++;
          if (isReportCompletedStatus(booking.status)) {
            teacherStats[teacherName].completed++;
          }
        });
        
        data = {
          teacherStats,
          totalBookings: allBookings.length,
          period: `${startDateStr} to ${endDateStr}`
        };
        break;
      }
        
      case 'weekly-summary': {
        const [newTeachers, newStudents, newBookings, weeklyCompletedBookings] = await Promise.all([
          Teacher.countDocuments({ createdAt: { $gte: start, $lte: end } }),
          Student.countDocuments({ createdAt: { $gte: start, $lte: end } }),
          Booking.countDocuments({ createdAt: { $gte: start, $lte: end } }),
          Booking.countDocuments({
            status: { $in: REPORT_COMPLETED_STATUSES },
            date: { $gte: startDateStr, $lte: endDateStr }
          })
        ]);
        const newUsers = newTeachers + newStudents;
        
        data = {
          newUsers,
          newBookings,
          completedBookings: weeklyCompletedBookings,
          completionRate: newBookings > 0 ? (weeklyCompletedBookings / newBookings * 100).toFixed(2) : 0,
          period: `${startDateStr} to ${endDateStr}`
        };
        break;
      }
        
      default:
        return res.status(400).json({
          success: false,
          message: 'Invalid report type'
        });
    }
    
    res.json({
      success: true,
      data
    });
    
  } catch (error) {
    console.error('Error generating custom report:', error);
    res.status(500).json({
      success: false,
      message: 'Error generating custom report'
    });
  }
});

// GET security settings
router.get('/settings/security', async (req, res) => {
  try {
    // For now, return default settings
    res.json({
      success: true,
      data: {
        sessionTimeout: 30,
        passwordPolicy: 'medium',
        note: 'Admin idle timeout is 30 minutes (activity resets the timer).'
      }
    });
  } catch (error) {
    console.error('Error loading security settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error loading security settings'
    });
  }
});

// POST security settings
router.post('/settings/security', async (req, res) => {
  try {
    const { sessionTimeout, passwordPolicy } = req.body;
    
    // Here you would save to database
    console.log('Saving security settings:', { sessionTimeout, passwordPolicy });
    
    res.json({
      success: true,
      message: 'Security settings saved successfully'
    });
  } catch (error) {
    console.error('Error saving security settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error saving security settings'
    });
  }
});

// GET email settings
router.get('/settings/email', async (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        smtpHost: 'smtp.gmail.com',
        smtpPort: 587,
        emailNotifications: true
      }
    });
  } catch (error) {
    console.error('Error loading email settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error loading email settings'
    });
  }
});

// POST email settings
router.post('/settings/email', async (req, res) => {
  try {
    const { smtpHost, smtpPort, emailNotifications } = req.body;
    
    console.log('Saving email settings:', { smtpHost, smtpPort, emailNotifications });
    
    res.json({
      success: true,
      message: 'Email settings saved successfully'
    });
  } catch (error) {
    console.error('Error saving email settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error saving email settings'
    });
  }
});

// Super-Admin Settings toggle. Stored on GlobalSettings, not in code.
router.get('/settings/payment-method', async (req, res) => {
  try {
    const settings = await GlobalSettings.findOne({}).select('studentPaymentMethod').lean();
    const stored = settings && settings.studentPaymentMethod;
    const method = stored === 'hitpay' || stored === 'paymongo' ? 'hitpay' : 'maribank_qr';
    return res.json({ success: true, method });
  } catch (error) {
    console.error('Error loading payment method:', error);
    return res.status(500).json({ success: false, message: 'Could not load the payment method.' });
  }
});

router.post('/settings/payment-method', async (req, res) => {
  try {
    const method = String((req.body && req.body.method) || '').trim();
    if (method !== 'maribank_qr' && method !== 'hitpay') {
      return res.status(400).json({ success: false, message: 'Choose MariBank QR or HitPay.' });
    }
    await GlobalSettings.findOneAndUpdate(
      {},
      { $set: { studentPaymentMethod: method, updatedAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    return res.json({ success: true, method });
  } catch (error) {
    console.error('Error saving payment method:', error);
    return res.status(500).json({ success: false, message: 'Could not save the payment method.' });
  }
});

// Super-Admin Settings. Forces free or paid for the TEST_PLAN_STUDENTS allowlist only.
router.get('/settings/test-student-plan', async (req, res) => {
  try {
    const {
      TEST_PLAN_STUDENTS,
      TEST_PLAN_STUDENT_USERNAME,
      testPlanStudentQuery,
      isPaidSubscriber,
    } = require('./services/freePlanAccess');
    const students = [];
    for (const spec of TEST_PLAN_STUDENTS) {
      const doc = await Student.findOne(testPlanStudentQuery(spec))
        .select('username email planModeOverride isSubscribed subscriptionStatus paymentStatus creditLots')
        .lean();
      if (!doc) {
        students.push({
          key: spec.key,
          label: spec.label,
          found: false,
          username: spec.username || '',
          email: spec.email || '',
          mode: 'free',
          override: '',
        });
        continue;
      }
      const override = doc.planModeOverride === 'paid' || doc.planModeOverride === 'free' ? doc.planModeOverride : '';
      students.push({
        key: spec.key,
        label: spec.label,
        found: true,
        username: doc.username || '',
        email: doc.email || spec.email || '',
        mode: isPaidSubscriber(doc) ? 'paid' : 'free',
        override,
      });
    }
    const first = students[0] || { found: false, username: TEST_PLAN_STUDENT_USERNAME, mode: 'free' };
    return res.json({
      success: true,
      found: !!first.found,
      username: first.username || TEST_PLAN_STUDENT_USERNAME,
      mode: first.mode || 'free',
      override: first.override || '',
      students,
    });
  } catch (error) {
    console.error('Error loading test student plan:', error);
    return res.status(500).json({ success: false, message: 'Could not load the test student plan.' });
  }
});

router.post('/settings/test-student-plan', async (req, res) => {
  try {
    const { resolveTestPlanSpec, testPlanStudentQuery, TEST_PLAN_STUDENT_USERNAME } = require('./services/freePlanAccess');
    const mode = String((req.body && req.body.mode) || '').trim().toLowerCase();
    if (mode !== 'free' && mode !== 'paid') {
      return res.status(400).json({ success: false, message: 'Choose Free plan or Paid plan.' });
    }
    const spec = resolveTestPlanSpec((req.body && req.body.student) || TEST_PLAN_STUDENT_USERNAME);
    if (!spec) {
      return res.status(400).json({ success: false, message: 'That student is not on the test-plan list.' });
    }
    const student = await Student.findOne(testPlanStudentQuery(spec)).select('_id username email');
    if (!student) {
      return res.status(404).json({
        success: false,
        message: 'Test student ' + spec.label + ' was not found.',
      });
    }
    await Student.updateOne({ _id: student._id }, { $set: { planModeOverride: mode } });
    const { invalidateStudentProfileCache } = require('./studentController');
    await invalidateStudentProfileCache(student._id);
    return res.json({
      success: true,
      found: true,
      key: spec.key,
      username: student.username,
      email: student.email || spec.email || '',
      mode,
    });
  } catch (error) {
    console.error('Error saving test student plan:', error);
    return res.status(500).json({ success: false, message: 'Could not save the test student plan.' });
  }
});

// GET platform settings
router.get('/settings/platform', async (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        maintenanceMode: false,
        autoBackup: true,
        backupFrequency: 7
      }
    });
  } catch (error) {
    console.error('Error loading platform settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error loading platform settings'
    });
  }
});

// POST platform settings
router.post('/settings/platform', async (req, res) => {
  try {
    const { maintenanceMode, autoBackup, backupFrequency } = req.body;
    
    console.log('Saving platform settings:', { maintenanceMode, autoBackup, backupFrequency });
    
    res.json({
      success: true,
      message: 'Platform settings saved successfully'
    });
  } catch (error) {
    console.error('Error saving platform settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error saving platform settings'
    });
  }
});

// GET database settings
router.get('/settings/database', async (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        poolSize: 10,
        queryTimeout: 30,
        status: 'Connected'
      }
    });
  } catch (error) {
    console.error('Error loading database settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error loading database settings'
    });
  }
});

// POST database settings
router.post('/settings/database', async (req, res) => {
  try {
    const { poolSize, queryTimeout } = req.body;
    
    console.log('Saving database settings:', { poolSize, queryTimeout });
    
    res.json({
      success: true,
      message: 'Database settings saved successfully'
    });
  } catch (error) {
    console.error('Error saving database settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error saving database settings'
    });
  }
});

// GET data management settings
router.get('/settings/data-management', async (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        logRetention: 90,
        backupRetention: 30
      }
    });
  } catch (error) {
    console.error('Error loading data management settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error loading data management settings'
    });
  }
});

// POST data management settings
router.post('/settings/data-management', async (req, res) => {
  try {
    const { logRetention, backupRetention } = req.body;
    
    console.log('Saving data management settings:', { logRetention, backupRetention });
    
    res.json({
      success: true,
      message: 'Data management settings saved successfully'
    });
  } catch (error) {
    console.error('Error saving data management settings:', error);
    res.status(500).json({
      success: false,
      message: 'Error saving data management settings'
    });
  }
});

// POST system maintenance
router.post('/maintenance', async (req, res) => {
  try {
    console.log('Running system maintenance...');
    
    // Simulate maintenance tasks
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    res.json({
      success: true,
      message: 'System maintenance completed successfully'
    });
  } catch (error) {
    console.error('Error during system maintenance:', error);
    res.status(500).json({
      success: false,
      message: 'Error during system maintenance'
    });
  }
});

// POST cleanup old logs
router.post('/cleanup/logs', async (req, res) => {
  try {
    console.log('Cleaning up old logs...');
    
    // Simulate log cleanup
    const removedCount = crypto.randomInt(50, 150);
    
    res.json({
      success: true,
      message: 'Log cleanup completed',
      removedCount
    });
  } catch (error) {
    console.error('Error during log cleanup:', error);
    res.status(500).json({
      success: false,
      message: 'Error during log cleanup'
    });
  }
});

// POST cleanup old backups
router.post('/cleanup/backups', async (req, res) => {
  try {
    console.log('Cleaning up old backups...');
    
    // Simulate backup cleanup
    const removedCount = crypto.randomInt(5, 15);
    
    res.json({
      success: true,
      message: 'Backup cleanup completed',
      removedCount
    });
  } catch (error) {
    console.error('Error during backup cleanup:', error);
    res.status(500).json({
      success: false,
      message: 'Error during backup cleanup'
    });
  }
});

// GET teacher rate (for teacher service fee page)
router.get('/teacher-rate/:teacherId', async (req, res) => {
  try {
    const { teacherId } = req.params;

    const teacher = await Teacher.findById(teacherId);
    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: 'Teacher not found'
      });
    }

    const isStaff =
      req.user && (req.user.isAdmin === true || req.user.role === 'admin');
    if (!isStaff) {
      const uid = req.user && req.user.teacherId;
      const ownsByLogical = uid && teacher.teacherId === uid;
      const ownsByDoc =
        req.teacher && String(req.teacher._id) === String(teacher._id);
      if (!ownsByLogical && !ownsByDoc) {
        return res.status(403).json({
          success: false,
          message: 'Access denied',
        });
      }
    }

    // Get global rate from database
    const settings = await GlobalSettings.findOne({});
    const globalRate = settings ? settings.globalRate : 100;
    
    res.json({
      success: true,
      rate: ratePer25FromTeacher(teacher, globalRate)
    });
  } catch (error) {
    console.error('Error getting teacher rate:', error);
    res.status(500).json({
      success: false,
      message: 'Error retrieving teacher rate'
    });
  }
});

function parsePayPeriodKey(periodKey) {
  const m = String(periodKey || '').match(/^(\d{4})-(\d{2})-(1|2)$/);
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), half: Number(m[3]) };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Calendar YMD for a bi-monthly cut-off. Salary date is the last day of that cut-off (15th or EOM). */
function payPeriodCalendarFromKey(periodKey) {
  const p = parsePayPeriodKey(periodKey);
  if (!p) return null;
  const lastDay = new Date(p.year, p.month, 0).getDate();
  if (p.half === 1) {
    return {
      startDate: `${p.year}-${pad2(p.month)}-01`,
      endDate: `${p.year}-${pad2(p.month)}-15`,
      salaryDate: `${p.year}-${pad2(p.month)}-15`,
      cutOffLabel: '1st cut-off (1st–15th)',
    };
  }
  return {
    startDate: `${p.year}-${pad2(p.month)}-16`,
    endDate: `${p.year}-${pad2(p.month)}-${pad2(lastDay)}`,
    salaryDate: `${p.year}-${pad2(p.month)}-${pad2(lastDay)}`,
    cutOffLabel: '2nd cut-off (16th–end of month)',
  };
}

function getPayPeriodBoundsFromKey(periodKey) {
  const cal = payPeriodCalendarFromKey(periodKey);
  if (!cal) return null;
  const start = new Date(`${cal.startDate}T00:00:00+08:00`);
  const end = new Date(`${cal.endDate}T23:59:59.999+08:00`);
  return { start, end, calendar: cal };
}

function getCurrentPayPeriodKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const half = date.getDate() <= 15 ? '1' : '2';
  return `${y}-${m}-${half}`;
}

function periodKeyFromYmd(ymd) {
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const day = Number(m[3]);
  return `${m[1]}-${m[2]}-${day <= 15 ? '1' : '2'}`;
}

function getPeriodIncentiveAmount(teacher, periodKey) {
  const list = (teacher && teacher.periodIncentives) || [];
  const row = list.find((p) => p && String(p.periodKey) === String(periodKey));
  const n = row ? Number(row.amount) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isPayableCompletedClass(booking) {
  return (
    String(booking.status || '').toLowerCase() === 'completed' &&
    booking.attendance &&
    booking.attendance.classCompleted === true
  );
}

function computeSalaryRowFromBookings(weekClasses, teacher, globalRate, startDate, endDate, bonusIncentive) {
  const completedClasses = weekClasses.filter(isPayableCompletedClass).length;
  const studentAbsentClasses = weekClasses.filter(
    (booking) =>
      isPayableCompletedClass(booking) &&
      booking.attendance.teacherEntered &&
      !booking.attendance.studentEntered
  ).length;
  const classRate = ratePer25FromTeacher(teacher, globalRate);
  const teacherAbsentClasses = weekClasses.filter((booking) => {
    if (booking.status !== 'absent' || !booking.attendance || booking.attendance.teacherEntered) return false;
    if (booking.penaltyWaived) return false;
    if (booking.cancellationTime) return false;
    return true;
  }).length;
  const lateClasses = weekClasses.filter(
    (booking) =>
      isPayableCompletedClass(booking) &&
      booking.attendance.teacherEntered &&
      booking.lateMinutes &&
      booking.lateMinutes > 0
  );
  const totalLateMinutes = lateClasses.reduce((total, booking) => total + (booking.lateMinutes || 0), 0);
  const lateDeductions = totalLateMinutes * lateMinutePeso(classRate);
  let cancellationDeductions = 0;
  weekClasses.forEach((booking) => {
    if (booking.penaltyWaived || !booking.cancellationTime || !booking.date || !booking.time) return;
    const st = String(booking.status || '').toLowerCase();
    if (st !== 'cancelled' && !(st === 'absent' && booking.absentType === 'teacher')) return;
    const classDateTime = new Date(`${booking.date}T${booking.time}:00`);
    const cancellationTime = new Date(booking.cancellationTime);
    const hours = (classDateTime.getTime() - cancellationTime.getTime()) / (1000 * 60 * 60);
    cancellationDeductions += tutorCancellationDeductionPeso(hours, classRate);
  });
  const teacherAbsentDeductions = teacherAbsentClasses * classRate;
  const baseWeeklyFee = completedClasses * classRate;
  const studentAbsentPayment = 0;
  const bonus = Math.max(0, Number(bonusIncentive) || 0);
  const netPayableAmount = Math.max(
    0,
    baseWeeklyFee + studentAbsentPayment + bonus - lateDeductions - teacherAbsentDeductions - cancellationDeductions
  );
  let paymentStatus = 'Pending';
  let paymentId = null;
  let payoutLifecycle = 'pending';
  if (teacher.paymentHistory && teacher.paymentHistory.length > 0) {
    const currentWeekPayment = teacher.paymentHistory.find(
      (payment) =>
        payment.duration === `${startDate} - ${endDate}` && isReleased(payment.status)
    );
    if (currentWeekPayment) {
      paymentId = currentWeekPayment._id ? String(currentWeekPayment._id) : null;
      payoutLifecycle = isCompleted(currentWeekPayment.status)
        ? 'completed'
        : isWithdrawRequested(currentWeekPayment.status)
          ? 'withdrawal_requested'
          : isDisbursed(currentWeekPayment.status)
            ? 'disbursed'
            : 'released';
      // Accounting "Paid" / dispense-locked once released (any post-dispense state)
      paymentStatus = 'Paid';
    }
  }
  const accountEmail = String(teacher.email || '').trim();
  const username = String(teacher.username || '').trim();
  const personName = [teacher.firstName, teacher.lastName].map((part) => String(part || '').trim()).filter(Boolean).join(' ')
    || String(teacher.nickname || '').trim();
  const displayName = personName
    || (accountEmail.includes('@') ? accountEmail : '')
    || username
    || String(teacher.teacherId || '').trim()
    || 'Teacher';
  return {
    teacherId: teacher._id,
    teacherCode: teacher.teacherId,
    displayName,
    firstName: String(teacher.firstName || '').trim(),
    lastName: String(teacher.lastName || '').trim(),
    username,
    // The payroll table prints `email`. Keep the person's name here so a cached page is not blank.
    email: displayName,
    accountEmail,
    completedClasses,
    studentAbsentClasses,
    teacherAbsentClasses,
    lateMinutes: totalLateMinutes,
    rate: classRate,
    baseWeeklyFee,
    studentAbsentPayment,
    bonusIncentive: bonus,
    lateDeductions,
    teacherAbsentDeductions,
    weeklySalary: netPayableAmount,
    paymentStatus,
    paymentId,
    payoutLifecycle,
    payoutLifecycleLabel: uiLifecycleLabel(
      payoutLifecycle === 'completed'
        ? 'COMPLETED'
        : payoutLifecycle === 'withdrawal_requested'
          ? 'WITHDRAWAL_REQUESTED'
          : payoutLifecycle === 'disbursed'
            ? 'DISBURSED'
            : ''
    ),
  };
}

// GET all teachers salaries for selected pay period (bi-weekly: 1–15 and 16–end)
// Backward-compatible route name kept for existing frontend.
// Optimized: one Booking query for the date range, grouped in memory (avoids N+1 queries).
router.get('/teachers-weekly-salaries', async (req, res) => {
  try {
    const periodKey = req.query.period || getCurrentPayPeriodKey(new Date());
    const bounds =
      getPayPeriodBoundsFromKey(periodKey) || getPayPeriodBoundsFromKey(getCurrentPayPeriodKey(new Date()));
    const cal = (bounds && bounds.calendar) || payPeriodCalendarFromKey(periodKey);
    const startDate = cal.startDate;
    const endDate = cal.endDate;

    const settings = await GlobalSettings.findOne({}).select('globalRate').lean();
    const globalRate = settings ? settings.globalRate : 100;

    const teachers = await Teacher.find({})
      .select('teacherId username email firstName lastName nickname hourlyRate payoutTierBase payoutCred1 payoutCred2 payoutCred3 paymentHistory periodIncentives')
      .lean();

    const bookingsInPeriod = await Booking.find({
      date: { $gte: startDate, $lte: endDate },
    })
      .select('teacherId status attendance lateMinutes cancellationTime absentType penaltyWaived date time')
      .lean();

    const byTeacherId = new Map();
    for (const b of bookingsInPeriod) {
      const tid = String(b.teacherId || '');
      if (!tid) continue;
      if (!byTeacherId.has(tid)) byTeacherId.set(tid, []);
      byTeacherId.get(tid).push(b);
    }

    const teachersWithSalaries = teachers.map((teacher) => {
      const weekClasses = byTeacherId.get(String(teacher.teacherId)) || [];
      const bonus = getPeriodIncentiveAmount(teacher, periodKey);
      return computeSalaryRowFromBookings(weekClasses, teacher, globalRate, startDate, endDate, bonus);
    });

    res.json({
      success: true,
      teachers: teachersWithSalaries,
      periodKey,
      weekPeriod: `${startDate} to ${endDate}`,
      salaryDate: cal.salaryDate,
      cutOffLabel: cal.cutOffLabel,
    });
  } catch (error) {
    console.error('Error getting teachers weekly salaries:', error);
    res.status(500).json({
      success: false,
      message: 'Error retrieving teachers weekly salaries',
    });
  }
});

// POST dispense salaries to all teachers for selected pay period (bi-weekly)
router.post('/dispense-salaries', async (req, res) => {
  try {
    const periodKey = req.body.period || getCurrentPayPeriodKey(new Date());
    const bounds = getPayPeriodBoundsFromKey(periodKey) || getPayPeriodBoundsFromKey(getCurrentPayPeriodKey(new Date()));
    const cal = (bounds && bounds.calendar) || payPeriodCalendarFromKey(periodKey);
    const startDate = cal.startDate;
    const endDate = cal.endDate;
    // Salary / issue date = last day of this cut-off (15th or end of month), Asia/Manila
    const issueDate = new Date(`${cal.salaryDate}T12:00:00+08:00`);
    
    const settings = await GlobalSettings.findOne({}).select('globalRate').lean();
    const globalRate = settings ? settings.globalRate : 100;

    const teachers = await Teacher.find({}).select('_id teacherId username hourlyRate payoutTierBase payoutCred1 payoutCred2 payoutCred3 paymentHistory periodIncentives').lean();
    const bookingsInPeriod = await Booking.find({
      date: { $gte: startDate, $lte: endDate },
    })
      .select('teacherId status attendance lateMinutes cancellationTime absentType penaltyWaived date time')
      .lean();

    const byTeacherId = new Map();
    for (const b of bookingsInPeriod) {
      const tid = String(b.teacherId || '');
      if (!tid) continue;
      if (!byTeacherId.has(tid)) byTeacherId.set(tid, []);
      byTeacherId.get(tid).push(b);
    }

    const dispensedTeachers = [];

    for (const teacher of teachers) {
      const weekClasses = byTeacherId.get(String(teacher.teacherId)) || [];
      const bonus = getPeriodIncentiveAmount(teacher, periodKey);
      const row = computeSalaryRowFromBookings(weekClasses, teacher, globalRate, startDate, endDate, bonus);
      const durationKey = `${startDate} - ${endDate}`;
      const already = (teacher.paymentHistory || []).find(
        (p) => p.duration === durationKey && isReleased(p.status)
      );
      if (already) {
        continue;
      }

      const { carryForward, paymentIds: carryIds } = collectCarryForwardFromHistory(
        teacher.paymentHistory,
        durationKey
      );
      const periodEarned = Number(row.weeklySalary) || 0;
      const releaseAmount = Math.max(0, periodEarned + carryForward);

      // Nothing to release this cut-off (and nothing carried forward)
      if (releaseAmount <= 0) {
        continue;
      }

      // Fold prior unwithdrawn DISBURSED rows into this cut-off, then release the combined amount
      if (carryIds.length) {
        await Teacher.updateOne(
          { _id: teacher._id },
          {
            $set: {
              'paymentHistory.$[elem].status': 'ROLLED_OVER',
              'paymentHistory.$[elem].completedAt': new Date(),
            },
          },
          {
            arrayFilters: [
              {
                'elem._id': {
                  $in: carryIds
                    .filter((id) => mongoose.Types.ObjectId.isValid(id))
                    .map((id) => new mongoose.Types.ObjectId(id)),
                },
              },
            ],
          }
        );
      }

      await Teacher.findByIdAndUpdate(teacher._id, {
        $push: {
          paymentHistory: {
            duration: durationKey,
            issueDate: issueDate,
            amount: releaseAmount,
            remark: 0,
            paymentMethod: ALLOWED_BANK,
            account: teacher.username,
            status: 'DISBURSED',
            disbursedAt: new Date(),
            breakdown: {
              completedClasses: row.completedClasses,
              studentAbsentClasses: row.studentAbsentClasses,
              teacherAbsentClasses: row.teacherAbsentClasses,
              lateMinutes: row.lateMinutes,
              ratePerClass: row.rate,
              baseFee: row.baseWeeklyFee,
              studentAbsentPayment: row.studentAbsentPayment,
              bonusIncentive: row.bonusIncentive,
              lateDeductions: row.lateDeductions,
              cancellationDeductions: 0,
              absentDeductions: row.teacherAbsentDeductions,
              periodEarned,
              carryForward,
              netAmount: releaseAmount,
            },
          },
        },
      });

      try {
        const carryNote =
          carryForward > 0
            ? ` (includes ₱${carryForward.toFixed(2)} carried from prior cut-off(s) not yet withdrawn)`
            : '';
        await createNotification(
          teacher.teacherId,
          'salary',
          `Your salary of ₱${releaseAmount.toFixed(2)} for ${startDate} - ${endDate} has been released${carryNote}. Open Teaching Fee → Withdraw via MariBank. Minimum withdraw is ₱100; daily MariBank limit is ₱50,000.`
        );
      } catch (notifError) {
        console.error('❌ Error creating salary notification for teacher:', teacher.teacherId, notifError);
      }

      dispensedTeachers.push({
        teacherId: teacher._id,
        email: teacher.email || (String(teacher.username || '').includes('@') ? teacher.username : ''),
        weeklySalary: releaseAmount,
        periodEarned,
        carryForward,
      });
    }
    
    console.log(`Dispensed salaries to ${dispensedTeachers.length} teachers`);
    
    res.json({
      success: true,
      message: `Successfully dispensed salaries to ${dispensedTeachers.length} teachers`,
      dispensedTeachers,
      totalAmount: dispensedTeachers.reduce((sum, teacher) => sum + teacher.weeklySalary, 0)
    });
  } catch (error) {
    console.error('Error dispensing salaries:', error);
    res.status(500).json({
      success: false,
      message: 'Error dispensing salaries'
    });
  }
});

/**
 * POST /api/admin/payroll/complete
 * Accounting marks a teacher payment COMPLETED after MariBank transfer.
 * Body: { paymentId }
 */
router.post('/payroll/complete', async (req, res) => {
  try {
    const paymentId = String(req.body.paymentId || req.body.id || '').trim();
    if (!paymentId || !mongoose.isValidObjectId(paymentId)) {
      return res.status(400).json({ success: false, message: 'paymentId is required' });
    }
    const teacher = await Teacher.findOne({ 'paymentHistory._id': paymentId });
    if (!teacher) {
      return res.status(404).json({ success: false, message: 'Payment record not found' });
    }
    const payment = teacher.paymentHistory.id(paymentId);
    if (!payment) {
      return res.status(404).json({ success: false, message: 'Payment record not found' });
    }
    if (!isWithdrawRequested(payment.status)) {
      return res.status(400).json({
        success: false,
        message: 'Only a teacher withdrawal request can be marked completed.',
      });
    }
    const { syncPaidFromPayment } = require('./services/teacherPayoutService');
    payment.status = 'COMPLETED';
    payment.completedAt = new Date();
    payment.paymentStatus = 'Completed';
    await teacher.save();
    try {
      await syncPaidFromPayment(teacher, paymentId, (req.user && req.user.username) || '');
    } catch (_sync) { /* payroll row is already completed */ }
    try {
      await createNotification(
        teacher.teacherId,
        'salary',
        `Your MariBank payout of ₱${Number(payment.amount || 0).toFixed(2)} (${payment.duration || ''}) is complete.`
      );
    } catch (_n) { /* ignore */ }
    res.json({ success: true, message: 'Payment marked completed', paymentId });
  } catch (error) {
    console.error('Error completing teacher payroll:', error);
    res.status(500).json({ success: false, message: 'Error completing payment' });
  }
});

/**
 * PUT /api/admin/teacher-period-incentive
 * Accounting sets Bonus/Incentive for a teacher + bi-monthly cut-off (Founder's discretion).
 * Body: { teacherId | teacherCode, periodKey (YYYY-MM-1|2), amount, note? }
 */
router.put('/teacher-period-incentive', async (req, res) => {
  try {
    const periodKey = String(req.body.periodKey || '').trim();
    if (!/^(\d{4})-(\d{2})-(1|2)$/.test(periodKey)) {
      return res.status(400).json({
        success: false,
        message: 'periodKey must be YYYY-MM-1 (1st–15th) or YYYY-MM-2 (16th–end).',
      });
    }
    const amount = Math.max(0, Number(req.body.amount) || 0);
    const note = String(req.body.note || '').trim().slice(0, 200);
    const teacherCode = String(req.body.teacherCode || req.body.teacherId || '').trim();
    const mongoId = req.body.mongoId || req.body._id || '';

    let teacher = null;
    if (mongoId && mongoose.Types.ObjectId.isValid(String(mongoId))) {
      teacher = await Teacher.findById(mongoId);
    }
    if (!teacher && teacherCode) {
      const or = [{ teacherId: teacherCode }, { username: teacherCode }];
      if (mongoose.Types.ObjectId.isValid(teacherCode)) {
        or.push({ _id: teacherCode });
      }
      teacher = await Teacher.findOne({ $or: or });
    }
    if (!teacher) {
      return res.status(404).json({ success: false, message: 'Teacher not found.' });
    }

    const updatedBy = String(
      (req.user && (req.user.username || req.user.adminId || req.user.email)) || 'admin'
    ).trim();
    const list = Array.isArray(teacher.periodIncentives) ? teacher.periodIncentives : [];
    const idx = list.findIndex((p) => p && String(p.periodKey) === periodKey);
    const entry = { periodKey, amount, note, updatedAt: new Date(), updatedBy };
    if (idx >= 0) {
      list[idx] = Object.assign({}, list[idx].toObject ? list[idx].toObject() : list[idx], entry);
    } else {
      list.push(entry);
    }
    teacher.periodIncentives = list;
    teacher.markModified('periodIncentives');
    await teacher.save();

    res.json({
      success: true,
      teacherId: teacher.teacherId,
      periodKey,
      amount,
      note,
      message: 'Bonus/Incentive saved for this pay period.',
    });
  } catch (error) {
    console.error('Error saving teacher period incentive:', error);
    res.status(500).json({ success: false, message: 'Error saving bonus/incentive.' });
  }
});

// GET teachers count
router.get('/teachers-count', async (req, res) => {
  try {
    const count = await Teacher.countDocuments({});
    res.json({ count });
  } catch (error) {
    console.error('Error getting teachers count:', error);
    res.status(500).json({ error: 'Error getting teachers count' });
  }
});

// GET students count
router.get('/students-count', async (req, res) => {
  try {
    const count = await Student.countDocuments({});
    res.json({ count });
  } catch (error) {
    console.error('Error getting students count:', error);
    res.status(500).json({ error: 'Error getting students count' });
  }
});

// GET bookings count — current calendar month, all teachers (platform-wide)
router.get('/bookings-count', async (req, res) => {
  try {
    const { startStr, endStr, year, month } = currentMonthDateBounds();
    const monthScope = { date: { $gte: startStr, $lte: endStr } };

    const ACTIVE_STATUSES = ['booked', 'Booked', 'confirmed', 'Confirmed', 'pending', 'Pending'];

    const active = await Booking.countDocuments({
      ...monthScope,
      status: { $in: ACTIVE_STATUSES },
    });
    const completed = await Booking.countDocuments({
      ...monthScope,
      status: 'completed',
    });

    res.json({
      active,
      completed,
      count: active + completed,
      year,
      month,
      rangeStart: startStr,
      rangeEnd: endStr,
    });
  } catch (error) {
    console.error('Error getting bookings count:', error);
    res.status(500).json({ error: 'Error getting bookings count' });
  }
});

// GET recent activity
router.get('/recent-activity', async (req, res) => {
  try {
    // This is a mock endpoint - in a real app, you'd have an Activity model
    const activities = [
      {
        action: 'New Teacher Registration',
        details: 'Teacher John Doe joined the platform',
        timestamp: new Date(Date.now() - 2 * 60 * 60 * 1000) // 2 hours ago
      },
      {
        action: 'Class Completed',
        details: 'Mathematics class finished by Teacher Smith',
        timestamp: new Date(Date.now() - 4 * 60 * 60 * 1000) // 4 hours ago
      },
      {
        action: 'Salary Disbursed',
        details: 'Weekly salaries processed for 15 teachers',
        timestamp: new Date(Date.now() - 24 * 60 * 60 * 1000) // 1 day ago
      },
      {
        action: 'New Student Booking',
        details: 'Student booked English class with Teacher Johnson',
        timestamp: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) // 2 days ago
      }
    ];
    res.json(activities);
  } catch (error) {
    console.error('Error getting recent activity:', error);
    res.status(500).json({ error: 'Error getting recent activity' });
  }
});

async function adminScheduleTeacherIdOr(rawTeacherId) {
  const canonical = await resolveToCanonicalTeacherId(rawTeacherId);
  const tid = normalizeId(canonical || rawTeacherId);
  const teacherRow = await Teacher.findOne({
    $or: [
      { $expr: { $eq: [{ $toLower: { $ifNull: ['$teacherId', ''] } }, tid] } },
      { $expr: { $eq: [{ $toLower: { $ifNull: ['$username', ''] } }, tid] } },
      { $expr: { $eq: [{ $toLower: { $ifNull: ['$email', ''] } }, tid] } },
    ],
  })
    .select('teacherId username email _id')
    .lean();
  const or = [
    { teacherId: rawTeacherId },
    { teacherId: tid },
    { $expr: { $eq: [{ $toLower: { $ifNull: ['$teacherId', ''] } }, tid] } },
  ];
  if (teacherRow) {
    [teacherRow.teacherId, teacherRow.username, teacherRow.email, teacherRow._id && String(teacherRow._id)]
      .filter(Boolean)
      .forEach((v) => {
        or.push({ teacherId: v });
        const n = normalizeId(v);
        if (n && n !== tid) {
          or.push({ $expr: { $eq: [{ $toLower: { $ifNull: ['$teacherId', ''] } }, n] } });
        }
      });
  }
  return { or, tid };
}

function adminScheduleManilaUtcWindow(start, end) {
  const startUtc = new Date(`${start}T00:00:00+08:00`);
  const endUtc = new Date(`${end}T23:59:59.999+08:00`);
  return { startUtc, endUtc };
}

/** Booking.date/time are UTC wall-clock parts. Teacher grids and this admin grid are Philippine time. */
function manilaClassLabel(booking) {
  if (!booking) return '';
  const wall = manilaWallFromInstant(booking.dateTimeUtc);
  if (!wall) {
    const raw = `${booking.date || ''} ${booking.time || ''}`.trim();
    return raw;
  }
  const { DateTime } = require('luxon');
  const dt = DateTime.fromISO(`${wall.date}T${wall.time}`, { zone: 'Asia/Manila' });
  return dt.isValid ? dt.toFormat('ccc, LLL d · h:mm a') + ' PHT' : `${wall.date} ${wall.time}`;
}

function manilaWallFromInstant(value) {
  if (!value) return null;
  const { DateTime } = require('luxon');
  const dt = DateTime.fromJSDate(value instanceof Date ? value : new Date(value), { zone: 'utc' }).setZone(
    'Asia/Manila'
  );
  if (!dt.isValid) return null;
  return { date: dt.toFormat('yyyy-LL-dd'), time: dt.toFormat('HH:mm') };
}

function scheduleTeacherName(t) {
  const nick = String((t && t.nickname) || '').trim();
  if (nick) return nick;
  const first = String((t && t.firstName) || '').trim();
  if (first) return first;
  const full = String((t && (t.fullname || t.fullName)) || '').trim();
  if (full && full.indexOf('@') === -1) return full;
  const user = String((t && t.username) || '').trim();
  if (user && user.indexOf('@') === -1) return user;
  return user || (t && t.teacherId) || '';
}

function serializeAdminScheduleSlot(slot) {
  const available = slot.available !== false && String(slot.slotStatus || '').toLowerCase() !== 'booked';
  return {
    _id: slot._id,
    teacherId: slot.teacherId,
    date: String(slot.date || '').slice(0, 10),
    time: padSlotTime(slot.time),
    available,
    slotStatus: slot.slotStatus || (available ? 'Open' : 'Booked'),
    status: slot.status || (available ? 'available' : 'unavailable'),
    dateTimeUtc: slot.dateTimeUtc || null,
  };
}

// GET admin schedule grid data (bookings + teacher-opened slots, same source as teacher schedule)
router.get('/schedule', async (req, res) => {
  try {
    const start = String(req.query.start || '').trim();
    const end = String(req.query.end || '').trim();
    const teacherId = String(req.query.teacherId || '').trim();
    const view = String(req.query.view || 'week').trim();
    if (!start || !end) {
      return res.status(400).json({ success: false, error: 'start and end query params required (YYYY-MM-DD)' });
    }
    const { startUtc, endUtc } = adminScheduleManilaUtcWindow(start, end);
    const dateWindow = {
      $or: [
        { date: { $gte: start, $lte: end } },
        { dateTimeUtc: { $gte: startUtc, $lte: endUtc } },
      ],
    };
    const bookingFilter = { $and: [dateWindow] };
    const slotFilter = { $and: [dateWindow] };
    if (teacherId) {
      const { or } = await adminScheduleTeacherIdOr(teacherId);
      bookingFilter.$and.push({ $or: or });
      slotFilter.$and.push({ $or: or });
    }
    const [bookings, slotDocs, teachers] = await Promise.all([
      Booking.find(bookingFilter).sort({ date: 1, time: 1 }).lean(),
      TeacherSlot.find(slotFilter).lean(),
      Teacher.find({ username: { $exists: true, $ne: null, $ne: '' } })
        .select('teacherId username email firstName nickname fullname fullName _id status')
        .sort({ username: 1 })
        .lean(),
    ]);
    const slots = slotDocs.map((doc) => {
      const obj = { ...doc };
      obj.slotStatus = obj.available ? 'Open' : 'Booked';
      obj.status = obj.available ? 'available' : 'unavailable';
      return obj;
    });
    const slotsByTeacher = new Map();
    for (const slot of slots) {
      const tid = normalizeId(slot.teacherId);
      if (!slotsByTeacher.has(tid)) slotsByTeacher.set(tid, []);
      slotsByTeacher.get(tid).push(slot);
    }
    for (const [tid, group] of slotsByTeacher) {
      applyBookingFirstSlotOverlay(group, bookings, tid);
    }
    res.set({
      'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
      Pragma: 'no-cache',
      Expires: '0',
    });
    res.json({
      success: true,
      view,
      start,
      end,
      bookings: bookings.map((b) => {
        const wall = manilaWallFromInstant(b.dateTimeUtc);
        return {
          _id: b._id,
          teacherId: b.teacherId,
          studentId: b.studentId,
          date: wall ? wall.date : String(b.date || '').slice(0, 10),
          time: wall ? wall.time : padSlotTime(b.time),
          status: b.status,
          lesson: b.lesson,
          classroomId: b.classroomId,
        };
      }),
      slots: slots.map(serializeAdminScheduleSlot),
      teachers: teachers.map((t) => ({
        mongoId: String(t._id),
        teacherId: t.teacherId || t.username,
        name: scheduleTeacherName(t),
        email: t.email,
        status: t.status,
      })),
    });
  } catch (error) {
    console.error('admin schedule error:', error);
    res.status(500).json({ success: false, error: 'Failed to load schedule' });
  }
});

// GET teachers list
router.get('/teachers-list', async (req, res) => {
  try {
    const { teacherChecklist, publishedTrainingCourseIds, READINESS_SELECT } = require('./services/teacherReadiness');
    const courseIds = await publishedTrainingCourseIds();
    const teachers = await Teacher.find({
      username: { $exists: true, $ne: null, $ne: '' }
    }).select('username email firstName lastName fullname contact createdAt status teacherId _id ' + READINESS_SELECT).lean();

    const rows = teachers.map((teacher) => ({
      _id: teacher._id,
      username: teacher.username,
      email: teacher.email,
      firstName: teacher.firstName,
      lastName: teacher.lastName,
      fullname: teacher.fullname,
      contact: teacher.contact,
      createdAt: teacher.createdAt,
      status: teacher.status,
      teacherId: teacher.teacherId,
      checklist: teacherChecklist(teacher, courseIds),
    }));
    console.log(`Found ${rows.length} valid teachers`);
    res.json(rows);
  } catch (error) {
    console.error('Error getting teachers list:', error);
    res.status(500).json({ error: 'Error getting teachers list' });
  }
});

// GET students list
router.get('/students-list', async (req, res) => {
  try {
    const students = await Student.find({}).select('username email firstName lastName contact parentName createdAt status');
    res.json(students);
  } catch (error) {
    console.error('Error getting students list:', error);
    res.status(500).json({ error: 'Error getting students list' });
  }
});

// Approved affiliate accounts for HR User Management. Marketing create/edit stays on /affiliates.
router.get('/affiliates-list', async (req, res) => {
  try {
    const Affiliate = require('./models/Affiliate');
    const rows = await Affiliate.find({})
      .select('name email phone username status createdAt')
      .sort({ createdAt: -1 })
      .lean();
    res.json({
      success: true,
      affiliates: rows.map((a) => ({
        id: String(a._id),
        name: a.name || '',
        email: a.email || '',
        phone: a.phone || '',
        username: a.username || '',
        status: a.status || 'active',
        createdAt: a.createdAt || null,
      })),
    });
  } catch (error) {
    console.error('Error getting affiliates list:', error);
    res.status(500).json({ success: false, error: 'Error getting affiliates list' });
  }
});

function resolvePlanId(planRaw) {
  const n = normalizePlanId(planRaw);
  if (n && PLAN_CREDITS[n]) return n;
  const lower = String(planRaw || '').toLowerCase();
  const ids = Object.keys(PLAN_CREDITS);
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const def = PLAN_CREDITS[id];
    if (lower.includes(id) || lower.includes(String(def.label || '').toLowerCase())) return id;
  }
  return n || '';
}

function subscriptionPlanLabel(planRaw) {
  const info = creditsForPlan(resolvePlanId(planRaw) || planRaw);
  if (info) return `${info.label} — ${info.bundleName}`;
  const raw = String(planRaw || '').trim();
  return raw || '—';
}

function studentDisplayName(s) {
  return (`${s.firstName || ''} ${s.lastName || ''}`.trim() || s.username || 'Student').trim();
}

function collectSubscriptionPurchases(student) {
  const hist = Array.isArray(student.creditHistory) ? student.creditHistory : [];
  const rows = [];
  hist.forEach((h) => {
    if (!h) return;
    const type = String(h.entryType || 'purchase').toLowerCase();
    if (type !== 'purchase') return;
    rows.push({
      date: h.date || null,
      plan: h.plan || student.subscriptionPlan || '',
      planId: resolvePlanId(h.plan || student.subscriptionPlan),
      planLabel: subscriptionPlanLabel(h.plan || student.subscriptionPlan),
      credits: Number(h.credits) || 0,
      amountPaid: Number(h.amountPaid) || 0,
      paymentId: h.paymentId || '',
    });
  });
  rows.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));
  return rows;
}

function studentHasSubscriptionRecord(s, purchases) {
  if (s.isSubscribed) return true;
  if (String(s.subscriptionPlan || '').trim()) return true;
  if (['paid', 'pending'].includes(String(s.paymentStatus || ''))) return true;
  if (['active', 'expired', 'cancelled'].includes(String(s.subscriptionStatus || ''))) return true;
  if ((Number(s.totalCreditsEarned) || 0) > 0) return true;
  if (purchases && purchases.length) return true;
  return false;
}

// Soft-launch InstaPay QR. Confirm is what adds plan credits. Identity is the admin JWT.
router.get('/qr-payments', async (req, res) => {
  try {
    const QrPaymentClaim = require('./models/QrPaymentClaim');
    const rows = await QrPaymentClaim.find({ status: { $in: ['pending', 'confirmed', 'rejected'] } })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({
      success: true,
      claims: rows.map((c) => ({
        id: String(c._id),
        username: c.username,
        planId: c.planId,
        amountPhp: c.amountPhp,
        reference: c.referenceDisplay,
        status: c.status,
        creditsAdded: c.creditsAdded || 0,
        createdAt: c.createdAt,
        confirmedAt: c.confirmedAt,
        confirmedBy: c.confirmedBy || '',
      })),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Could not load QR payments.' });
  }
});

router.post('/qr-payments/:id/confirm', async (req, res) => {
  try {
    const QrPaymentClaim = require('./models/QrPaymentClaim');
    const { applyExistingStudentPurchase } = require('./services/paymongoCreditApply');
    const id = String(req.params.id || '');
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid payment id' });
    }
    const claim = await QrPaymentClaim.findById(id);
    if (!claim) return res.status(404).json({ success: false, error: 'Payment not found' });
    if (claim.status === 'confirmed') {
      return res.json({ success: true, alreadyConfirmed: true, creditsAdded: claim.creditsAdded || 0 });
    }
    if (claim.status !== 'pending') {
      return res.status(409).json({ success: false, error: 'This payment is not waiting for confirmation.' });
    }
    const student = await Student.findById(claim.studentId);
    if (!student) return res.status(404).json({ success: false, error: 'Student not found' });

    const idempotencyKey = 'qrclaim:' + String(claim._id);
    // Prefer claim.referralCode (submitted with QR), then live student attribution.
    const referralFromClaim = String(claim.referralCode || '').trim();
    const referralFromStudent = String(student.referralCode || '').trim();
    const pending = {
      plan: claim.planId,
      amount: claim.amountPhp,
      referralCode: referralFromClaim || referralFromStudent || '',
      registrationId: idempotencyKey,
      status: 'pending',
      save: async function savePendingStub() {
        return this;
      },
    };
    const applied = await applyExistingStudentPurchase({
      student,
      pending,
      planId: claim.planId,
      idempotencyKey,
      paymongoPaymentId: claim.referenceNormalized,
      checkoutSessionId: '',
      paymongoEventId: '',
      paymentMethod: 'instapay_qr',
    });
    if (!applied.ok) {
      return res.status(500).json({ success: false, error: applied.error || 'Could not add credits' });
    }
    claim.status = 'confirmed';
    claim.confirmedBy = String((req.user && req.user.username) || '');
    claim.confirmedAt = new Date();
    claim.creditsAdded = Number(applied.creditsAdded) || 0;
    await claim.save();
    try {
      const { sendRawEmail } = require('./emailService');
      if (student.email) {
        await sendRawEmail(
          student.email,
          'RemoEd payment receipt',
          '<p>We received your MariBank payment.</p><p>Plan: ' + claim.planId + '<br>Credits added: ' + claim.creditsAdded + '</p>',
          'Plan ' + claim.planId + '. Credits added ' + claim.creditsAdded + '.'
        );
      }
    } catch (_mail) { /* receipt is best-effort */ }
    return res.json({
      success: true,
      creditsAdded: claim.creditsAdded,
      duplicate: !!applied.duplicate,
      availableBalance: applied.availableBalance,
    });
  } catch (error) {
    console.error('[admin/qr-payments/confirm]', error.message || error);
    return res.status(500).json({ success: false, error: 'Could not confirm this payment.' });
  }
});

router.post('/qr-payments/:id/reject', async (req, res) => {
  try {
    const QrPaymentClaim = require('./models/QrPaymentClaim');
    const id = String(req.params.id || '');
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, error: 'Invalid payment id' });
    }
    const claim = await QrPaymentClaim.findById(id);
    if (!claim) return res.status(404).json({ success: false, error: 'Payment not found' });
    if (claim.status !== 'pending') {
      return res.status(409).json({ success: false, error: 'This payment is not waiting for confirmation.' });
    }
    claim.status = 'rejected';
    claim.rejectedBy = String((req.user && req.user.username) || '');
    claim.rejectedAt = new Date();
    await claim.save();
    try {
      const Student = require('./models/Student');
      const { sendRawEmail } = require('./emailService');
      const student = await Student.findById(claim.studentId).select('email').lean();
      if (student && student.email) {
        await sendRawEmail(
          student.email,
          'RemoEd payment not confirmed',
          `<p>We could not confirm the MariBank payment for ${claim.planId}. Reply to this email if the transfer already left your account.</p>`,
          `We could not confirm the payment for ${claim.planId}.`
        );
      }
    } catch (_mail) { /* notice is best-effort */ }
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, error: 'Could not reject this payment.' });
  }
});

// Accounting Hub: all student subscriptions (current plan + purchase history).
router.get('/student-subscriptions', async (req, res) => {
  try {
    const includeAll = String(req.query.includeAll || '') === '1';
    const students = await Student.find({})
      .select(
        'username email firstName lastName studentCode status createdAt ' +
          'subscriptionPlan subscriptionStartDate subscriptionEndDate subscriptionStatus ' +
          'paymentStatus paymentMethod paymentReference paymentPaidAt ' +
          'isSubscribed accountStatus creditBalance reservedCredits totalCreditsEarned usedCredits ' +
          'creditHistory referredByOwnerType referredByOwnerId referralCode'
      )
      .lean();

    const byPlan = {};
    Object.keys(PLAN_CREDITS).forEach((id) => {
      byPlan[id] = 0;
    });

    const summary = {
      totalStudents: students.length,
      listed: 0,
      active: 0,
      pending: 0,
      expired: 0,
      cancelled: 0,
      unpaid: 0,
      paid: 0,
      amountPaidTotal: 0,
      byPlan,
    };

    const subscriptions = [];
    const purchasesOut = [];

    students.forEach((s) => {
      const purchases = collectSubscriptionPurchases(s);
      if (!includeAll && !studentHasSubscriptionRecord(s, purchases)) return;

      const planId = normalizePlanId(s.subscriptionPlan);
      const reserved = Number(s.reservedCredits) || 0;
      const balance = Number(s.creditBalance) || 0;
      const amountPaidTotal = purchases.reduce((sum, p) => sum + (Number(p.amountPaid) || 0), 0);
      const last = purchases[0] || null;
      const status = String(s.subscriptionStatus || 'pending');
      const payStatus = String(s.paymentStatus || 'unpaid');

      summary.listed += 1;
      if (status === 'active') summary.active += 1;
      else if (status === 'expired') summary.expired += 1;
      else if (status === 'cancelled') summary.cancelled += 1;
      else summary.pending += 1;
      if (payStatus === 'paid') summary.paid += 1;
      else summary.unpaid += 1;
      summary.amountPaidTotal += amountPaidTotal;
      if (planId && Object.prototype.hasOwnProperty.call(summary.byPlan, planId)) {
        summary.byPlan[planId] += 1;
      }

      const row = {
        studentId: String(s._id),
        studentCode: s.studentCode || '',
        username: s.username || '',
        name: studentDisplayName(s),
        email: s.email || '',
        accountStatus: s.status || 'active',
        funnelStatus: s.accountStatus || 'standard',
        subscriptionPlan: s.subscriptionPlan || '',
        planId: planId || '',
        planLabel: subscriptionPlanLabel(s.subscriptionPlan),
        subscriptionStatus: status,
        subscriptionStartDate: s.subscriptionStartDate || null,
        subscriptionEndDate: s.subscriptionEndDate || null,
        paymentStatus: payStatus,
        paymentMethod: s.paymentMethod || '',
        paymentReference: s.paymentReference || '',
        paymentPaidAt: s.paymentPaidAt || null,
        isSubscribed: !!s.isSubscribed,
        creditBalance: balance,
        reservedCredits: reserved,
        availableCredits: Math.max(0, balance - reserved),
        totalCreditsEarned: Number(s.totalCreditsEarned) || 0,
        usedCredits: Number(s.usedCredits) || 0,
        amountPaidTotal,
        purchaseCount: purchases.length,
        lastPurchaseAt: last ? last.date : null,
        lastPurchaseAmount: last ? last.amountPaid : 0,
        referredBy: s.referredByOwnerType && s.referredByOwnerId
          ? `${s.referredByOwnerType}:${s.referredByOwnerId}`
          : (s.referralCode || ''),
        createdAt: s.createdAt || null,
      };
      subscriptions.push(row);

      purchases.forEach((p) => {
        purchasesOut.push({
          studentId: row.studentId,
          studentCode: row.studentCode,
          username: row.username,
          name: row.name,
          email: row.email,
          date: p.date,
          plan: p.plan,
          planId: p.planId || '',
          planLabel: p.planLabel,
          credits: p.credits,
          amountPaid: p.amountPaid,
          paymentId: p.paymentId,
        });
      });
    });

    subscriptions.sort((a, b) => {
      const da = new Date(a.paymentPaidAt || a.subscriptionStartDate || a.createdAt || 0);
      const db = new Date(b.paymentPaidAt || b.subscriptionStartDate || b.createdAt || 0);
      return db - da;
    });
    purchasesOut.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

    res.json({
      success: true,
      generatedAt: new Date().toISOString(),
      summary,
      subscriptions,
      purchases: purchasesOut,
    });
  } catch (error) {
    console.error('Error getting student subscriptions:', error);
    res.status(500).json({ success: false, error: 'Error getting student subscriptions' });
  }
});

// GET admins list
router.get('/admins-list', async (req, res) => {
  try {
    const admins = await Admin.find({}).select('username createdAt status');
    res.json(admins);
  } catch (error) {
    console.error('Error getting admins list:', error);
    res.status(500).json({ error: 'Error getting admins list' });
  }
});

// Admin messages directory — search teachers, students, and other admins (min 2 chars)
router.get('/messages/users', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const q = String((req.query && req.query.q) || '').trim();
    if (q.length < 2) {
      return res.json({
        success: true,
        users: [],
        hint: 'Type at least 2 characters to search by name, username, or email.',
      });
    }

    const rx = new RegExp(escapeRegexForSearch(q), 'i');
    const meAdminId = getAdminMessengerId(req);

    const [teachers, students, admins] = await Promise.all([
      Teacher.find({
        $or: [
          { username: rx },
          { email: rx },
          { teacherId: rx },
          { fullname: rx },
          { firstName: rx },
          { lastName: rx },
        ],
      })
        .select('teacherId username firstName lastName fullname email profilePicture')
        .limit(40)
        .lean(),
      Student.find({
        $or: [{ username: rx }, { email: rx }, { firstName: rx }, { lastName: rx }],
      })
        .select('username firstName lastName email profilePicture')
        .limit(40)
        .lean(),
      Admin.find({
        status: { $ne: 'suspended' },
        $or: [
          { username: rx },
          { email: rx },
          { firstName: rx },
          { lastName: rx },
        ],
      })
        .select('username email firstName lastName adminRole profilePicturePath')
        .limit(40)
        .lean(),
    ]);

    const teacherRows = teachers.map((t) => {
      const displayName = (
        t.fullname ||
        `${t.firstName || ''} ${t.lastName || ''}`.trim() ||
        t.username ||
        'Teacher'
      ).trim();
      const displayHandle = [t.username, t.email].filter(Boolean).join(' • ');
      return {
        userType: 'teacher',
        userId: String(t.teacherId),
        username: String(t.username || ''),
        name: displayName,
        email: String(t.email || ''),
        displayHandle,
        profilePicture: t.profilePicture || null,
      };
    });

    const studentRows = students.map((s) => {
      const displayName = (`${s.firstName || ''} ${s.lastName || ''}`.trim() || s.username || 'Student').trim();
      const displayHandle = [s.username, s.email].filter(Boolean).join(' • ');
      return {
        userType: 'student',
        userId: String(s.username || ''),
        username: String(s.username || ''),
        name: displayName,
        email: String(s.email || ''),
        displayHandle,
        profilePicture: s.profilePicture || null,
      };
    });

    const adminRows = admins
      .map((a) => {
        const uname = String(a.username || '').trim();
        if (!uname) return null;
        const userId = 'admin:' + uname.toLowerCase();
        if (userId === meAdminId) return null;
        const displayName = (
          `${a.firstName || ''} ${a.lastName || ''}`.trim() ||
          uname ||
          'Admin'
        ).trim();
        const roleLabel = String(a.adminRole || 'admin').replace(/_/g, ' ');
        const displayHandle = [uname, a.email, roleLabel].filter(Boolean).join(' • ');
        return {
          userType: 'admin',
          userId,
          username: uname,
          name: displayName,
          email: String(a.email || ''),
          displayHandle,
          profilePicture: a.profilePicturePath || null,
        };
      })
      .filter(Boolean);

    const rows = teacherRows.concat(studentRows).concat(adminRows);
    const userKeys = rows.map((u) => u.userId).filter(Boolean);
    const keySet = new Set(userKeys);

    let lastByUser = new Map();
    if (userKeys.length) {
      const recent = await PeerMessage.find({
        $or: [{ senderId: { $in: userKeys } }, { recipientId: { $in: userKeys } }],
      })
        .sort({ createdAt: -1 })
        .limit(5000)
        .lean();
      recent.forEach((m) => {
        const sender = String(m.senderId || '');
        const recipient = String(m.recipientId || '');
        if (sender && keySet.has(sender) && !lastByUser.has(sender)) lastByUser.set(sender, m);
        if (recipient && keySet.has(recipient) && !lastByUser.has(recipient)) lastByUser.set(recipient, m);
      });
    }

    const out = rows
      .map((u) => {
        const lm = lastByUser.get(u.userId);
        return {
          ...u,
          lastMessage: lm ? String(lm.message || '') : '',
          lastMessageAt: lm ? lm.createdAt : null,
        };
      })
      .sort((a, b) => {
        const ta = a.lastMessageAt ? new Date(a.lastMessageAt).getTime() : 0;
        const tb = b.lastMessageAt ? new Date(b.lastMessageAt).getTime() : 0;
        if (tb !== ta) return tb - ta;
        return String(a.name || '').localeCompare(String(b.name || ''));
      });

    res.json({ success: true, users: out });
  } catch (error) {
    console.error('Error loading admin message users:', error);
    res.status(500).json({ success: false, message: 'Failed to load message users' });
  }
});

function getAdminMessengerId(req) {
  const username = String(req.user?.username || 'admin').trim().toLowerCase();
  return `admin:${username}`;
}

// Admin -> user conversation thread
router.get('/messages/thread/:userId', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const userId = String(req.params.userId || '').trim();
    if (!userId) return res.status(400).json({ success: false, message: 'userId is required' });

    const adminId = getAdminMessengerId(req);
    const peerKeys = await peerMessageLookupKeysForUser(userId);
    const messages = await PeerMessage.find({
      $or: [
        { senderId: adminId, recipientId: { $in: peerKeys } },
        { senderId: { $in: peerKeys }, recipientId: adminId },
      ],
    })
      .sort({ createdAt: 1 })
      .lean();

    await PeerMessage.updateMany(
      { senderId: { $in: peerKeys }, recipientId: adminId, readAt: null },
      { $set: { readAt: new Date() } }
    );

    res.json({
      success: true,
      me: adminId,
      messages: messages.map((m) => ({
        id: String(m._id),
        senderId: String(m.senderId || ''),
        recipientId: String(m.recipientId || ''),
        message: String(m.message || ''),
        attachment: serializeAttachment(m.attachment),
        createdAt: m.createdAt,
        readAt: m.readAt || null,
      })),
    });
  } catch (error) {
    console.error('Error loading admin thread:', error);
    res.status(500).json({ success: false, message: 'Failed to load thread' });
  }
});

// Admin sends a direct message to a teacher/student userId (optional file attachment)
router.post(
  '/messages/send',
  verifyAdminApiAuth,
  requireAdmin,
  (req, res, next) => {
    peerMessageAttachUpload.single('attachment')(req, res, (err) => {
      if (err) {
        return res.status(400).json({ success: false, message: err.message || 'Invalid attachment' });
      }
      next();
    });
  },
  async (req, res) => {
    try {
      const rawRecipient = String(req.body?.recipientId || '').trim();
      const message = String(req.body?.message || '').trim();
      const attachment = attachmentFromMulterFile(req.file);
      if (!rawRecipient || (!message && !attachment)) {
        return res.status(400).json({
          success: false,
          message: 'recipientId and a message or attachment are required',
        });
      }

      const recipientId = await canonicalPeerRecipientId(rawRecipient);

      const adminId = getAdminMessengerId(req);
      const saved = await PeerMessage.create({
        senderId: adminId,
        recipientId,
        message,
        attachment: attachment || undefined,
      });

      const messageRecord = {
        id: String(saved._id),
        senderId: adminId,
        recipientId,
        message: saved.message || '',
        attachment: serializeAttachment(saved.attachment),
        createdAt: saved.createdAt,
      };

      try {
        const io = getIo();
        if (io) {
          if (recipientId.startsWith('admin:')) {
            io.to(`admin-msg:${recipientId.slice(6)}`).emit('peer-message:new', messageRecord);
          } else if (String(req.body?.userType || '').toLowerCase() === 'student') {
            io.to(`student-msg:${recipientId}`).emit('peer-message:new', messageRecord);
          } else {
            io.to(`teacher-msg:${recipientId}`).emit('peer-message:new', messageRecord);
            io.to(`student-msg:${recipientId}`).emit('peer-message:new', messageRecord);
          }
          if (adminId.startsWith('admin:')) {
            io.to(`admin-msg:${adminId.slice(6)}`).emit('peer-message:new', messageRecord);
          }
        }
      } catch (_e) {
        /* non-fatal */
      }

      res.json({
        success: true,
        messageRecord,
      });
    } catch (error) {
      console.error('Error sending admin message:', error);
      res.status(500).json({ success: false, message: 'Failed to send message' });
    }
  }
);

// Cleanup invalid records
router.post('/cleanup-invalid-records', async (req, res) => {
  try {
    // Clean up teachers with null usernames
    const teacherResult = await Teacher.deleteMany({ 
      $or: [
        { username: null },
        { username: '' },
        { username: { $exists: false } }
      ]
    });
    
    // Clean up students with null usernames
    const studentResult = await Student.deleteMany({ 
      $or: [
        { username: null },
        { username: '' },
        { username: { $exists: false } }
      ]
    });
    
    // Clean up admins with null usernames
    const adminResult = await Admin.deleteMany({ 
      $or: [
        { username: null },
        { username: '' },
        { username: { $exists: false } }
      ]
    });
    
    console.log(`Cleanup completed: ${teacherResult.deletedCount} teachers, ${studentResult.deletedCount} students, ${adminResult.deletedCount} admins removed`);
    
    res.json({
      success: true,
      message: 'Invalid records cleaned up successfully',
      deleted: {
        teachers: teacherResult.deletedCount,
        students: studentResult.deletedCount,
        admins: adminResult.deletedCount
      }
    });
  } catch (error) {
    console.error('Error cleaning up invalid records:', error);
    res.status(500).json({ error: 'Error cleaning up invalid records' });
  }
});

// Cancellation request management endpoints for admin
router.get('/cancellation-requests', async (req, res) => {
  try {
    const requests = await CancellationRequest.find({})
      .populate('bookingId', 'date time lesson studentLevel studentId teacherId')
      .sort({ createdAt: -1 });
    
    res.json(requests);
  } catch (err) {
    console.error('Error fetching cancellation requests:', err);
    res.status(500).json({ error: 'Failed to fetch cancellation requests' });
  }
});

router.post('/review-cancellation', async (req, res) => {
  try {
    const { requestId, status, adminNotes } = req.body;
    
    if (!requestId || !status) {
      return res.status(400).json({ 
        success: false, 
        error: 'Request ID and status are required' 
      });
    }
    
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Status must be either "approved" or "rejected"' 
      });
    }
    
    const cancellationRequest = await CancellationRequest.findById(requestId);
    
    if (!cancellationRequest) {
      return res.status(404).json({ 
        success: false, 
        error: 'Cancellation request not found' 
      });
    }
    
    if (cancellationRequest.status !== 'pending') {
      return res.status(400).json({ 
        success: false, 
        error: 'This request has already been reviewed' 
      });
    }

    if (status === 'rejected') {
      cancellationRequest.status = 'rejected';
      cancellationRequest.adminReview = {
        reviewedBy: 'admin',
        reviewedAt: new Date(),
        adminNotes: adminNotes || ''
      };
      await cancellationRequest.save();
      try {
        const booking = await Booking.findById(cancellationRequest.bookingId);
        if (booking) {
          booking.cancellationReason = {
            reason: cancellationRequest.emergencyReason || cancellationRequest.reason || 'Cancellation rejected',
            rejected: true,
          };
          await booking.save();
        }
        const { notifyTeacher } = require('./services/notifyService');
        const when = manilaClassLabel(booking);
        const note = adminNotes ? ` Notes: ${adminNotes}` : '';
        const message = `Your cancellation was rejected${when ? ` for ${when}` : ''}. The class stays with you.${note}`;
        const ids = new Set();
        if (cancellationRequest.requesterId) ids.add(String(cancellationRequest.requesterId));
        if (booking && booking.teacherId) ids.add(String(booking.teacherId));
        for (const id of ids) {
          await notifyTeacher(id, 'cancellation-rejected', message, {
            bookingId: String(cancellationRequest.bookingId || ''),
            actionUrl: '/teacher-class-table.html',
            importance: 'actionable',
            skipDedupe: true,
          });
        }
      } catch (nErr) {
        console.warn('Cancellation reject notify failed:', nErr.message);
      }
      return res.json({ success: true, message: 'Cancellation request rejected. The class stays with the teacher.' });
    }

    const { finishApprovedCancellation } = require('./services/teacherCancellationSettle');
    const settled = await finishApprovedCancellation(cancellationRequest, adminNotes || '');
    if (settled.outcome !== 'moved') {
      const message = settled.outcome === 'too-late'
        ? 'Fewer than 5 minutes remain, so this class cannot be transferred. The teacher must take it.'
        : 'No other teacher is open at that time, so the class was not moved. It stays with the teacher.';
      return res.status(400).json({ success: false, error: message });
    }

    cancellationRequest.status = 'approved';
    cancellationRequest.adminReview = {
      reviewedBy: 'admin',
      reviewedAt: new Date(),
      adminNotes: adminNotes || 'Approved. The class was moved to another open teacher and this slot is open again.'
    };
    await cancellationRequest.save();
    return res.json({
      success: true,
      message: 'Approved. The class was moved to another available teacher and the slot is open again.',
    });
  } catch (err) {
    console.error('Error reviewing cancellation request:', err);
    res.status(500).json({ error: 'Failed to review cancellation request' });
  }
});

router.post('/cancellation-proof-validity', async (req, res) => {
  try {
    const { requestId, validity } = req.body || {};
    if (!requestId || !['valid', 'invalid'].includes(validity)) {
      return res.status(400).json({ success: false, error: 'Request ID and validity are required' });
    }
    const cancellationRequest = await CancellationRequest.findById(requestId);
    if (!cancellationRequest) {
      return res.status(404).json({ success: false, error: 'Cancellation request not found' });
    }
    const { isEmergencyReason } = require('./utils/emergencyExcuse');
    if (!isEmergencyReason(cancellationRequest.emergencyReason)) {
      return res.status(400).json({ success: false, error: 'Only an emergency cancellation has proof to check' });
    }
    if (!cancellationRequest.proofPath) {
      return res.status(400).json({ success: false, error: 'This request has no proof to check' });
    }
    cancellationRequest.proofValidity = validity;
    const classWasCovered = cancellationRequest.status === 'approved';
    if (!classWasCovered) {
      cancellationRequest.penaltyWaived = false;
    }
    cancellationRequest.adminReview = {
      reviewedBy: 'qa',
      reviewedAt: new Date(),
      adminNotes: classWasCovered
        ? 'The class was covered by a substitute, so there is no cancellation deduction.'
        : validity === 'valid'
          ? 'QA marked the proof valid. The class was not covered, so the cancellation penalty still applies if the teacher does not teach it.'
          : 'QA marked the proof not valid. The penalty is not waived.',
    };
    await cancellationRequest.save();
    if (!classWasCovered && cancellationRequest.bookingId) {
      await Booking.updateOne(
        { _id: cancellationRequest.bookingId },
        { $set: { penaltyWaived: false } }
      );
    }
    try {
      const { notifyTeacher } = require('./services/notifyService');
      await notifyTeacher(
        cancellationRequest.requesterId,
        'cancellation-request',
        classWasCovered
          ? 'QA checked your proof. A substitute covered the class, so there is no cancellation deduction.'
          : validity === 'valid'
            ? 'QA marked your emergency cancellation proof valid.'
            : 'QA marked your emergency cancellation proof not valid. The penalty is not waived.',
        { bookingId: String(cancellationRequest.bookingId || ''), actionUrl: '/teacher-class-table.html' }
      );
    } catch (nErr) {
      console.warn('Proof validity notify failed:', nErr.message);
    }
    res.json({ success: true, cancellationRequest });
  } catch (err) {
    console.error('Error marking cancellation proof:', err);
    res.status(500).json({ success: false, error: 'Failed to save the proof check' });
  }
});

// GET booking details by ID (enriched for admin schedule drawer)
router.get('/booking/:bookingId', async (req, res) => {
  try {
    const { bookingId } = req.params;
    
    const booking = await Booking.findById(bookingId).lean();
    if (!booking) {
      return res.status(404).json({ 
        success: false, 
        error: 'Booking not found' 
      });
    }

    let studentName = '';
    let studentMongoId = '';
    const sid = String(booking.studentId || '').trim();
    if (sid) {
      const studentOr = [{ username: sid }, { email: sid }];
      if (mongoose.Types.ObjectId.isValid(sid)) {
        studentOr.push({ _id: sid });
      }
      const student = await Student.findOne({ $or: studentOr })
        .select('firstName lastName username email _id')
        .lean();
      if (student) {
        studentMongoId = String(student._id);
        studentName =
          [student.firstName, student.lastName].filter(Boolean).join(' ').trim() ||
          student.username ||
          student.email ||
          '';
      }
    }

    let teacherName = '';
    let teacherMongoId = '';
    const tid = String(booking.teacherId || '').trim();
    if (tid) {
      const teacher = await Teacher.findOne({
        $or: [{ teacherId: tid }, { username: tid }, { email: tid }],
      })
        .select('firstName lastName nickname teacherId username _id')
        .lean();
      if (teacher) {
        teacherMongoId = String(teacher._id);
        teacherName =
          (teacher.nickname && String(teacher.nickname).trim()) ||
          [teacher.firstName, teacher.lastName].filter(Boolean).join(' ').trim() ||
          teacher.teacherId ||
          teacher.username ||
          '';
      }
    }
    
    res.json({
      success: true,
      booking: {
        ...booking,
        date: booking.date ? String(booking.date).slice(0, 10) : '',
        studentName: studentName || booking.studentId || '',
        teacherName: teacherName || booking.teacherId || '',
        studentMongoId,
        teacherMongoId,
      },
    });
  } catch (err) {
    console.error('Error fetching booking details:', err);
    res.status(500).json({ error: 'Failed to fetch booking details' });
  }
});

// Admin marks the current teacher absent when nobody can cover and the teacher cannot attend.
// Auth: admin JWT (same router as the schedule). Does not spend the student's credit.
router.post('/booking/:bookingId/teacher-absent', async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }
    const status = String(booking.status || '').toLowerCase();
    if (status === 'completed' || status === 'pending_feedback') {
      return res.status(400).json({ success: false, error: 'This class is already finished.' });
    }
    if (status.startsWith('cancelled')) {
      return res.status(400).json({ success: false, error: 'This class is already cancelled.' });
    }
    if (booking.absentType === 'student' || (status === 'absent' && booking.absentType !== 'teacher')) {
      return res.status(400).json({ success: false, error: 'This class is already marked student absent.' });
    }
    if (booking.attendance && booking.attendance.teacherEntered) {
      return res.status(400).json({ success: false, error: 'This teacher already entered the class.' });
    }
    if (status === 'absent' && booking.absentType === 'teacher') {
      return res.json({ success: true, message: 'This teacher is already marked absent for this class.' });
    }

    const reason = String((req.body && req.body.reason) || '').trim().slice(0, 300);
    const priorRequest = await CancellationRequest.findOne({ bookingId: booking._id }).sort({ createdAt: -1 });
    const cancellationStillDue =
      priorRequest &&
      priorRequest.status !== 'approved' &&
      !priorRequest.penaltyWaived;
    if (cancellationStillDue && !booking.cancellationTime) {
      booking.cancellationTime = priorRequest.createdAt;
    }
    booking.status = 'absent';
    booking.absentType = 'teacher';
    booking.absentMarkedAt = new Date();
    booking.absentReason = reason || 'Teacher could not attend. Marked absent by admin.';
    if (!booking.attendance) booking.attendance = {};
    booking.attendance.teacherEntered = false;
    booking.attendance.absentChecked = true;
    await booking.save();

    const when = manilaClassLabel(booking);
    const { notifyTeacher, notifyStudent } = require('./services/notifyService');
    const { parseBookingLessonRef } = require('./lessonResolveFromBooking');
    const lessonName = String(booking.lesson || '').trim() || 'the same lesson';
    const parsedLesson = parseBookingLessonRef(booking.lesson);
    const bookQuery = new URLSearchParams();
    const lessonLevel = String(booking.studentLevel || (parsedLesson && parsedLesson.level) || '').trim();
    if (lessonLevel) bookQuery.set('level', lessonLevel);
    if (parsedLesson && parsedLesson.batch && parsedLesson.lessonNum) {
      bookQuery.set('lessonNumber', String((parsedLesson.batch - 1) * 22 + parsedLesson.lessonNum));
    }
    const bookPath = bookQuery.toString() ? `/student-book.html?${bookQuery.toString()}` : '/student-book.html';
    const teacherMessage = cancellationStillDue
      ? `You were marked absent${when ? ` for ${when}` : ''}. The cancellation penalty applies (100% of your 25-minute rate when the request was under 1 hour). There is no extra absent deduction. The student keeps the credit.`
      : `You were marked absent${when ? ` for ${when}` : ''}. This class is not paid. The student keeps the credit and can book the same lesson again.`;
    const studentMessage = `Your teacher could not attend${when ? ` (${when})` : ''} and no substitute was available. This class is void. Your credit was not used, so there is no refund. Book again for ${lessonName}. It stays the same lesson because it was not finished. You can also repeat an earlier lesson. You cannot skip ahead.`;
    try {
      await notifyTeacher(booking.teacherId, 'absent', teacherMessage, {
        bookingId: String(booking._id),
        actionUrl: '/teacher-class-table.html',
        importance: 'actionable',
        skipDedupe: true,
      });
    } catch (nErr) {
      console.warn('Teacher-absent teacher notify failed:', nErr.message);
    }
    try {
      await notifyStudent(booking.studentId, 'reschedule-available', studentMessage, {
        bookingId: String(booking._id),
        actionUrl: bookPath,
        importance: 'actionable',
        skipDedupe: true,
      });
    } catch (nErr) {
      console.warn('Teacher-absent student notify failed:', nErr.message);
    }
    try {
      const { sendRawEmail } = require('./emailService');
      const stu = await Student.findOne({
        $or: [{ username: booking.studentId }, { email: booking.studentId }],
      })
        .select('email firstName username')
        .lean();
      const to = stu && stu.email ? String(stu.email).trim() : '';
      if (to) {
        const greet = (stu.firstName || stu.username || 'there').trim();
        const link = `https://remoedph.com${bookPath}`;
        await sendRawEmail(
          to,
          'Your class needs a new time',
          `<p>Hi ${greet},</p><p>${studentMessage}</p><p><a href="${link}">Book the same lesson</a></p><p>— RemoEdPH</p>`,
          `Hi ${greet},\n\n${studentMessage}\n\nBook the same lesson: ${link}\n\n— RemoEdPH`
        );
      }
    } catch (emErr) {
      console.warn('Teacher-absent student email failed:', emErr.message);
    }

    return res.json({
      success: true,
      message: 'Teacher marked absent. The student keeps the credit and can book again.',
    });
  } catch (err) {
    console.error('Mark teacher absent error:', err);
    return res.status(500).json({ success: false, error: 'Could not mark the teacher absent.' });
  }
});

// ===== USER MANAGEMENT ENDPOINTS =====

// GET all teachers
router.get('/teachers', async (req, res) => {
  try {
    const teachers = await Teacher.find({}).select('-password');
    res.json(teachers);
  } catch (err) {
    console.error('Error fetching teachers:', err);
    res.status(500).json({ error: 'Failed to fetch teachers' });
  }
});

// GET all students
router.get('/students', async (req, res) => {
  try {
    const students = await Student.find({}).select('-password');
    res.json(students);
  } catch (err) {
    console.error('Error fetching students:', err);
    res.status(500).json({ error: 'Failed to fetch students' });
  }
});

// GET all admins
router.get('/admins', async (req, res) => {
  try {
    const admins = await Admin.find({}).select('-password -passwordHash');
    res.json(admins);
  } catch (err) {
    console.error('Error fetching admins:', err);
    res.status(500).json({ error: 'Failed to fetch admins' });
  }
});

/** HR + Super-Admin only — staff document vault */
function requireHrOrSuper(req, res, next) {
  const role = (req.user && req.user.adminRole) || 'super_admin';
  if (role === 'super_admin' || role === 'admin_hr') return next();
  return res.status(403).json({ error: 'Only Super-Admin or HR can access staff documents.' });
}

function serializeTeacherDocEntry(entry, index, category) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    const s = entry.trim();
    if (!s) return null;
    return {
      id: `${category}-legacy-${index}`,
      category,
      fileName: category === 'diploma' ? 'Diploma (legacy)' : category === 'validId' ? 'Valid ID (legacy)' : `Certificate ${index + 1}`,
      source: 'legacy',
      previewKind: s.startsWith('data:') || s.startsWith('http') || s.startsWith('/') ? 'url-or-data' : 'base64',
      fileData: s,
    };
  }
  if (!entry.fileData && !entry.fileName) return null;
  const data = String(entry.fileData || '');
  return {
    id: `${category}-${index}`,
    category,
    fileName: entry.fileName || `${category}-${index + 1}`,
    source: 'file',
    previewKind: data.startsWith('data:') || data.startsWith('http') || data.startsWith('/') ? 'url-or-data' : 'base64',
    fileData: entry.fileData || null,
  };
}

function collectTeacherDocuments(teacher) {
  const docs = (teacher && teacher.documents) || {};
  const list = [];
  (docs.diplomas || []).forEach((d, i) => {
    const row = serializeTeacherDocEntry(d, i, 'diploma');
    if (row) list.push(row);
  });
  if (docs.diploma) {
    const row = serializeTeacherDocEntry(docs.diploma, 0, 'diploma');
    if (row) list.push(row);
  }
  (docs.certificates || []).forEach((d, i) => {
    const row = serializeTeacherDocEntry(d, i, 'certificate');
    if (row) list.push(row);
  });
  (docs.certifications || []).forEach((d, i) => {
    const row = serializeTeacherDocEntry(d, i, 'certificate');
    if (row) list.push(row);
  });
  (docs.validIds || []).forEach((d, i) => {
    const row = serializeTeacherDocEntry(d, i, 'validId');
    if (row) list.push(row);
  });
  if (docs.validId) {
    const row = serializeTeacherDocEntry(docs.validId, 0, 'validId');
    if (row) list.push(row);
  }
  (docs.nbiClearances || []).forEach((d, i) => {
    const row = serializeTeacherDocEntry(d, i, 'nbi');
    if (row) {
      row.label = 'NBI Clearance';
      row.nbiClearanceStatus = teacher.nbiClearanceStatus || 'none';
      list.push(row);
    }
  });
  return list;
}

// Lightweight index of staff docs (no file payloads)
router.get('/hr-documents', requireHrOrSuper, async (req, res) => {
  try {
    const type = String(req.query.type || 'all').toLowerCase();
    const out = { teachers: [], admins: [] };

    if (type === 'all' || type === 'teacher' || type === 'teachers') {
      const teachers = await Teacher.aggregate([
        {
          $project: {
            username: 1,
            email: 1,
            teacherId: 1,
            firstName: 1,
            lastName: 1,
            nickname: 1,
            status: 1,
            createdAt: 1,
            diplomaArr: { $size: { $ifNull: ['$documents.diplomas', []] } },
            certArr: { $size: { $ifNull: ['$documents.certificates', []] } },
            validArr: { $size: { $ifNull: ['$documents.validIds', []] } },
            nbiArr: { $size: { $ifNull: ['$documents.nbiClearances', []] } },
            nbiClearanceStatus: 1,
            legacyCertArr: { $size: { $ifNull: ['$documents.certifications', []] } },
            hasLegacyDiploma: {
              $cond: [
                {
                  $and: [
                    { $ne: [{ $ifNull: ['$documents.diploma', null] }, null] },
                    { $ne: [{ $ifNull: ['$documents.diploma', ''] }, ''] },
                  ],
                },
                1,
                0,
              ],
            },
            hasLegacyValidId: {
              $cond: [
                {
                  $and: [
                    { $ne: [{ $ifNull: ['$documents.validId', null] }, null] },
                    { $ne: [{ $ifNull: ['$documents.validId', ''] }, ''] },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      ]);
      out.teachers = teachers.map((t) => {
        const diplomas = Number(t.diplomaArr || 0) + Number(t.hasLegacyDiploma || 0);
        const certificates = Number(t.certArr || 0) + Number(t.legacyCertArr || 0);
        const validIds = Number(t.validArr || 0) + Number(t.hasLegacyValidId || 0);
        const nbi = Number(t.nbiArr || 0);
        const displayName =
          [t.firstName, t.lastName].filter(Boolean).join(' ').trim() ||
          t.nickname ||
          t.username ||
          '—';
        return {
          id: String(t._id),
          personType: 'teacher',
          displayName,
          username: t.username || '',
          email: t.email || '',
          teacherId: t.teacherId || '',
          status: t.status || 'active',
          nbiClearanceStatus: t.nbiClearanceStatus || 'none',
          createdAt: t.createdAt || null,
          counts: {
            diplomas,
            certificates,
            validIds,
            nbi,
            total: diplomas + certificates + validIds + nbi,
          },
        };
      });
      out.teachers.sort((a, b) => b.counts.total - a.counts.total || a.displayName.localeCompare(b.displayName));
    }

    if (type === 'all' || type === 'admin' || type === 'admins') {
      const admins = await Admin.find({})
        .select(
          'username email firstName lastName adminRole status createdAt idDocumentPath nbiClearanceDocumentPath nbiClearanceStatus'
        )
        .lean();
      out.admins = admins.map((a) => {
        const hasId = !!(a.idDocumentPath && String(a.idDocumentPath).trim());
        const hasNbi = !!(a.nbiClearanceDocumentPath && String(a.nbiClearanceDocumentPath).trim());
        const displayName =
          [a.firstName, a.lastName].filter(Boolean).join(' ').trim() || a.username || '—';
        return {
          id: String(a._id),
          personType: 'admin',
          displayName,
          username: a.username || '',
          email: a.email || '',
          adminRole: a.adminRole || 'super_admin',
          status: a.status || 'active',
          nbiClearanceStatus: a.nbiClearanceStatus || 'none',
          createdAt: a.createdAt || null,
          counts: {
            idDocument: hasId ? 1 : 0,
            nbi: hasNbi ? 1 : 0,
            total: (hasId ? 1 : 0) + (hasNbi ? 1 : 0),
          },
        };
      });
      out.admins.sort((a, b) => b.counts.total - a.counts.total || a.displayName.localeCompare(b.displayName));
    }

    res.json({ success: true, ...out });
  } catch (err) {
    console.error('GET /hr-documents:', err);
    res.status(500).json({ success: false, error: 'Failed to load staff documents index' });
  }
});

// Full document payloads for one teacher or admin
router.get('/hr-documents/:personType/:personId', requireHrOrSuper, async (req, res) => {
  try {
    const personType = String(req.params.personType || '').toLowerCase();
    const personId = String(req.params.personId || '').trim();
    if (!mongoose.isValidObjectId(personId)) {
      return res.status(400).json({ success: false, error: 'Invalid person id' });
    }

    if (personType === 'teacher') {
      const teacher = await Teacher.findById(personId).select('-password').lean();
      if (!teacher) return res.status(404).json({ success: false, error: 'Teacher not found' });
      const files = collectTeacherDocuments(teacher);
      return res.json({
        success: true,
        personType: 'teacher',
        person: {
          id: String(teacher._id),
          displayName:
            [teacher.firstName, teacher.lastName].filter(Boolean).join(' ').trim() ||
            teacher.nickname ||
            teacher.username ||
            '—',
          username: teacher.username || '',
          email: teacher.email || '',
          teacherId: teacher.teacherId || '',
          status: teacher.status || 'active',
          nbiClearanceStatus: teacher.nbiClearanceStatus || 'none',
        },
        files,
      });
    }

    if (personType === 'admin') {
      const admin = await Admin.findById(personId)
        .select('-password -passwordHash -passwordSetupTokenHash -twoFactorSecret')
        .lean();
      if (!admin) return res.status(404).json({ success: false, error: 'Admin not found' });
      const files = [];
      if (admin.idDocumentPath) {
        const base = path.basename(String(admin.idDocumentPath));
        files.push({
          id: 'admin-id',
          category: 'idDocument',
          label: 'Government ID',
          fileName: base && base.includes('.') ? base : `government-id${path.extname(base) || '.jpg'}`,
          source: 'upload',
          previewKind: 'url',
          url: adminPublicUploadUrl(admin.idDocumentPath),
          storedPath: admin.idDocumentPath,
        });
      }
      if (admin.nbiClearanceDocumentPath) {
        const base = path.basename(String(admin.nbiClearanceDocumentPath));
        files.push({
          id: 'admin-nbi',
          category: 'nbi',
          label: 'NBI Clearance',
          fileName: base && base.includes('.') ? base : `nbi-clearance${path.extname(base) || '.jpg'}`,
          source: 'upload',
          previewKind: 'url',
          url: adminPublicUploadUrl(admin.nbiClearanceDocumentPath),
          storedPath: admin.nbiClearanceDocumentPath,
          nbiClearanceStatus: admin.nbiClearanceStatus || 'none',
        });
      }
      return res.json({
        success: true,
        personType: 'admin',
        person: {
          id: String(admin._id),
          displayName:
            [admin.firstName, admin.lastName].filter(Boolean).join(' ').trim() ||
            admin.username ||
            '—',
          username: admin.username || '',
          email: admin.email || '',
          adminRole: admin.adminRole || 'super_admin',
          status: admin.status || 'active',
          nbiClearanceStatus: admin.nbiClearanceStatus || 'none',
        },
        files,
      });
    }

    return res.status(400).json({ success: false, error: 'personType must be teacher or admin' });
  } catch (err) {
    console.error('GET /hr-documents/:personType/:personId:', err);
    res.status(500).json({ success: false, error: 'Failed to load documents' });
  }
});

router.patch('/hr-documents/:personType/:personId/nbi-status', requireHrOrSuper, async (req, res) => {
  try {
    const personType = String(req.params.personType || '').toLowerCase();
    const personId = String(req.params.personId || '').trim();
    const allowed = ['none', 'pending', 'submitted', 'verified'];
    const next = String(req.body?.nbiClearanceStatus || '').trim();
    if (!mongoose.isValidObjectId(personId)) {
      return res.status(400).json({ success: false, error: 'Invalid person id' });
    }
    if (!allowed.includes(next)) {
      return res.status(400).json({ success: false, error: 'Invalid nbiClearanceStatus' });
    }

    if (personType === 'teacher') {
      const teacher = await Teacher.findByIdAndUpdate(
        personId,
        { $set: { nbiClearanceStatus: next } },
        { new: true }
      ).select('nbiClearanceStatus').lean();
      if (!teacher) return res.status(404).json({ success: false, error: 'Teacher not found' });
      return res.json({ success: true, nbiClearanceStatus: teacher.nbiClearanceStatus || 'none' });
    }

    if (personType === 'admin') {
      const admin = await Admin.findByIdAndUpdate(
        personId,
        { $set: { nbiClearanceStatus: next } },
        { new: true }
      ).select('nbiClearanceStatus').lean();
      if (!admin) return res.status(404).json({ success: false, error: 'Admin not found' });
      return res.json({ success: true, nbiClearanceStatus: admin.nbiClearanceStatus || 'none' });
    }

    return res.status(400).json({ success: false, error: 'personType must be teacher or admin' });
  } catch (err) {
    console.error('PATCH /hr-documents/.../nbi-status:', err);
    res.status(500).json({ success: false, error: 'Failed to update NBI status' });
  }
});

/** Stream a staff document with correct Content-Type (avoids .json downloads / broken previews). */
router.get('/hr-documents/:personType/:personId/file/:fileId', requireHrOrSuper, async (req, res) => {
  try {
    const personType = String(req.params.personType || '').toLowerCase();
    const personId = String(req.params.personId || '').trim();
    const fileId = String(req.params.fileId || '').trim();
    if (!mongoose.isValidObjectId(personId) || !fileId) {
      return res.status(400).json({ success: false, error: 'Invalid request' });
    }

    const mimeFromName = (name) => {
      const n = String(name || '').toLowerCase();
      if (n.endsWith('.pdf')) return 'application/pdf';
      if (n.endsWith('.png')) return 'image/png';
      if (n.endsWith('.jpg') || n.endsWith('.jpeg')) return 'image/jpeg';
      if (n.endsWith('.webp')) return 'image/webp';
      if (n.endsWith('.gif')) return 'image/gif';
      return 'application/octet-stream';
    };

    if (personType === 'admin') {
      const admin = await Admin.findById(personId)
        .select('idDocumentPath nbiClearanceDocumentPath')
        .lean();
      if (!admin) return res.status(404).json({ success: false, error: 'Admin not found' });
      let stored = null;
      let downloadName = 'document';
      if (fileId === 'admin-id') {
        stored = admin.idDocumentPath;
        downloadName = path.basename(String(stored || 'government-id.jpg'));
      } else if (fileId === 'admin-nbi') {
        stored = admin.nbiClearanceDocumentPath;
        downloadName = path.basename(String(stored || 'nbi-clearance.jpg'));
      } else {
        return res.status(404).json({ success: false, error: 'File not found' });
      }
      if (!stored) return res.status(404).json({ success: false, error: 'File not found' });
      const uploadsRoot = path.resolve(path.join(__dirname, '../uploads'));
      const abs = path.resolve(uploadsRoot, String(stored).replace(/^[/\\]+/, '').replace(/\\/g, '/'));
      const relToRoot = path.relative(uploadsRoot, abs);
      if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot) || !require('fs').existsSync(abs)) {
        return res.status(404).json({ success: false, error: 'File missing on server' });
      }
      res.setHeader('Content-Type', mimeFromName(downloadName));
      res.setHeader('Content-Disposition', `inline; filename="${downloadName.replace(/"/g, '')}"`);
      return res.sendFile(abs);
    }

    if (personType === 'teacher') {
      const teacher = await Teacher.findById(personId).select('documents').lean();
      if (!teacher) return res.status(404).json({ success: false, error: 'Teacher not found' });
      const files = collectTeacherDocuments(teacher);
      const file = files.find((f) => f.id === fileId);
      if (!file || !file.fileData) {
        return res.status(404).json({ success: false, error: 'File not found' });
      }
      let raw = String(file.fileData);
      let mime = mimeFromName(file.fileName);
      if (raw.startsWith('data:')) {
        const m = raw.match(/^data:([^;]+);base64,([\s\S]+)$/);
        if (!m) return res.status(400).json({ success: false, error: 'Invalid file data' });
        mime = m[1] || mime;
        raw = m[2];
      } else if (raw.startsWith('http') || raw.startsWith('/')) {
        return res.redirect(raw);
      }
      const buf = Buffer.from(raw, 'base64');
      const downloadName = (file.fileName && String(file.fileName).includes('.'))
        ? file.fileName
        : `document.${mime.includes('pdf') ? 'pdf' : mime.includes('png') ? 'png' : 'jpg'}`;
      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Disposition', `inline; filename="${String(downloadName).replace(/"/g, '')}"`);
      return res.send(buf);
    }

    return res.status(400).json({ success: false, error: 'Invalid person type' });
  } catch (err) {
    console.error('GET /hr-documents/.../file:', err);
    res.status(500).json({ success: false, error: 'Failed to open file' });
  }
});

// GET specific user by ID
router.get('/user/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const { type } = req.query;
    
    let user;
    switch (type) {
      case 'teacher':
        user = await Teacher.findById(userId).select('-password');
        break;
      case 'student':
        user = await Student.findById(userId).select('-password');
        break;
      case 'admin':
        user = await Admin.findById(userId).select('-password -passwordHash');
        break;
      case 'affiliate':
        user = await require('./models/Affiliate').findById(userId).select(
          'name email phone username referralSlug status notes christianValuesBackground createdAt'
        );
        break;
      default:
        return res.status(400).json({ error: 'Invalid user type' });
    }
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (type === 'teacher') {
      return res.json(effectivePayoutFields(user));
    }

    if (type === 'affiliate') {
      const { enrollLinkForSlug } = require('./utils/affiliateReferralSlug');
      const plain = user.toObject();
      plain.enrollLink = enrollLinkForSlug(plain.referralSlug, 'https://remoedph.com');
      return res.json(plain);
    }

    res.json(user);
  } catch (err) {
    console.error('Error fetching user:', err);
    res.status(500).json({ error: 'Failed to fetch user' });
  }
});

// POST create new user
router.post('/user', async (req, res) => {
  try {
    console.log('=== TEACHER REGISTRATION ATTEMPT ===');
    console.log('Request body:', req.body);
    
    const {
      userType: rawUserType,
      username,
      email,
      password,
      firstName,
      lastName,
      rate,
      payoutTierBase: bodyPayoutTierBase,
      payoutCred1: bodyPayoutCred1,
      payoutCred2: bodyPayoutCred2,
      payoutCred3: bodyPayoutCred3,
      studentFirstName,
      studentLastName,
      adminRole: requestedAdminRole,
    } = req.body;

    const userType = String(rawUserType || '')
      .trim()
      .toLowerCase();

    if (!userType) {
      return res.status(400).json({ error: 'User type is required' });
    }
    if (userType === 'teacher' && !String(email || '').trim()) {
      return res.status(400).json({ error: 'Email is required for teachers' });
    }
    if (userType === 'student' && (!username || !email || !password)) {
      return res.status(400).json({ error: 'Username, email and password are required for students' });
    }
    if (userType === 'admin' && !username) {
      return res.status(400).json({ error: 'Username is required for admins' });
    }
    if (userType === 'affiliate') {
      if (!username || !email || !password || !String(req.body.name || '').trim()) {
        return res.status(400).json({ error: 'Name, username, email, and password are required for affiliates' });
      }
      if (String(password).trim().length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters' });
      }
    }

    // Check if email already exists
    let existingUser;
    switch (userType) {
      case 'teacher':
        existingUser = await Teacher.findOne({ email });
        break;
      case 'student':
        existingUser = await Student.findOne({ $or: [{ username }, { email }] });
        break;
      case 'admin': {
        const orAdmin = [{ username: String(username).trim() }];
        if (email && String(email).trim()) {
          const emailEsc = String(email).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          orAdmin.push({ email: new RegExp(`^${emailEsc}$`, 'i') });
        }
        existingUser = await Admin.findOne({ $or: orAdmin });
        break;
      }
      case 'affiliate': {
        const Affiliate = require('./models/Affiliate');
        const emailEsc = String(email || '').trim().toLowerCase();
        const uname = String(username || '').trim().toLowerCase();
        const orAffiliate = [{ username: uname }];
        if (emailEsc) orAffiliate.push({ email: emailEsc });
        existingUser = await Affiliate.findOne({ $or: orAffiliate });
        break;
      }
      default:
        return res.status(400).json({ error: 'Invalid user type' });
    }

    if (existingUser) {
      return res.status(400).json({ error: 'Username or email already exists' });
    }

    let newUser;
    let generatedUsername;
    let generatedPassword;
    let hashedPassword;
    let setupTokenPlain = null;
    
    switch (userType) {
      case 'teacher': {
        console.log('Creating teacher account...');
        console.log('Email:', email);
        console.log('FirstName:', firstName);
        console.log('LastName:', lastName);
        console.log('Rate:', rate);
        
        // teacherId stays the email so bookings keep the same teacher. The login username is the first name.
        const teacherEmail = String(email || '').trim().toLowerCase();
        generatedUsername = await availablePortalUsername(Teacher, { firstName, email: teacherEmail });
        console.log('Teacher login username:', generatedUsername);
        generatedPassword = generateStrongPassword();
        // Do not log passwords (even temporary ones)
        hashedPassword = await bcrypt.hash(generatedPassword, 10);
        console.log('Password hashed successfully');
        
        // Validate generated username
        if (!generatedUsername || generatedUsername.trim() === '') {
          throw new Error('Failed to generate valid username');
        }

        const teacherId = teacherEmail;
        console.log('Teacher teacherId (email):', teacherId);

        // Check if username already exists
        const existingUsername = await Teacher.findOne({ username: generatedUsername });
        if (existingUsername) {
          throw new Error(`Username ${generatedUsername} already exists`);
        }

        const existingTeacherId = await Teacher.findOne({ teacherId: teacherId });
        if (existingTeacherId) {
          throw new Error(
            `TeacherId ${teacherId} already exists (legacy id collision). Retry or pick another account.`
          );
        }
        
        let nt = 200;
        let nc1 = false;
        let nc2 = false;
        let nc3 = false;
        const pbCreate =
          bodyPayoutTierBase != null && bodyPayoutTierBase !== ''
            ? parseInt(bodyPayoutTierBase, 10)
            : null;
        if (pbCreate === 83) {
          nt = 200;
        } else if (pbCreate === 180 || pbCreate === 330) {
          nt = 200;
        } else if (pbCreate != null && PAYOUT_TIER_VALUES.includes(pbCreate)) {
          nt = pbCreate;
          nc1 = !!bodyPayoutCred1;
          nc2 = !!bodyPayoutCred2;
          nc3 = !!bodyPayoutCred3;
        } else if (rate != null && PAYOUT_TIER_VALUES.includes(Number(rate))) {
          nt = Number(rate);
        } else if (rate != null && Number(rate) > 0) {
          const d = derivePayoutFromHourlyRate25(Number(rate));
          nt = d.payoutTierBase;
          nc1 = d.payoutCred1;
          nc2 = d.payoutCred2;
          nc3 = d.payoutCred3;
        }
        const initialHourly25 = computeRatePer25Min(nt, nc1, nc2, nc3);
        newUser = new Teacher({
          teacherId: teacherId,
          username: generatedUsername,
          email: teacherEmail,
          password: hashedPassword,
          firstName: firstName || '',
          lastName: lastName || '',
          payoutTierBase: nt,
          payoutCred1: nc1,
          payoutCred2: nc2,
          payoutCred3: nc3,
          hourlyRate: initialHourly25,
          hasGeneratedPassword: true, // Set flag to force password change
        });
        console.log('Teacher object created:', {
          teacherId: newUser.teacherId,
          username: newUser.username,
          email: newUser.email,
          firstName: newUser.firstName,
          lastName: newUser.lastName,
          hourlyRate: newUser.hourlyRate
        });
        break;
      }
      case 'student':
        hashedPassword = await bcrypt.hash(password, 10);
        newUser = new Student({
          username: await availablePortalUsername(Student, { firstName: studentFirstName, email }),
          email,
          password: hashedPassword,
          firstName: studentFirstName || '',
          lastName: studentLastName || ''
        });
        break;
      case 'admin': {
        const creatorKey = String(req.user.username || req.user.email || '').trim();
        let creator = null;
        if (creatorKey) {
          if (creatorKey.includes('@')) {
            const esc = creatorKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            creator = await Admin.findOne({
              $or: [{ username: creatorKey }, { email: new RegExp(`^${esc}$`, 'i') }],
            }).lean();
          } else {
            creator = await Admin.findOne({ username: creatorKey }).lean();
          }
        }
        if (!creator || (creator.adminRole || 'super_admin') !== 'super_admin') {
          return res.status(403).json({ error: 'Only Super-Admin can create admin accounts.' });
        }
        const roleNorm = String(requestedAdminRole || '')
          .trim()
          .toLowerCase();
        let assignedRole = 'admin_hr';
        try {
          const { seedAdminRbac } = require('./services/adminRbac');
          const AdminRole = require('./models/AdminRole');
          await seedAdminRbac().catch(() => {});
          const roleDoc = await AdminRole.findOne({ slug: roleNorm }).lean();
          if (roleDoc) assignedRole = roleDoc.slug;
          else if (['super_admin', 'admin_hr', 'admin_accounting', 'admin_qa', 'admin_marketing'].includes(roleNorm)) {
            assignedRole = roleNorm;
          }
        } catch (roleErr) {
          if (['super_admin', 'admin_hr', 'admin_accounting', 'admin_qa', 'admin_marketing'].includes(roleNorm)) {
            assignedRole = roleNorm;
          }
        }

        const hasPassword = password && String(password).trim().length > 0;
        if (hasPassword) {
          hashedPassword = await bcrypt.hash(String(password).trim(), 12);
          const adminEmail = email && String(email).trim() ? String(email).trim().toLowerCase() : '';
          const adminLogin = await availablePortalUsername(Admin, { firstName, email: adminEmail });
          newUser = new Admin({
            username: adminLogin || String(username).trim(),
            email: adminEmail || null,
            adminRole: assignedRole,
            passwordHash: hashedPassword,
            mustSetPassword: false,
          });
        } else {
          setupTokenPlain = crypto.randomBytes(32).toString('hex');
          const tokenHash = await bcrypt.hash(setupTokenPlain, 10);
          // Omit password/passwordHash so schema defaults apply; explicit null has caused save issues on some stacks.
          const adminEmail = email && String(email).trim() ? String(email).trim().toLowerCase() : '';
          const adminLogin = await availablePortalUsername(Admin, { firstName, email: adminEmail });
          newUser = new Admin({
            username: adminLogin || String(username).trim(),
            email: adminEmail || null,
            adminRole: assignedRole,
            mustSetPassword: true,
            passwordSetupTokenHash: tokenHash,
            passwordSetupExpires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          });
        }
        break;
      }
      case 'affiliate': {
        const Affiliate = require('./models/Affiliate');
        const { allocateAffiliateReferralSlug } = require('./utils/affiliateReferralSlug');
        const referralSlug = await allocateAffiliateReferralSlug();
        hashedPassword = await bcrypt.hash(String(password).trim(), 12);
        const requestedStatus = String(req.body.status || 'pending').trim().toLowerCase();
        const affiliateName = String(req.body.name || '').trim();
        const affiliateEmail = String(email).trim().toLowerCase();
        newUser = new Affiliate({
          name: affiliateName,
          email: affiliateEmail,
          phone: String(req.body.phone || '').trim(),
          username: await availablePortalUsername(Affiliate, { name: affiliateName, email: affiliateEmail }),
          passwordHash: hashedPassword,
          referralSlug,
          notes: String(req.body.notes || '').trim(),
          christianValuesBackground: req.body.christianValuesBackground !== false && req.body.christianValuesBackground !== 'false',
          status: ['pending', 'active', 'inactive', 'suspended'].includes(requestedStatus) ? requestedStatus : 'pending',
        });
        break;
      }
      default:
        return res.status(400).json({ error: 'Invalid user type' });
    }

    if (!newUser) {
      return res.status(400).json({ error: 'Could not build user record' });
    }

    // Validate user data before saving
    if (!newUser.username || newUser.username.trim() === '') {
      throw new Error('Username cannot be null or empty');
    }
    
    console.log('Attempting to save teacher to database...');
    try {
      await newUser.save();
      console.log('Teacher saved successfully to database');
    } catch (saveError) {
      console.error('Error saving teacher to database:', saveError);
      if (saveError.code === 11000) {
        // Duplicate key error
        if (saveError.keyPattern && saveError.keyPattern.username) {
          throw new Error(`Username ${newUser.username} already exists`);
        } else if (saveError.keyPattern && saveError.keyPattern.teacherId) {
          throw new Error(`TeacherId ${newUser.teacherId} already exists`);
        } else if (saveError.keyPattern && saveError.keyPattern.email) {
          throw new Error(`Email ${newUser.email} already exists`);
        } else if (saveError.keyPattern && saveError.keyPattern.referralCode) {
          throw new Error('Duplicate referral code — contact support to fix admin records.');
        } else if (saveError.keyPattern && saveError.keyPattern.employeeId) {
          throw new Error('Duplicate employee ID on admin record.');
        } else {
          throw new Error('Duplicate key error: ' + JSON.stringify(saveError.keyPattern));
        }
      }
      throw saveError;
    }
    
    // Send welcome email for teachers
    if (userType === 'teacher') {
      try {
        const emailResult = await sendTeacherRegistrationEmail(
          email,
          generatedUsername,
          generatedPassword,
          firstName || '',
          lastName || ''
        );
        
        if (emailResult.success) {
          res.json({
            success: true,
            message: `Teacher created successfully. Welcome email sent to ${email}`,
            user: { 
              ...newUser.toObject(), 
              password: undefined,
              generatedUsername,
              generatedPassword 
            }
          });
        } else if (emailResult.fallback) {
          // Email not configured - return credentials in response
          res.json({
            success: true,
            message: `Teacher created successfully. Email service not configured.`,
            user: { 
              ...newUser.toObject(), 
              password: undefined 
            },
            credentials: {
              username: generatedUsername,
              password: generatedPassword
            }
          });
        } else {
          // Email failed but user was created
          res.json({
            success: true,
            message: `Teacher created successfully but email sending failed.`,
            user: { 
              ...newUser.toObject(), 
              password: undefined 
            },
            credentials: {
              username: generatedUsername,
              password: generatedPassword
            },
            emailError: emailResult.error
          });
        }
      } catch (emailError) {
        console.error('Email error:', emailError);
        // If email fails, still return success with credentials
        res.json({
          success: true,
          message: `Teacher created successfully but email sending failed.`,
          user: { 
            ...newUser.toObject(), 
            password: undefined 
          },
          credentials: {
            username: generatedUsername,
            password: generatedPassword
          },
          emailError: emailError.message
        });
      }
    } else {
      let baseUser;
      try {
        baseUser = newUser.toObject ? newUser.toObject({ versionKey: false }) : { ...newUser };
      } catch (toObjErr) {
        console.error('toObject failed for new user:', toObjErr);
        baseUser = {
          _id: newUser._id,
          username: newUser.username,
          email: newUser.email,
          adminRole: newUser.adminRole,
          userType,
        };
      }
      delete baseUser.password;
      delete baseUser.passwordHash;
      delete baseUser.passwordSetupTokenHash;
      const payload = {
        success: true,
        message:
          userType === 'admin' && setupTokenPlain
            ? 'Admin created. Share the setup token with the user (valid 7 days). They must set a password before login.'
            : `${userType} created successfully`,
        user: baseUser,
      };
      if (userType === 'admin' && setupTokenPlain) {
        payload.setupToken = setupTokenPlain;
      }
      res.json(payload);
    }
  } catch (err) {
      console.error('Error creating user:', err);
      console.error('Error stack:', err.stack);
      const msg = err && err.message ? String(err.message) : '';
      if (err && (err.name === 'ValidationError' || err.name === 'CastError')) {
        return res.status(400).json({
          error:
            err.name === 'CastError'
              ? err.message || 'Invalid data'
              : Object.values(err.errors || {})
                  .map((e) => e.message)
                  .join('; ') || 'Validation failed',
        });
      }
      if (
        msg &&
        (/already exists/i.test(msg) ||
          /duplicate key/i.test(msg) ||
          /cannot be null or empty/i.test(msg) ||
          /^Username /i.test(msg) ||
          /^Email /i.test(msg) ||
          /^TeacherId /i.test(msg))
      ) {
        return res.status(400).json({ error: msg });
      }
      res.status(500).json({ error: 'Failed to create user', detail: msg || undefined });
    }
});

// PUT update user
router.put('/user/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const {
      userType,
      username,
      email,
      password,
      firstName,
      lastName,
      rate,
      studentFirstName,
      studentLastName,
      adminRole: bodyAdminRolePut,
      payoutTierBase,
      payoutCred1,
      payoutCred2,
      payoutCred3,
      name,
      phone,
      notes,
      status,
      christianValuesBackground,
    } = req.body;

    if (!userType) {
      return res.status(400).json({ error: 'User type is required' });
    }

    let user;
    switch (userType) {
      case 'teacher':
        user = await Teacher.findById(userId);
        break;
      case 'student':
        user = await Student.findById(userId);
        break;
      case 'admin':
        user = await Admin.findById(userId);
        break;
      case 'affiliate':
        user = await require('./models/Affiliate').findById(userId);
        break;
      default:
        return res.status(400).json({ error: 'Invalid user type' });
    }

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (userType === 'admin') {
      const actor = await Admin.findOne({ username: String(req.user.username).trim() }).lean();
      if (!actor || (actor.adminRole || 'super_admin') !== 'super_admin') {
        return res.status(403).json({ error: 'Only Super-Admin can edit admin accounts.' });
      }
    }

    // Update fields. Admin username stays the password login; email is the Google address.
    // Teachers sign in with email. Do not write a separate username, and do not rewrite Teacher.teacherId.
    if (username && userType !== 'teacher' && userType !== 'affiliate') user.username = username;
    if (userType === 'admin' && email !== undefined) {
      const nextEmail = String(email || '').trim().toLowerCase();
      if (nextEmail) {
        const esc = nextEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const clash = await Admin.findOne({
          _id: { $ne: user._id },
          $or: [{ email: new RegExp(`^${esc}$`, 'i') }, { username: new RegExp(`^${esc}$`, 'i') }],
        }).select('_id').lean();
        if (clash) {
          return res.status(400).json({ error: 'That Google email is already used by another admin.' });
        }
      }
      user.email = nextEmail || null;
    } else if (email !== undefined && userType !== 'affiliate') {
      user.email = email || null;
    }
    if (password) {
      if (userType === 'affiliate' && String(password).trim().length < 8) {
        return res.status(400).json({ error: 'Password must be at least 8 characters' });
      }
      const h = await bcrypt.hash(password, 12);
      if (userType === 'admin' || userType === 'affiliate') {
        user.passwordHash = h;
        user.password = undefined;
      } else {
        user.password = h;
      }
    }
    
    // Update type-specific fields
    if (userType === 'teacher') {
      if (firstName !== undefined) user.firstName = firstName;
      if (lastName !== undefined) user.lastName = lastName;
      const tbRaw = payoutTierBase != null ? parseInt(payoutTierBase, 10) : null;
      const tb = tbRaw === 180 || tbRaw === 330 ? 200 : tbRaw;
      if (tb != null && PAYOUT_TIER_VALUES.includes(tb)) {
        user.payoutTierBase = tb;
        user.payoutCred1 = !!payoutCred1;
        user.payoutCred2 = !!payoutCred2;
        user.payoutCred3 = !!payoutCred3;
        user.hourlyRate = computeRatePer25Min(tb, user.payoutCred1, user.payoutCred2, user.payoutCred3);
      } else if (rate) {
        user.hourlyRate = rate;
      }
    } else if (userType === 'student') {
      if (studentFirstName) user.firstName = studentFirstName;
      if (studentLastName) user.lastName = studentLastName;
    } else if (userType === 'affiliate') {
      const Affiliate = require('./models/Affiliate');
      if (name !== undefined) {
        const nextName = String(name || '').trim();
        if (!nextName) return res.status(400).json({ error: 'Name is required' });
        user.name = nextName;
      }
      if (phone !== undefined) user.phone = String(phone || '').trim();
      if (username) {
        const nextUser = String(username).trim().toLowerCase();
        const clash = await Affiliate.findOne({ _id: { $ne: user._id }, username: nextUser }).select('_id').lean();
        if (clash) return res.status(400).json({ error: 'Username already in use' });
        user.username = nextUser;
      }
      if (email !== undefined) {
        const nextEmail = String(email || '').trim().toLowerCase();
        if (nextEmail) {
          const clash = await Affiliate.findOne({ _id: { $ne: user._id }, email: nextEmail }).select('_id').lean();
          if (clash) return res.status(400).json({ error: 'That email is already used by another affiliate.' });
        }
        user.email = nextEmail || null;
      }
      if (notes !== undefined) user.notes = String(notes || '').trim();
      if (status !== undefined) {
        const nextStatus = String(status || '').trim().toLowerCase();
        if (['pending', 'active', 'inactive', 'suspended'].includes(nextStatus)) user.status = nextStatus;
      }
      if (christianValuesBackground !== undefined) {
        user.christianValuesBackground = christianValuesBackground === true || christianValuesBackground === 'true' || christianValuesBackground === 'on';
      }
    } else if (userType === 'admin' && bodyAdminRolePut) {
      const roleNorm = String(bodyAdminRolePut).trim().toLowerCase();
      try {
        const { seedAdminRbac } = require('./services/adminRbac');
        const AdminRole = require('./models/AdminRole');
        await seedAdminRbac().catch(() => {});
        const roleDoc = await AdminRole.findOne({ slug: roleNorm }).lean();
        if (roleDoc) {
          user.adminRole = roleDoc.slug;
        } else if (['super_admin', 'admin_hr', 'admin_accounting', 'admin_qa', 'admin_marketing'].includes(roleNorm)) {
          user.adminRole = roleNorm;
        }
      } catch (e) {
        if (['super_admin', 'admin_hr', 'admin_accounting', 'admin_qa', 'admin_marketing'].includes(roleNorm)) {
          user.adminRole = roleNorm;
        }
      }
    }

    await user.save();

    let out = { ...user.toObject(), password: undefined, passwordHash: undefined };
    delete out.passwordSetupTokenHash;
    if (userType === 'teacher') {
      out = effectivePayoutFields(out);
    }
    res.json({
      success: true,
      message: `${userType} updated successfully`,
      user: out,
    });
  } catch (err) {
    console.error('Error updating user:', err);
    res.status(500).json({ error: 'Failed to update user' });
  }
});

// PUT suspend user
router.put('/user/:userId/suspend', async (req, res) => {
  try {
    const { userId } = req.params;
    const { type } = req.query;
    
    let user;
    switch (type) {
      case 'teacher':
        user = await Teacher.findById(userId);
        break;
      case 'student':
        user = await Student.findById(userId);
        break;
      case 'admin':
        user = await Admin.findById(userId);
        break;
      case 'affiliate':
        user = await require('./models/Affiliate').findById(userId);
        break;
      default:
        return res.status(400).json({ error: 'Invalid user type' });
    }
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    // Set status to suspended
    user.status = 'suspended';
    await user.save();
    
    res.json({
      success: true,
      message: `${type} suspended successfully`
    });
  } catch (err) {
    console.error('Error suspending user:', err);
    res.status(500).json({ error: 'Failed to suspend user' });
  }
});

// PUT unsuspend user
router.put('/user/:userId/unsuspend', async (req, res) => {
  try {
    const { userId } = req.params;
    const { type } = req.query;
    
    let user;
    switch (type) {
      case 'teacher':
        user = await Teacher.findById(userId);
        break;
      case 'student':
        user = await Student.findById(userId);
        break;
      case 'admin':
        user = await Admin.findById(userId);
        break;
      case 'affiliate':
        user = await require('./models/Affiliate').findById(userId);
        break;
      default:
        return res.status(400).json({ error: 'Invalid user type' });
    }
    
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    // Set status to active
    user.status = 'active';
    await user.save();
    
    res.json({
      success: true,
      message: `${type} unsuspended successfully`
    });
  } catch (err) {
    console.error('Error unsuspending user:', err);
    res.status(500).json({ error: 'Failed to unsuspend user' });
  }
});

// POST migrate user statuses (run once to add status field to existing users)
router.post('/migrate-user-statuses', async (req, res) => {
  try {
    console.log('Starting user status migration...');
    
    // Update all teachers
    const teacherResult = await Teacher.updateMany(
      { status: { $exists: false } },
      { $set: { status: 'active' } }
    );
    console.log(`Updated ${teacherResult.modifiedCount} teachers`);
    
    // Update all students
    const studentResult = await Student.updateMany(
      { status: { $exists: false } },
      { $set: { status: 'active' } }
    );
    console.log(`Updated ${studentResult.modifiedCount} students`);
    
    // Update all admins
    const adminResult = await Admin.updateMany(
      { status: { $exists: false } },
      { $set: { status: 'active' } }
    );
    console.log(`Updated ${adminResult.modifiedCount} admins`);
    
    res.json({
      success: true,
      message: 'User status migration completed',
      teachersUpdated: teacherResult.modifiedCount,
      studentsUpdated: studentResult.modifiedCount,
      adminsUpdated: adminResult.modifiedCount
    });
  } catch (err) {
    console.error('Error migrating user statuses:', err);
    res.status(500).json({ error: 'Failed to migrate user statuses' });
  }
});

/**
 * Resolve a managed user without loading large embedded blobs (teacher diplomas, etc.).
 * Accepts Mongo _id, teacherId, username, or email.
 */
async function findManagedUserForDelete(type, userId) {
  const id = String(userId || '').trim();
  if (!id) return null;
  const Model = type === 'teacher' ? Teacher : type === 'student' ? Student : type === 'affiliate' ? require('./models/Affiliate') : Admin;
  const projection = '_id username email teacherId adminRole';
  if (mongoose.isValidObjectId(id)) {
    const byId = await Model.findById(id).select(projection);
    if (byId) return byId;
  }
  const or = [{ username: id }, { email: id }];
  if (type === 'teacher') or.push({ teacherId: id });
  return Model.findOne({ $or: or }).select(projection);
}

async function deleteAdminManagedUser(req, res) {
  try {
    const { userId } = req.params;
    const type = String((req.query && req.query.type) || (req.body && req.body.type) || '')
      .trim()
      .toLowerCase();

    if (!['teacher', 'student', 'admin', 'affiliate'].includes(type)) {
      return res.status(400).json({ error: 'Invalid user type' });
    }

    const doc = await findManagedUserForDelete(type, userId);
    if (!doc) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (type === 'admin' && req.user) {
      const actorId = req.user.adminId != null ? String(req.user.adminId) : '';
      const actorName = String(req.user.username || '').trim().toLowerCase();
      const sameId = actorId && String(doc._id) === actorId;
      const sameName =
        actorName && String(doc.username || '').trim().toLowerCase() === actorName;
      if (sameId || sameName) {
        return res.status(400).json({ error: 'You cannot delete your own admin account.' });
      }
      if (String(doc.adminRole || '') === 'super_admin') {
        const remaining = await Admin.countDocuments({
          _id: { $ne: doc._id },
          adminRole: 'super_admin',
          status: { $ne: 'suspended' },
        });
        if (remaining < 1) {
          return res.status(400).json({ error: 'Cannot delete the last Super-Admin account.' });
        }
      }
    }

    const Model = type === 'teacher' ? Teacher : type === 'student' ? Student : type === 'affiliate' ? require('./models/Affiliate') : Admin;
    // deleteOne avoids loading multi-MB base64 document blobs that make findByIdAndDelete 500.
    const result = await Model.deleteOne({ _id: doc._id });
    if (!result || !result.deletedCount) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      success: true,
      message: `${type} deleted successfully`,
    });
  } catch (err) {
    console.error('Error deleting user:', err);
    const detail = err && err.message ? String(err.message) : '';
    res.status(500).json({
      error: 'Failed to delete user',
      detail: detail || undefined,
    });
  }
}

router.delete('/user/:userId', deleteAdminManagedUser);
// POST alias: some reverse proxies / tunnels block DELETE
router.post('/user/:userId/delete', deleteAdminManagedUser);

// ===== TIME LOG REQUESTS ENDPOINTS =====
// Admin JWT. Lists unread teacher time-edit notifications. Identity is not taken from the query.

function timeLogEditParts(message) {
  const text = String(message || '');
  const logId = text.split(' ')[0] || '';
  const date = text.split('for ')[1]?.split(':')[0] || '';
  const reason = text.split(': ').slice(1).join(': ') || 'No reason provided';
  return { logId: logId.trim(), date: date.trim(), reason: reason.trim() };
}

/** "05:53:21 PM" or "17:53" → "17:53" for <input type="time">. */
function clockDisplayToHtmlTime(raw) {
  const s = String(raw || '').trim();
  const twelve = s.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)$/i);
  if (twelve) {
    let h = Number(twelve[1]);
    const ap = twelve[3].toUpperCase();
    if (ap === 'PM' && h < 12) h += 12;
    if (ap === 'AM' && h === 12) h = 0;
    return String(h).padStart(2, '0') + ':' + twelve[2];
  }
  const twentyFour = s.match(/^(\d{1,2}):(\d{2})/);
  if (!twentyFour) return '';
  const h = Math.min(23, Math.max(0, Number(twentyFour[1])));
  return String(h).padStart(2, '0') + ':' + twentyFour[2];
}

// GET time log requests
router.get('/time-log-requests', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const notifications = await Notification.find({
      type: 'time_edit',
      read: false
    }).sort({ createdAt: -1 }).lean();

    const logIds = notifications
      .map((n) => timeLogEditParts(n.message).logId)
      .filter((id) => mongoose.Types.ObjectId.isValid(id));
    const logs = logIds.length
      ? await TimeLog.find({ _id: { $in: logIds } }).select('clockIn clockOut totalHours date teacherId status').lean()
      : [];
    const logById = new Map(logs.map((row) => [String(row._id), row]));

    const requests = notifications.map((notification) => {
      const parts = timeLogEditParts(notification.message);
      const log = logById.get(parts.logId);
      const teacherId = notification.teacherId && typeof notification.teacherId === 'object'
        ? (notification.teacherId.username || notification.teacherId.firstName || 'Unknown')
        : (notification.teacherId || 'Unknown');
      return {
        _id: notification._id,
        teacherId,
        logId: parts.logId || 'N/A',
        date: (log && log.date) || parts.date || 'N/A',
        reason: parts.reason,
        status: 'pending',
        createdAt: notification.createdAt,
        clockIn: log && log.clockIn ? log.clockIn.time : '',
        clockOut: log && log.clockOut ? log.clockOut.time : '',
        clockInValue: clockDisplayToHtmlTime(log && log.clockIn ? log.clockIn.time : ''),
        clockOutValue: clockDisplayToHtmlTime(log && log.clockOut ? log.clockOut.time : ''),
        totalHours: log ? log.totalHours || 0 : 0,
        logStatus: log ? log.status : ''
      };
    });

    res.json(requests);
  } catch (err) {
    console.error('Error fetching time log requests:', err);
    res.status(500).json({ error: 'Failed to fetch time log requests' });
  }
});

// POST review time log request
router.post('/review-time-log-request', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const requestId = String(req.body.requestId || '').trim();
    const status = String(req.body.status || '').trim();
    const timeIn = String(req.body.timeIn || '').trim();
    const timeOut = String(req.body.timeOut || '').trim();
    
    if (!requestId || !mongoose.Types.ObjectId.isValid(requestId) || !status) {
      return res.status(400).json({ 
        success: false, 
        error: 'Request ID and status are required' 
      });
    }
    
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Status must be either "approved" or "rejected"' 
      });
    }
    
    // Find the notification and mark it as read
    const notification = await Notification.findById(requestId);
    
    if (!notification) {
      return res.status(404).json({ 
        success: false, 
        error: 'Time log request not found' 
      });
    }
    
    if (notification.type !== 'time_edit') {
      return res.status(400).json({ 
        success: false, 
        error: 'Invalid request type' 
      });
    }
    
    if (status === 'approved') {
      if (!timeIn || !timeOut) {
        return res.status(400).json({
          success: false,
          error: 'Set both Time In and Time Out before approving.'
        });
      }
      const parts = timeLogEditParts(notification.message);
      let logId = parts.logId;
      let date = parts.date;
      if (!mongoose.Types.ObjectId.isValid(logId) && date) {
        const byDate = await TimeLog.findOne({
          teacherId: notification.teacherId,
          date: date
        });
        logId = byDate ? String(byDate._id) : '';
      }
      if (!mongoose.Types.ObjectId.isValid(logId)) {
        return res.status(404).json({ success: false, error: 'Time log for this request was not found.' });
      }
      const timeLog = await TimeLog.findById(logId);
      if (!timeLog || String(timeLog.teacherId) !== String(notification.teacherId)) {
        return res.status(404).json({ success: false, error: 'Time log for this request was not found.' });
      }
      date = timeLog.date || date;
      const clockInTs = phDateTimeFromYmdAndHm(date, timeIn);
      let clockOutTs = phDateTimeFromYmdAndHm(date, timeOut);
      if (!clockInTs || !clockOutTs) {
        return res.status(400).json({ success: false, error: 'Use a valid Time In and Time Out.' });
      }
      if (clockOutTs.getTime() <= clockInTs.getTime()) {
        clockOutTs = new Date(clockOutTs.getTime() + 24 * 60 * 60 * 1000);
      }
      const diffHours = (clockOutTs.getTime() - clockInTs.getTime()) / (1000 * 60 * 60);
      timeLog.clockIn = { time: formatPhTime12FromDate(clockInTs), timestamp: clockInTs };
      timeLog.clockOut = { time: formatPhTime12FromDate(clockOutTs), timestamp: clockOutTs };
      timeLog.totalHours = Math.max(0, Math.round(diffHours * 100) / 100);
      timeLog.status = 'clocked-out';
      const editNote = `Approved by admin ${req.user.username || ''} at ${getPhilippineTimeStringAdmin()}`;
      timeLog.notes = [timeLog.notes, editNote].filter(Boolean).join('\n').slice(0, 2000);
      await timeLog.save();
    }
    
    // Mark notification as read
    notification.read = true;
    await notification.save();
    
    // Create a response notification for the teacher
    const responseMessage = status === 'approved' 
      ? `Your time log edit request has been approved. Time updated to: ${timeIn} - ${timeOut}`
      : 'Your time log edit request has been rejected. Please contact admin for more information.';
    
    await Notification.create({
      teacherId: notification.teacherId,
      type: 'time_edit_response',
      message: responseMessage,
      read: false
    });
    
    res.json({
      success: true,
      message: `Time log edit request ${status} successfully`
    });
  } catch (err) {
    console.error('Error reviewing time log request:', err);
    res.status(500).json({ error: 'Failed to review time log request' });
  }
});

// Payment History Management Endpoints

// GET teachers for payment-history filter dropdown (object shape — do not reuse /teachers-list; that route is the flat array for User Management).
router.get('/teachers-filter-list', async (req, res) => {
  try {
    const teachers = await Teacher.find({})
      .select('email username firstName lastName')
      .lean();

    const teachersList = teachers.map((teacher) => ({
      email: teacher.email,
      username: teacher.username,
      name: `${teacher.firstName || ''} ${teacher.lastName || ''}`.trim() || teacher.username,
    }));

    res.json({
      success: true,
      teachers: teachersList,
    });
  } catch (error) {
    console.error('❌ Error getting teachers filter list:', error);
    res.status(500).json({
      success: false,
      message:
        process.env.NODE_ENV === 'production'
          ? 'Error retrieving teachers list'
          : String(error && error.message ? error.message : 'Error retrieving teachers list'),
    });
  }
});

// GET payment history with filters (aggregation — avoids loading every teacher document)
router.get('/payment-history', async (req, res) => {
  try {
    const teacherEmail = req.query.teacherEmail ? String(req.query.teacherEmail).trim() : '';
    const status = req.query.status ? String(req.query.status).trim() : '';

    const preMatch = { paymentHistory: { $exists: true, $ne: [] } };
    if (teacherEmail) preMatch.email = teacherEmail;

    const pipeline = [{ $match: preMatch }, { $unwind: '$paymentHistory' }];
    if (status) {
      pipeline.push({ $match: { 'paymentHistory.status': status } });
    }
    pipeline.push(
      {
        $project: {
          _id: '$paymentHistory._id',
          teacherId: '$_id',
          teacherEmail: '$email',
          teacherUsername: '$username',
          teacherName: {
            $let: {
              vars: {
                full: {
                  $trim: {
                    input: {
                      $concat: [{ $ifNull: ['$firstName', ''] }, ' ', { $ifNull: ['$lastName', ''] }],
                    },
                  },
                },
              },
              in: { $cond: [{ $eq: ['$$full', ''] }, { $ifNull: ['$username', ''] }, '$$full'] },
            },
          },
          period: '$paymentHistory.period',
          duration: '$paymentHistory.duration',
          issueDate: '$paymentHistory.issueDate',
          amount: '$paymentHistory.amount',
          status: '$paymentHistory.status',
          payoutReference: '$paymentHistory.payoutReference',
          withdrawalRequestedAt: '$paymentHistory.withdrawalRequestedAt',
          completedAt: '$paymentHistory.completedAt',
          disbursedAt: '$paymentHistory.disbursedAt',
        },
      },
      { $sort: { issueDate: -1 } }
    );

    const allPayments = await Teacher.aggregate(pipeline);

    res.json({
      success: true,
      payments: allPayments,
    });
  } catch (error) {
    console.error('❌ Error getting payment history:', error);
    res.status(500).json({
      success: false,
      message:
        process.env.NODE_ENV === 'production'
          ? 'Error retrieving payment history'
          : String(error && error.message ? error.message : 'Error retrieving payment history'),
    });
  }
});

// GET specific payment record
router.get('/payment/:paymentId', async (req, res) => {
  try {
    const { paymentId } = req.params;
    
    // Find the payment in any teacher's payment history
    const teachers = await Teacher.find({ 'paymentHistory._id': paymentId });
    
    if (teachers.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Payment record not found'
      });
    }
    
    const teacher = teachers[0];
    const payment = teacher.paymentHistory.id(paymentId);
    
    if (!payment) {
      return res.status(404).json({
        success: false,
        message: 'Payment record not found'
      });
    }
    
    res.json({
      success: true,
      payment: {
        _id: payment._id,
        teacherId: teacher._id,
        teacherEmail: teacher.email,
        teacherName: `${teacher.firstName || ''} ${teacher.lastName || ''}`.trim() || teacher.username,
        period: payment.period,
        duration: payment.duration,
        issueDate: payment.issueDate,
        amount: payment.amount,
        status: payment.status
      }
    });
  } catch (error) {
    console.error('Error getting payment record:', error);
    res.status(500).json({
      success: false,
      message: 'Error retrieving payment record'
    });
  }
});

// PUT update payment record
router.put('/payment/:paymentId', async (req, res) => {
  try {
    const { paymentId } = req.params;
    const { amount } = req.body;
    
    if (typeof amount !== 'number' || amount < 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid amount value'
      });
    }
    
    // Find the teacher with this payment
    const teacher = await Teacher.findOne({ 'paymentHistory._id': paymentId });
    
    if (!teacher) {
      return res.status(404).json({
        success: false,
        message: 'Payment record not found'
      });
    }
    
    // Update the payment amount
    const payment = teacher.paymentHistory.id(paymentId);
    payment.amount = amount;
    
    await teacher.save();
    
    res.json({
      success: true,
      message: 'Payment updated successfully',
      payment: {
        _id: payment._id,
        amount: payment.amount
      }
    });
  } catch (error) {
    console.error('Error updating payment:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating payment record'
    });
  }
});

// DELETE payment record
async function deleteAdminPaymentRecord(req, res) {
  try {
    const { paymentId } = req.params;
    if (!paymentId) {
      return res.status(400).json({ success: false, message: 'Payment id is required' });
    }

    const result = await Teacher.updateOne(
      { 'paymentHistory._id': mongoose.isValidObjectId(paymentId) ? paymentId : String(paymentId) },
      { $pull: { paymentHistory: { _id: mongoose.isValidObjectId(paymentId) ? paymentId : String(paymentId) } } }
    );

    if (!result || !result.modifiedCount) {
      return res.status(404).json({
        success: false,
        message: 'Payment record not found',
      });
    }

    res.json({
      success: true,
      message: 'Payment record deleted successfully',
    });
  } catch (error) {
    console.error('Error deleting payment:', error);
    res.status(500).json({
      success: false,
      message: error && error.message ? String(error.message) : 'Error deleting payment record',
    });
  }
}

router.delete('/payment/:paymentId', deleteAdminPaymentRecord);
router.post('/payment/:paymentId/delete', deleteAdminPaymentRecord);

// GET export payment history as CSV
router.get('/payment-history/export', async (req, res) => {
  try {
    const { teacherEmail, status } = req.query;
    
    // Build filter object
    const filter = {};
    
    if (teacherEmail) {
      const teacher = await Teacher.findOne({ email: teacherEmail });
      if (teacher) {
        filter.teacherId = teacher._id;
      }
    }
    
    if (status) {
      filter.status = status;
    }
    
    // Get all teachers' payment history
    const teachers = await Teacher.find({}).populate('paymentHistory');
    
    let allPayments = [];
    
    teachers.forEach(teacher => {
      if (teacher.paymentHistory && teacher.paymentHistory.length > 0) {
        const teacherPayments = teacher.paymentHistory.map(payment => ({
          teacherEmail: teacher.email,
          teacherName: `${teacher.firstName || ''} ${teacher.lastName || ''}`.trim() || teacher.username,
          period: payment.period || payment.duration || 'N/A',
          issueDate: payment.issueDate ? new Date(payment.issueDate).toLocaleDateString('en-US') : 'N/A',
          amount: payment.amount || 0,
          status: payment.status || 'N/A'
        }));
        
        allPayments = allPayments.concat(teacherPayments);
      }
    });
    
    // Apply filters
    if (teacherEmail) {
      allPayments = allPayments.filter(payment => payment.teacherEmail === teacherEmail);
    }
    
    if (status) {
      allPayments = allPayments.filter(payment => payment.status === status);
    }
    
    // Sort by issue date (newest first)
    allPayments.sort((a, b) => new Date(b.issueDate) - new Date(a.issueDate));
    
    // Create CSV content
    const csvHeader = 'Teacher Email,Teacher Name,Period,Issue Date,Amount,Status\n';
    const csvRows = allPayments.map(payment => 
      `"${payment.teacherEmail}","${payment.teacherName}","${payment.period}","${payment.issueDate}","${payment.amount.toFixed(2)}","${payment.status}"`
    ).join('\n');
    
    const csvContent = csvHeader + csvRows;
    
    // Set response headers for CSV download
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="payment_history_${new Date().toISOString().split('T')[0]}.csv"`);
    
    res.send(csvContent);
  } catch (error) {
    console.error('Error exporting payment history:', error);
    res.status(500).json({
      success: false,
      message: 'Error exporting payment history'
    });
  }
});

// GET all issue reports
router.get('/issue-reports', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { status, teacherId, page = 1, limit = 10 } = req.query;
    
    // Build filter object
    const filter = {};
    if (status) filter.status = status;
    if (teacherId) filter.teacherId = teacherId;
    
    // Calculate pagination
    const skip = (parseInt(page) - 1) * parseInt(limit);
    
    // Get issue reports with pagination
    const issueReports = await IssueReport.find(filter)
      .sort({ submittedAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .populate('bookingId', 'date time studentName')
      .populate('teacherId', 'firstName lastName username email')
      .populate('studentId', 'firstName lastName username email');
    
    // Get total count for pagination
    const totalCount = await IssueReport.countDocuments(filter);
    
    res.json({
      success: true,
      issueReports,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalCount / parseInt(limit)),
        totalCount,
        hasNextPage: skip + issueReports.length < totalCount,
        hasPrevPage: parseInt(page) > 1
      }
    });
  } catch (error) {
    console.error('Error fetching issue reports:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching issue reports'
    });
  }
});

// GET single issue report by ID
router.get('/issue-reports/:id', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    
    const issueReport = await IssueReport.findById(id)
      .populate('bookingId', 'date time studentName')
      .populate('teacherId', 'firstName lastName username email')
      .populate('studentId', 'firstName lastName username email');
    
    if (!issueReport) {
      return res.status(404).json({
        success: false,
        message: 'Issue report not found'
      });
    }
    
    res.json({
      success: true,
      issueReport
    });
  } catch (error) {
    console.error('Error fetching issue report:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching issue report'
    });
  }
});

// PUT update issue report status
router.put('/issue-reports/:id/status', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { id } = req.params;
    const { status, adminResponse } = req.body;
    
    if (!status || !['pending', 'reviewed', 'resolved', 'dismissed'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid status value'
      });
    }
    
    const issueReport = await IssueReport.findById(id);
    if (!issueReport) {
      return res.status(404).json({
        success: false,
        message: 'Issue report not found'
      });
    }
    
    // Update status and admin response
    issueReport.status = status;
    if (adminResponse) {
      issueReport.adminResponse = adminResponse;
    }
    issueReport.reviewedAt = new Date();
    issueReport.reviewedBy = req.user.username || 'admin';
    
    await issueReport.save();
    
    // Create notification for teacher
    const notificationMessage = `Your issue report has been ${status}. ${adminResponse ? 'Admin response: ' + adminResponse : ''}`;
    await createNotification(issueReport.teacherId, 'issue-report-update', notificationMessage);
    
    res.json({
      success: true,
      message: 'Issue report status updated successfully',
      issueReport
    });
  } catch (error) {
    console.error('Error updating issue report status:', error);
    res.status(500).json({
      success: false,
      message: 'Error updating issue report status'
    });
  }
});

// GET issue report statistics
router.get('/issue-reports/stats', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const totalReports = await IssueReport.countDocuments();
    const pendingReports = await IssueReport.countDocuments({ status: 'pending' });
    const resolvedReports = await IssueReport.countDocuments({ status: 'resolved' });
    const dismissedReports = await IssueReport.countDocuments({ status: 'dismissed' });
    
    // Get issue type distribution
    const issueTypeStats = await IssueReport.aggregate([
      {
        $group: {
          _id: '$issueType',
          count: { $sum: 1 }
        }
      },
      {
        $sort: { count: -1 }
      }
    ]);
    
    res.json({
      success: true,
      stats: {
        total: totalReports,
        pending: pendingReports,
        resolved: resolvedReports,
        dismissed: dismissedReports,
        issueTypes: issueTypeStats
      }
    });
  } catch (error) {
    console.error('Error fetching issue report statistics:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching issue report statistics'
    });
  }
});

// ===== NEW ISSUE MANAGEMENT ENDPOINTS =====

// Test endpoint to check if issues exist (no auth required for testing)
router.get('/issues-test', async (req, res) => {
  try {
    const totalIssues = await IssueReport.countDocuments();
    const sampleIssues = await IssueReport.find().limit(5);
    
    res.json({
      success: true,
      totalIssues,
      sampleIssues: sampleIssues.map(issue => ({
        id: issue._id,
        issueType: issue.issueType,
        status: issue.status,
        submittedAt: issue.submittedAt
      }))
    });
  } catch (error) {
    console.error('Error in test endpoint:', error);
    res.status(500).json({
      success: false,
      message: 'Error in test endpoint'
    });
  }
});

// GET all issues with filters
router.get('/issues', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { status, validityStatus, issueType, date, from, to } = req.query;

    // Build filter object
    const filter = {};
    if (status) filter.status = status;
    if (validityStatus) filter.validityStatus = validityStatus;
    if (issueType) filter.issueType = issueType;
    // from/to are explicit UTC instants — lets the client ask for a local (e.g. Manila) day
    const fromDate = from ? new Date(String(from)) : null;
    const toDate = to ? new Date(String(to)) : null;
    if (fromDate && !Number.isNaN(fromDate.getTime()) && toDate && !Number.isNaN(toDate.getTime())) {
      filter.submittedAt = { $gte: fromDate, $lte: toDate };
    } else if (date) {
      const startDate = new Date(date);
      const endDate = new Date(date);
      endDate.setDate(endDate.getDate() + 1);
      filter.submittedAt = { $gte: startDate, $lt: endDate };
    }
    
    const issues = await IssueReport.find(filter)
      .sort({ submittedAt: -1 })
      .populate('teacherId', 'firstName lastName')
      .populate('studentId', 'firstName lastName');

    const issuesOut = issues.map((doc) => {
      const o = doc.toObject ? doc.toObject() : doc;
      o.screenshotPath = normalizeIssueScreenshotUrl(o.screenshotPath);
      return o;
    });

    res.json({
      success: true,
      issues: issuesOut,
    });
  } catch (error) {
    console.error('Error fetching issues:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching issues'
    });
  }
});

async function notifyStudentToRescheduleFromQa(issue, extraMessage) {
  try {
    const { notifyStudent, resolveStudentUsername } = require('./services/notifyService');
    const { sendRawEmail } = require('./emailService');
    const booking = issue.bookingId
      ? await Booking.findById(issue.bookingId).select('studentId date time').lean()
      : null;
    const canonical =
      (await resolveStudentUsername(booking && booking.studentId)) ||
      (await resolveStudentUsername(issue.studentId)) ||
      String(issue.studentId || '').trim();
    if (!canonical) return;
    if (canonical !== String(issue.studentId || '').trim()) {
      issue.studentId = canonical;
      await issue.save();
    }
    const when =
      booking && booking.date
        ? ` (${booking.date}${booking.time ? ' at ' + booking.time : ''})`
        : '';
    const notificationMessage =
      extraMessage ||
      `Please reschedule your class${when}. QA reviewed an issue on this session. Open Book a Class to pick a new slot.`;
    await notifyStudent(canonical, 'reschedule-available', notificationMessage, {
      bookingId: String(issue.bookingId || ''),
      actionUrl: '/student-book.html',
      importance: 'actionable',
    });
    try {
      const stu = await Student.findOne({
        $or: [{ username: canonical }, { email: canonical }],
      })
        .select('email firstName lastName username')
        .lean();
      const to = stu && stu.email ? String(stu.email).trim() : '';
      if (to) {
        const greet = (stu.firstName || stu.username || 'there').trim();
        await sendRawEmail(
          to,
          'Please reschedule your RemoEd class',
          `<p>Hi ${greet},</p><p>${notificationMessage}</p><p><a href="https://remoedph.com/student-book.html">Book a new class</a></p><p>— RemoEdPH</p>`,
          `Hi ${greet},\n\n${notificationMessage}\n\nBook a new class: https://remoedph.com/student-book.html\n\n— RemoEdPH`
        );
      }
    } catch (emErr) {
      console.warn('Student reschedule email failed:', emErr.message);
    }
  } catch (snErr) {
    console.warn('Student reschedule-available notify failed:', snErr.message);
  }
}

// POST review issue
router.post('/issues/review', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { issueId, validityStatus, adminReviewNotes, canReschedule } = req.body;
    
    if (!issueId || !validityStatus) {
      return res.status(400).json({
        success: false,
        message: 'Missing required fields'
      });
    }
    
    const issue = await IssueReport.findById(issueId);
    if (!issue) {
      return res.status(404).json({
        success: false,
        message: 'Issue not found'
      });
    }
    
    // Update issue with review
    issue.validityStatus = validityStatus;
    issue.adminReviewNotes = adminReviewNotes;
    issue.status = 'reviewed';
    issue.reviewedBy = req.user.username || 'admin';
    issue.reviewedAt = new Date();
    
    // Student may reschedule when QA checks Allow Reschedule (any issue type)
    if (canReschedule) {
      issue.canReschedule = true;
      if (!issue.rescheduleDeadline) {
        const { rescheduleDeadlineOneMonth } = require('./utils/emergencyExcuse');
        issue.rescheduleDeadline = rescheduleDeadlineOneMonth();
      }
    }
    
    await issue.save();
    
    if (issue.canReschedule) {
      await notifyStudentToRescheduleFromQa(
        issue,
        `Your class issue has been reviewed by QA. Please reschedule this class within one month.`
      );
    }
    
    // Create notification for teacher
    const teacherNotification = `Your issue report has been reviewed. Status: ${validityStatus}. ${adminReviewNotes ? 'Notes: ' + adminReviewNotes : ''}`;
    await createNotification(issue.teacherId, 'issue-reviewed', teacherNotification);
    
    res.json({
      success: true,
      message: 'Issue reviewed successfully',
      issue: issue
    });
  } catch (error) {
    console.error('Error reviewing issue:', error);
    res.status(500).json({
      success: false,
      message: 'Error reviewing issue'
    });
  }
});

// POST mark issue as resolved
router.post('/issues/resolve', verifyAdminApiAuth, requireAdmin, optionalEmergencyProof, async (req, res) => {
  try {
    const { issueId, resolutionType, teacherFaultReason, resolveNotes, otherIssueReason } = req.body;
    
    if (!issueId) {
      return res.status(400).json({
        success: false,
        message: 'Issue ID is required'
      });
    }
    
    if (!resolutionType) {
      return res.status(400).json({
        success: false,
        message: 'Resolution type is required'
      });
    }
    
    const issue = await IssueReport.findById(issueId);
    if (!issue) {
      return res.status(404).json({
        success: false,
        message: 'Issue not found'
      });
    }
    
    // Update issue with resolution details
    issue.status = 'resolved';
    issue.resolvedAt = new Date();
    issue.resolvedBy = req.user.username || 'admin';
    issue.resolutionType = resolutionType;
    issue.resolveNotes = resolveNotes;
    
    // Set payment impact based on resolution type
    if (resolutionType === 'system-issue') {
      issue.teacherPaymentImpact = 'partial_payment_100';
      issue.studentPaymentImpact = 'reschedule_available';
      issue.canReschedule = true;
    } else if (resolutionType === 'teacher-fault') {
      issue.teacherPaymentImpact = 'partial_payment_20';
      issue.studentPaymentImpact = 'reschedule_available';
      issue.canReschedule = true;
      issue.teacherFaultReason = teacherFaultReason;
    } else if (resolutionType === 'student-issue') {
      issue.teacherPaymentImpact = 'partial_payment_100';
      issue.studentPaymentImpact = 'normal';
    } else if (resolutionType === 'other-issue') {
      const { isEmergencyReason, emergencyReasonLabel, rescheduleDeadlineOneMonth } = require('./utils/emergencyExcuse');
      const reasonId = String(otherIssueReason || '').trim();
      if (!isEmergencyReason(reasonId)) {
        return res.status(400).json({
          success: false,
          message: 'Choose a reason: natural disaster, calamity, electricity maintenance, scheduled outage, accident, death, or emergency.',
        });
      }
      const uploadedProof = req.file ? '/uploads/issue-screenshots/' + req.file.filename : '';
      const proof = uploadedProof || issue.proofPath || issue.screenshotPath || '';
      if (!proof) {
        return res.status(400).json({
          success: false,
          message: 'Upload proof for this reason. It is not valid without proof, and the penalty is not waived.',
        });
      }
      issue.otherIssueReason = reasonId;
      issue.proofPath = proof;
      issue.penaltyWaived = true;
      issue.validityStatus = 'valid';
      issue.teacherPaymentImpact = 'partial_payment_100';
      issue.studentPaymentImpact = 'reschedule_available';
      issue.canReschedule = true;
      issue.rescheduleDeadline = rescheduleDeadlineOneMonth();
      issue.teacherFaultReason = emergencyReasonLabel(reasonId);
      await Booking.updateOne({ _id: issue.bookingId }, { $set: { penaltyWaived: true } });
    } else {
      return res.status(400).json({ success: false, message: 'Unknown resolution type' });
    }

    if (issue.canReschedule && !issue.rescheduleDeadline) {
      const { rescheduleDeadlineOneMonth } = require('./utils/emergencyExcuse');
      issue.rescheduleDeadline = rescheduleDeadlineOneMonth();
    }
    
    await issue.save();
    
    // Mark the associated booking as completed when issue is resolved
    try {
      const booking = await Booking.findById(issue.bookingId);
      if (booking && booking.status !== 'completed') {
        booking.status = 'completed';
        booking.finishedAt = new Date();
        
        // Set attendance.classCompleted to true for service fee calculation
        if (!booking.attendance) {
          booking.attendance = {};
        }
        booking.attendance.classCompleted = true;
        const useTransactions =
          String(process.env.USE_TRANSACTIONS || '').toLowerCase() !== 'false';

        function isTransactionUnsupportedError(error) {
          const msg = String(error && (error.message || error)).toLowerCase();
          return (
            msg.includes('transaction numbers are only allowed') ||
            msg.includes('replica set') ||
            msg.includes('mongos') ||
            msg.includes('does not support transactions')
          );
        }

        if (useTransactions) {
          const session = await mongoose.startSession();
          try {
            await session.withTransaction(async () => {
              booking.$session(session);
              await consumeReservedCreditForBooking(booking, 'Class finished', {
                session,
                actorType: 'admin',
                actorId: String(req.user?.adminId || req.user?.username || ''),
              });
              await booking.save({ session });
            });
          } catch (txnErr) {
            if (isTransactionUnsupportedError(txnErr)) {
              await consumeReservedCreditForBooking(booking, 'Class finished', {
                actorType: 'admin',
                actorId: String(req.user?.adminId || req.user?.username || ''),
              });
              await booking.save();
            } else {
              throw txnErr;
            }
          } finally {
            session.endSession();
          }
        } else {
          await consumeReservedCreditForBooking(booking, 'Class finished', {
            actorType: 'admin',
            actorId: String(req.user?.adminId || req.user?.username || ''),
          });
          await booking.save();
        }
        console.log(`✅ Marked booking ${issue.bookingId} as completed due to resolved issue`);
      }
    } catch (bookingError) {
      console.error('⚠️ Error updating booking status after issue resolution:', bookingError);
      // Don't fail the issue resolution if booking update fails
    }
    
    // Create notification for teacher with resolution details
    let notificationMessage = `Your issue report has been marked as resolved.`;
    
    if (resolutionType === 'system-issue') {
      notificationMessage += ` You will receive 100% of the class rate. Student can reschedule.`;
    } else if (resolutionType === 'teacher-fault') {
      notificationMessage += ` You will receive 20% of the class rate due to: ${teacherFaultReason}`;
    } else if (resolutionType === 'student-issue') {
      notificationMessage += ` You will receive 100% of the class rate.`;
    } else if (resolutionType === 'other-issue') {
      notificationMessage += ` Emergency reason accepted with proof. The penalty is waived and you receive 100% of the class rate. The student can reschedule within one month.`;
    }
    
    await createNotification(issue.teacherId, 'issue-resolved', notificationMessage);

    if (issue.canReschedule || issue.studentPaymentImpact === 'reschedule_available') {
      await notifyStudentToRescheduleFromQa(
        issue,
        `QA resolved an issue on your class. Please reschedule within one month. Open Book a Class to choose a new time.`
      );
    }
    
    res.json({
      success: true,
      message: 'Issue marked as resolved successfully',
      issue: issue
    });
  } catch (error) {
    console.error('Error resolving issue:', error);
    res.status(500).json({
      success: false,
      message: 'Error resolving issue'
    });
  }
});

// POST dismiss issue
router.post('/issues/dismiss', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { issueId } = req.body;
    
    const issue = await IssueReport.findById(issueId);
    if (!issue) {
      return res.status(404).json({
        success: false,
        message: 'Issue not found'
      });
    }
    
    issue.status = 'dismissed';
    issue.reviewedBy = req.user.username || 'admin';
    issue.reviewedAt = new Date();
    
    await issue.save();
    
    // Create notification
    const notificationMessage = `Your issue report has been dismissed.`;
    await createNotification(issue.teacherId, 'issue-dismissed', notificationMessage);
    
    res.json({
      success: true,
      message: 'Issue dismissed'
    });
  } catch (error) {
    console.error('Error dismissing issue:', error);
    res.status(500).json({
      success: false,
      message: 'Error dismissing issue'
    });
  }
});

// GET all teacher assessments (for admin review)
router.get('/teacher-assessments', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  console.log('📊 Admin accessing teacher assessments endpoint');
  try {
    const { status, teacherId } = req.query;
    console.log('Query params:', { status, teacherId });
    
    // Build query
    const query = {};
    if (teacherId) {
      query.teacherId = teacherId;
    }
    
    // Find teachers with assessment tests
    const teachers = await Teacher.find(query)
      .select('teacherId username firstName lastName fullname email assessmentTests')
      .sort({ 'assessmentTests.completedAt': -1 });
    
    // Filter by status if provided
    let filteredTeachers = teachers;
    if (status === 'completed') {
      filteredTeachers = teachers.filter(t => t.assessmentTests && t.assessmentTests.completed);
    } else if (status === 'pending') {
      filteredTeachers = teachers.filter(t => 
        t.assessmentTests && 
        !t.assessmentTests.completed &&
        (t.assessmentTests.listening || t.assessmentTests.typing || t.assessmentTests.reading || t.assessmentTests.pronunciation || t.assessmentTests.grammar || t.assessmentTests.vocabulary)
      );
    }
    
    // Format response
    const assessments = filteredTeachers.map(teacher => ({
      teacherId: teacher.teacherId,
      name: teacher.fullname || `${teacher.firstName || ''} ${teacher.lastName || ''}`.trim() || teacher.username || 'Unknown',
      email: teacher.email || '',
      username: teacher.username || '',
      completed: teacher.assessmentTests?.completed || false,
      completedAt: teacher.assessmentTests?.completedAt || null,
      tests: {
        listening: {
          completed: !!(teacher.assessmentTests?.listening?.audioRecording || teacher.assessmentTests?.listening?.completedAt),
          completedAt: teacher.assessmentTests?.listening?.completedAt || null
        },
        typing: {
          completed: !!(teacher.assessmentTests?.typing?.wpm !== null && teacher.assessmentTests?.typing?.wpm !== undefined || teacher.assessmentTests?.typing?.completedAt),
          wpm: teacher.assessmentTests?.typing?.wpm || null,
          accuracy: teacher.assessmentTests?.typing?.accuracy || null,
          completedAt: teacher.assessmentTests?.typing?.completedAt || null
        },
        reading: {
          completed: !!(teacher.assessmentTests?.reading?.audioRecording || teacher.assessmentTests?.reading?.completedAt),
          completedAt: teacher.assessmentTests?.reading?.completedAt || null
        },
        pronunciation: {
          completed: !!(teacher.assessmentTests?.pronunciation?.words?.length > 0 || teacher.assessmentTests?.pronunciation?.audioRecording || teacher.assessmentTests?.pronunciation?.completedAt),
          wordsCount: teacher.assessmentTests?.pronunciation?.words?.length || 0,
          completedAt: teacher.assessmentTests?.pronunciation?.completedAt || null
        },
        grammar: {
          completed: !!(teacher.assessmentTests?.grammar?.score !== null && teacher.assessmentTests?.grammar?.score !== undefined || teacher.assessmentTests?.grammar?.completedAt),
          score: teacher.assessmentTests?.grammar?.score || null,
          total: teacher.assessmentTests?.grammar?.total || null,
          completedAt: teacher.assessmentTests?.grammar?.completedAt || null
        },
        vocabulary: {
          completed: !!(teacher.assessmentTests?.vocabulary?.score !== null && teacher.assessmentTests?.vocabulary?.score !== undefined || teacher.assessmentTests?.vocabulary?.completedAt),
          score: teacher.assessmentTests?.vocabulary?.score || null,
          total: teacher.assessmentTests?.vocabulary?.total || null,
          completedAt: teacher.assessmentTests?.vocabulary?.completedAt || null
        }
      }
    }));
    
    res.json({
      success: true,
      assessments: assessments,
      total: assessments.length
    });
  } catch (error) {
    console.error('Error fetching teacher assessments:', error);
    res.status(500).json({
      error:
        process.env.NODE_ENV === 'production'
          ? 'Server error'
          : String(error && error.message ? error.message : 'Server error'),
    });
  }
});

// GET specific teacher's assessment details (for admin review)
router.get('/teacher-assessments/:teacherId', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { teacherId } = req.params;
    
    const teacher = await Teacher.findOne({ teacherId })
      .select('teacherId username firstName lastName fullname email assessmentTests teachingAbilities teachingPersonality skillAssessments');
    
    if (!teacher) {
      return res.status(404).json({ error: 'Teacher not found' });
    }
    
    if (!teacher.assessmentTests) {
      return res.json({
        success: true,
        completed: false,
        message: 'No assessment tests found for this teacher'
      });
    }
    
    res.json({
      success: true,
      teacher: {
        teacherId: teacher.teacherId,
        name: teacher.fullname || `${teacher.firstName || ''} ${teacher.lastName || ''}`.trim() || teacher.username || 'Unknown',
        email: teacher.email || '',
        username: teacher.username || '',
        teachingAbilities: teacher.teachingAbilities || null,
        teachingPersonality: teacher.teachingPersonality || null
      },
      completed: teacher.assessmentTests.completed || false,
      completedAt: teacher.assessmentTests.completedAt || null,
      tests: {
        listening: teacher.assessmentTests.listening || null,
        typing: teacher.assessmentTests.typing || null,
        reading: teacher.assessmentTests.reading || null,
        pronunciation: teacher.assessmentTests.pronunciation || null,
        grammar: teacher.assessmentTests.grammar || null,
        vocabulary: teacher.assessmentTests.vocabulary || null,
        personality: teacher.assessmentTests.personality || null
      },
      skillAssessments: teacher.skillAssessments || []
    });
  } catch (error) {
    console.error('Error fetching teacher assessment details:', error);
    res.status(500).json({
      error:
        process.env.NODE_ENV === 'production'
          ? 'Server error'
          : String(error && error.message ? error.message : 'Server error'),
    });
  }
});

// Allow retake: reset assessment tests so teacher can resubmit
router.post('/teacher-assessments/:teacherId/retake', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { teacherId } = req.params;
    const teacher = await Teacher.findOne({ teacherId });
    if (!teacher) {
      return res.status(404).json({ error: 'Teacher not found' });
    }

    teacher.assessmentTests = {
      completed: false,
      completedAt: null,
      listening: {},
      typing: {},
      reading: {},
      pronunciation: {},
      grammar: {},
      vocabulary: {},
      personality: {}
    };

    await teacher.save();

    await createNotification(
      teacherId,
      'assessment-retake',
      'Your assessment has been reset. Please retake the tests.'
    );

    res.json({
      success: true,
      message: 'Assessment reset. Teacher can retake the tests.'
    });
  } catch (error) {
    console.error('Error enabling retake:', error);
    res.status(500).json({
      error:
        process.env.NODE_ENV === 'production'
          ? 'Server error'
          : String(error && error.message ? error.message : 'Server error'),
    });
  }
});

// Recompute/backfill grammar & vocabulary scores for existing assessments
router.post('/teacher-assessments/:teacherId/recompute-scores', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { teacherId } = req.params;
    const teacher = await Teacher.findOne({ teacherId });
    if (!teacher) {
      return res.status(404).json({ error: 'Teacher not found' });
    }

    if (!teacher.assessmentTests) {
      return res.status(400).json({ error: 'Assessment tests not found' });
    }

    const grammarCorrectIndices = [1, 1, 1, 2, 1];
    const vocabularyCorrectIndices = [1, 0, 1, 1, 0];
    const computeScoreFromAnswers = (answers, correctIndices) => {
      if (!answers) return null;
      const values = Array.isArray(answers) ? answers : Object.values(answers);
      if (!values.length) return null;
      let score = 0;
      values.forEach((val, idx) => {
        if (Number(val) === Number(correctIndices[idx])) {
          score += 1;
        }
      });
      return score;
    };

    const updated = { grammar: false, vocabulary: false, personality: false };

    if (teacher.assessmentTests.grammar) {
      if (!teacher.assessmentTests.grammar.total) {
        const answers = teacher.assessmentTests.grammar.answers;
        const inferredTotal = Array.isArray(answers) ? answers.length : Object.keys(answers || {}).length;
        if (inferredTotal) {
          teacher.assessmentTests.grammar.total = inferredTotal;
          updated.grammar = true;
        }
      }
      const computedScore = computeScoreFromAnswers(teacher.assessmentTests.grammar.answers, grammarCorrectIndices);
      if (computedScore !== null && computedScore !== undefined) {
        teacher.assessmentTests.grammar.score = computedScore;
        updated.grammar = true;
      }
      if (teacher.assessmentTests.grammar.score !== null && teacher.assessmentTests.grammar.score !== undefined) {
        if (!teacher.assessmentTests.grammar.completedAt) {
          teacher.assessmentTests.grammar.completedAt = new Date();
          updated.grammar = true;
        }
      }
    }

    if (teacher.assessmentTests.vocabulary) {
      if (!teacher.assessmentTests.vocabulary.total) {
        const answers = teacher.assessmentTests.vocabulary.answers;
        const inferredTotal = Array.isArray(answers) ? answers.length : Object.keys(answers || {}).length;
        if (inferredTotal) {
          teacher.assessmentTests.vocabulary.total = inferredTotal;
          updated.vocabulary = true;
        }
      }
      const computedScore = computeScoreFromAnswers(teacher.assessmentTests.vocabulary.answers, vocabularyCorrectIndices);
      if (computedScore !== null && computedScore !== undefined) {
        teacher.assessmentTests.vocabulary.score = computedScore;
        updated.vocabulary = true;
      }
      if (teacher.assessmentTests.vocabulary.score !== null && teacher.assessmentTests.vocabulary.score !== undefined) {
        if (!teacher.assessmentTests.vocabulary.completedAt) {
          teacher.assessmentTests.vocabulary.completedAt = new Date();
          updated.vocabulary = true;
        }
      }
    }

    if (teacher.assessmentTests.personality && teacher.assessmentTests.personality.answers) {
      const { scorePersonalityAnswers } = require('./config/personalityAssessmentRubric');
      const answers = teacher.assessmentTests.personality.answers || {};
      const scored = scorePersonalityAnswers(answers);

      if (scored.total > 0) {
        teacher.assessmentTests.personality.total = scored.total;
        teacher.assessmentTests.personality.score = scored.score;
        teacher.assessmentTests.personality.percent = Math.round((scored.score / scored.total) * 100);
        teacher.assessmentTests.personality.categoryScores = scored.categoryScores;
        updated.personality = true;
      }

      if (!teacher.assessmentTests.personality.completedAt && scored.total > 0) {
        teacher.assessmentTests.personality.completedAt = new Date();
        updated.personality = true;
      }
    }

    if (updated.grammar || updated.vocabulary || updated.personality) {
      await teacher.save();
    }

    res.json({
      success: true,
      message: 'Recompute complete.',
      updated
    });
  } catch (error) {
    console.error('Error recomputing scores:', error);
    res.status(500).json({
      error:
        process.env.NODE_ENV === 'production'
          ? 'Server error'
          : String(error && error.message ? error.message : 'Server error'),
    });
  }
});

// Assess teacher skills (Admin/Trainer endpoint)
router.post('/assess-teacher/:teacherId', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { teacherId } = req.params;
    const { skills, personality, notes, totals } = req.body; // skills: { speaking, reading, writing, pronunciation, grammar, vocabulary, listening }
    
    const teacher = await Teacher.findOne({ teacherId });
    if (!teacher) {
      return res.status(404).json({ error: 'Teacher not found' });
    }
    
    // Determine assessor role (admin or trainer)
    const isAdmin = req.user.isAdmin === true || req.user.role === 'admin' || req.user.username === 'admin';
    const assessorRole = isAdmin ? 'Admin' : 'Trainer';
    
    // Create new assessment entry
    const newAssessment = {
      assessmentDate: new Date(),
      assessedBy: assessorRole, // Store role instead of user ID
      skills: {
        listening: skills?.listening !== undefined ? String(skills.listening) : null,
        reading: skills?.reading !== undefined ? String(skills.reading) : null,
        speaking: skills?.speaking !== undefined ? String(skills.speaking) : null,
        writing: skills?.writing !== undefined ? String(skills.writing) : null,
        pronunciation: skills?.pronunciation !== undefined ? String(skills.pronunciation) : null,
        grammar: skills?.grammar !== undefined ? String(skills.grammar) : null,
        vocabulary: skills?.vocabulary !== undefined ? String(skills.vocabulary) : null
      },
      personality: {
        interpersonal: personality?.interpersonal !== undefined ? String(personality.interpersonal) : null,
        professionalism: personality?.professionalism !== undefined ? String(personality.professionalism) : null,
        cultural: personality?.cultural !== undefined ? String(personality.cultural) : null,
        technology: personality?.technology !== undefined ? String(personality.technology) : null,
        engagement: personality?.engagement !== undefined ? String(personality.engagement) : null
      },
      notes: notes || '',
      totals: totals || null
    };
    
    // Add to assessment history
    if (!teacher.skillAssessments) {
      teacher.skillAssessments = [];
    }
    teacher.skillAssessments.push(newAssessment);
    
    // Update current teaching abilities levels
    if (!teacher.teachingAbilities) {
      teacher.teachingAbilities = {
        listening: { description: '', level: null },
        reading: { description: '', level: null },
        speaking: { description: '', level: null },
        writing: { description: '', level: null },
        pronunciation: { description: '', level: null },
        grammar: { description: '', level: null },
        vocabulary: { description: '', level: null }
      };
    }

    if (!teacher.teachingPersonality) {
      teacher.teachingPersonality = {
        interpersonal: { description: '', level: null },
        professionalism: { description: '', level: null },
        cultural: { description: '', level: null },
        technology: { description: '', level: null },
        engagement: { description: '', level: null }
      };
    }
    
    if (skills?.listening !== undefined) {
      teacher.teachingAbilities.listening.level = String(skills.listening);
    }
    if (skills?.reading !== undefined) {
      teacher.teachingAbilities.reading.level = String(skills.reading);
    }
    if (skills?.speaking !== undefined) {
      teacher.teachingAbilities.speaking.level = String(skills.speaking);
    }
    if (skills?.writing !== undefined) {
      teacher.teachingAbilities.writing.level = String(skills.writing);
    }
    if (skills?.pronunciation !== undefined) {
      teacher.teachingAbilities.pronunciation.level = String(skills.pronunciation);
    }
    if (skills?.grammar !== undefined) {
      teacher.teachingAbilities.grammar.level = String(skills.grammar);
    }
    if (skills?.vocabulary !== undefined) {
      teacher.teachingAbilities.vocabulary.level = String(skills.vocabulary);
    }

    if (personality?.interpersonal !== undefined) {
      teacher.teachingPersonality.interpersonal.level = String(personality.interpersonal);
    }
    if (personality?.professionalism !== undefined) {
      teacher.teachingPersonality.professionalism.level = String(personality.professionalism);
    }
    if (personality?.cultural !== undefined) {
      teacher.teachingPersonality.cultural.level = String(personality.cultural);
    }
    if (personality?.technology !== undefined) {
      teacher.teachingPersonality.technology.level = String(personality.technology);
    }
    if (personality?.engagement !== undefined) {
      teacher.teachingPersonality.engagement.level = String(personality.engagement);
    }
    
    await teacher.save();
    
    // Create notification for teacher
    await createNotification(teacherId, 'assessment-completed', 
      `Your teaching abilities have been assessed by ${assessorRole}. Check your profile to see your skill levels.`);
    
    res.json({
      success: true,
      message: `Teacher assessed successfully by ${assessorRole}`,
      assessment: newAssessment
    });
  } catch (error) {
    console.error('Error assessing teacher:', error);
    res.status(500).json({
      error:
        process.env.NODE_ENV === 'production'
          ? 'Server error'
          : String(error && error.message ? error.message : 'Server error'),
    });
  }
});

router.use(require('./attendanceExceptionRoutes').adminRouter);

router.get('/lesson-focus-report', async (req, res) => {
  try {
    const Booking = require('./models/Booking');
    const Lesson = require('./models/Lesson');
    const rows = await Booking.aggregate([
      {
        $match: {
          status: { $nin: ['cancelled', 'Cancelled', 'cancelled_by_student_emergency'] },
        },
      },
      {
        $group: {
          _id: {
            level: { $ifNull: ['$studentLevel', 'Unknown'] },
            focus: { $cond: [{ $eq: ['$lessonFocus', 'reading'] }, 'reading', 'balanced'] },
          },
          count: { $sum: 1 },
        },
      },
    ]);
    let total = 0;
    let reading = 0;
    const byLevel = rows.map((row) => {
      const count = row.count || 0;
      total += count;
      if (row._id && row._id.focus === 'reading') reading += count;
      return {
        level: row._id && row._id.level ? row._id.level : 'Unknown',
        focus: row._id && row._id.focus === 'reading' ? 'reading' : 'balanced',
        count,
      };
    });
    const missingPlans = await Lesson.find({
      isActive: { $ne: false },
      $or: [{ readingPlan: { $exists: false } }, { readingPlan: null }, { readingPlan: '' }],
    })
      .select('title lessonNumber')
      .sort({ lessonNumber: 1 })
      .limit(200)
      .lean();
    res.json({
      success: true,
      total,
      reading,
      readingShare: total ? Math.round((reading / total) * 1000) / 10 : 0,
      byLevel,
      lessonsMissingReadingPlan: missingPlans.map((lesson) => ({
        id: lesson._id,
        title: lesson.title || '',
        lessonNumber: lesson.lessonNumber,
      })),
    });
  } catch (err) {
    console.error('lesson focus report:', err && err.message ? err.message : err);
    res.status(500).json({ error: 'Could not load the lesson focus report.' });
  }
});

router.get('/skill-questions', async (req, res) => {
  try {
    const skill = require('./services/skillAssessment');
    await skill.ensureQuestions();
    const SkillQuestion = require('./models/SkillQuestion');
    const rows = await SkillQuestion.find().sort({ ageBand: 1, order: 1 }).lean();
    res.json({ questions: rows });
  } catch (err) {
    console.error('skill questions admin:', err && err.message ? err.message : err);
    res.status(500).json({ error: 'Could not load skill questions.' });
  }
});

router.put('/skill-questions/:questionId', async (req, res) => {
  try {
    const SkillQuestion = require('./models/SkillQuestion');
    const questionId = String(req.params.questionId || '').trim();
    const row = await SkillQuestion.findOne({ questionId });
    if (!row) return res.status(404).json({ error: 'Question not found.' });
    const body = req.body || {};
    const clip = (value, max) => String(value == null ? '' : value).replace(/<[^>]*>/g, '').trim().slice(0, max);
    if (body.prompt != null) row.prompt = clip(body.prompt, 500);
    if (body.sayText != null) row.sayText = clip(body.sayText, 200);
    if (body.audioUrl != null) row.audioUrl = clip(body.audioUrl, 500);
    if (Array.isArray(body.options)) {
      row.options = body.options.slice(0, 6).map((item) => clip(item, 200));
    }
    if (Array.isArray(body.imageUrls)) {
      row.imageUrls = body.imageUrls.slice(0, 4).map((item) => clip(item, 500));
    }
    if (body.correctIndex != null && body.correctIndex !== '') {
      const idx = Number(body.correctIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx > 5) {
        return res.status(400).json({ error: 'Correct answer must be a choice number from 0 to 5.' });
      }
      row.correctIndex = idx;
    }
    await row.save();
    res.json({ success: true, question: row });
  } catch (err) {
    console.error('skill question save:', err && err.message ? err.message : err);
    res.status(500).json({ error: 'Could not save the question.' });
  }
});

module.exports = router; 