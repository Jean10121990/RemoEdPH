const express = require('express');
const bcrypt = require('bcrypt');
const {
  authLoginLimiter,
  adminLoginLimiterExtra,
  passwordResetLimiter,
  authRegisterLimiter,
  teacherInviteByApplicationLimiter,
} = require('./middleware/apiRateLimits');
const Teacher = require('./models/Teacher');
const Student = require('./models/Student');
const Admin = require('./models/Admin');
const Affiliate = require('./models/Affiliate');
const Application = require('./models/Application');
const InvitationToken = require('./models/InvitationToken');
const AssessmentTrial = require('./models/AssessmentTrial');
const router = express.Router();
const jwt = require('jsonwebtoken');
const { getJwtSecret } = require('./config/jwtSecret');
const JWT_SECRET = getJwtSecret();
const { JWT_EXPIRES_IN, TEACHER_JWT_EXPIRES_IN, ADMIN_JWT_EXPIRES_IN } = require('./config/authTokens');
const { blacklistToken, isTokenBlacklisted } = require('./services/jwtBlacklist');
const {
  isAccountLocked,
  lockoutMessage,
  applyFailedLogin,
  resetLoginAttempts,
} = require('./utils/accountLockout');
const crypto = require('crypto');
const { generateReferralCode } = require('./utils/referralCode');
const { availablePortalUsername } = require('./utils/portalUsername');
const mongoose = require('mongoose');
const { sendPasswordResetEmail } = require('./emailService');
const { findActivePassedInvitation, inviteErrorMessage, applicantPayload } = require('./utils/teacherInvitation');
const { applyApplicantDocumentsToTeacher } = require('./utils/applicantDocuments');
const { recordAdminLoginActivity, getAdminSessionVersion } = require('./services/adminLoginActivity');
const { decryptTotpSecret } = require('./utils/twoFactorSecretCrypto');
const { authenticator } = require('otplib');
const { getAdminLoginPathSegment } = require('./utils/adminRouteConfig');
const oauthRoutes = require('./routes/oauthRoutes');
const {
  sendAdminAuthChallenge,
  readAdmin2faPending,
  findAdminIdByPending2faToken,
  clearPending2faToken,
  ADMIN_2FA_PENDING_PURPOSE: ADMIN_2FA_PENDING_PURPOSE_EXPORT,
} = require('./services/adminAuthChallenge');

function adminLoginPublicPath() {
  return `/${getAdminLoginPathSegment()}`;
}

/** Social sign-in (Google / Facebook). See server/services/oauthService.js */
router.use('/oauth', oauthRoutes);
const { verifyAdminApiAuth, requireAdmin } = require('./authMiddleware');

// TOTP tolerance window (number of 30s steps allowed before/after).
// VPS/phone time drift is common; keep modest tolerance to reduce false "Invalid authentication code".
const adminTotpWindow = (() => {
  const raw = process.env.ADMIN_TOTP_WINDOW;
  const n = raw == null ? NaN : Number(raw);
  if (Number.isFinite(n) && n >= 0 && n <= 10) return Math.floor(n);
  return 2;
})();
authenticator.options = { window: adminTotpWindow };

const ADMIN_2FA_PENDING_PURPOSE = 'admin_2fa_pending';

function getAdminPasswordHashField(adminDoc) {
  return adminDoc.passwordHash || adminDoc.password || '';
}

// Middleware to authenticate JWT token
const authenticateToken = async (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

  if (!token) {
    return res.status(401).json({ success: false, message: 'Access token required' });
  }

  if (await isTokenBlacklisted(token)) {
    return res.status(403).json({ success: false, message: 'Token has been revoked' });
  }

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({ success: false, message: 'Invalid or expired token' });
    }
    req.user = user;
    next();
  });
};

function isProbableMongoObjectIdString(s) {
  return typeof s === 'string' && /^[a-f0-9]{24}$/i.test(String(s).trim());
}

/**
 * Stateless helper for public register.html when only appId is present.
 * Returns an active invitation token only if the application is in `passed` stage.
 */
router.get(
  '/teacher-signup/invitation-by-application',
  teacherInviteByApplicationLimiter,
  async (req, res) => {
    try {
      const appId = String(req.query.appId || '').trim();
      if (!isProbableMongoObjectIdString(appId)) {
        return res.status(400).json({ success: false, message: 'Invalid application id' });
      }
      const application = await Application.findById(appId).lean();
      if (!application || application.currentStage !== 'passed') {
        return res.status(404).json({ success: false, message: 'Application not found or not approved' });
      }
      const now = new Date();
      const inv = await InvitationToken.findOne({
        applicationId: application._id,
        isUsed: false,
        expiresAt: { $gt: now },
      })
        .sort({ createdAt: -1 })
        .lean();
      if (!inv || !inv.token) {
        return res.status(404).json({ success: false, message: 'No active invitation for this application' });
      }
      return res.json({
        success: true,
        invitation: inv.token,
        applicant: { email: application.email || '', fullName: application.fullName || '', contactNo: application.contactNo || '' },
      });
    } catch (e) {
      console.error('GET /api/auth/teacher-signup/invitation-by-application:', e);
      return res.status(500).json({ success: false, message: 'Server error' });
    }
  }
);

router.get(
  '/teacher-signup/validate',
  teacherInviteByApplicationLimiter,
  async (req, res) => {
    try {
      const found = await findActivePassedInvitation(req.query.token);
      if (found.reason === 'used' && found.application) {
        return res.status(409).json({
          success: false,
          code: 'already_used',
          message: inviteErrorMessage('used'),
          loginUrl: '/login/',
          applicant: applicantPayload(found.application, found.invitation),
        });
      }
      if (!found.ok) {
        return res.status(404).json({
          success: false,
          message: inviteErrorMessage(found.reason),
          applicant: found.application
            ? applicantPayload(found.application, found.invitation)
            : undefined,
        });
      }
      return res.json({
        success: true,
        applicant: applicantPayload(found.application, found.invitation),
      });
    } catch (e) {
      console.error('GET /api/auth/teacher-signup/validate:', e);
      return res.status(500).json({ success: false, message: 'Server error' });
    }
  }
);

router.post('/teacher-signup/complete', authRegisterLimiter, async (req, res) => {
  try {
    const token = String(req.body && req.body.token != null ? req.body.token : '').trim();
    const firstName = String(req.body && req.body.firstName != null ? req.body.firstName : '').trim();
    const middleName = String(req.body && req.body.middleName != null ? req.body.middleName : '').trim();
    const lastName = String(req.body && req.body.lastName != null ? req.body.lastName : '').trim();
    const password = String(req.body && req.body.password != null ? req.body.password : '');
    const contact = String(req.body && req.body.contact != null ? req.body.contact : '').trim();
    const address = String(req.body && req.body.address != null ? req.body.address : '').trim();

    if (!password || !firstName || !lastName) {
      return res.status(400).json({ success: false, message: 'Please complete required fields.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters.' });
    }

    const found = await findActivePassedInvitation(token);
    if (found.reason === 'used') {
      return res.status(409).json({
        success: false,
        code: 'already_used',
        message: inviteErrorMessage('used'),
        loginUrl: '/login/',
        applicant: applicantPayload(found.application, found.invitation),
      });
    }
    if (!found.ok) {
      return res.status(404).json({
        success: false,
        message: inviteErrorMessage(found.reason),
      });
    }

    const { invitation, application } = found;
    const email = String(
      (application && application.email) || (invitation && invitation.email) || ''
    )
      .trim()
      .toLowerCase();
    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'This application has no email on file. Contact admin support.',
      });
    }

    const teacherId = email;
    const username = await availablePortalUsername(Teacher, { firstName, email });
    if (!username) {
      return res.status(400).json({ success: false, message: 'A first name or email is required for the username.' });
    }
    const existingTeacherId = await Teacher.findOne({ teacherId });
    if (existingTeacherId) {
      return res.status(409).json({
        success: false,
        message: 'A teacher account already exists for this email.',
      });
    }
    const existingEmail = await Teacher.findOne({ email });
    if (existingEmail) {
      return res.status(409).json({ success: false, message: 'A teacher account already exists for this email.' });
    }

    const now = new Date();
    const claimed = await InvitationToken.findOneAndUpdate(
      {
        _id: invitation._id,
        isUsed: false,
        expiresAt: { $gt: now },
      },
      { $set: { isUsed: true, usedAt: now } },
      { new: true }
    );
    if (!claimed) {
      return res.status(409).json({
        success: false,
        message: 'This invitation has already been used.',
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const fullname = [firstName, middleName, lastName].filter(Boolean).join(' ');
    const teacher = new Teacher({
      username,
      password: hashedPassword,
      teacherId,
      firstName,
      middleName,
      lastName,
      fullname,
      email,
      referralCode: generateReferralCode(),
      contact: contact || undefined,
      address: address || undefined,
      hireDate: now,
    });
    applyApplicantDocumentsToTeacher(teacher, application);

    try {
      await teacher.save();
      application.teacherActivationStatus = 'Active Teacher';
      application.hiredAt = now;
      await application.save();
    } catch (saveErr) {
      await InvitationToken.updateOne(
        { _id: claimed._id },
        { $set: { isUsed: false, usedAt: null } }
      );
      throw saveErr;
    }

    return res.json({
      success: true,
      teacherId,
      message: 'Account created successfully!',
    });
  } catch (err) {
    console.error('POST /api/auth/teacher-signup/complete:', err);
    if (err && err.code === 11000) {
      const field = err.keyPattern ? Object.keys(err.keyPattern)[0] : 'account';
      return res.status(409).json({ success: false, message: `${field} already exists.` });
    }
    return res.status(500).json({
      success: false,
      message: 'Server error: ' + (err.message || 'Failed to create account'),
    });
  }
});

// Function to generate strong password (10 characters) - NO SPECIAL CHARACTERS
function generateStrongPassword() {
  const uppercase = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const lowercase = 'abcdefghijklmnopqrstuvwxyz';
  const numbers = '0123456789';
  
  let password = '';
  
  // Ensure at least one character from each category
  password += uppercase[crypto.randomInt(0, uppercase.length)];
  password += lowercase[crypto.randomInt(0, lowercase.length)];
  password += numbers[crypto.randomInt(0, numbers.length)];
  
  // Fill the remaining 7 characters with random characters from all categories
  const allChars = uppercase + lowercase + numbers;
  for (let i = 0; i < 7; i++) {
    password += allChars[crypto.randomInt(0, allChars.length)];
  }
  
  // Shuffle using Fisher–Yates with crypto RNG
  const a = password.split('');
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a.join('');
}

// Bootstrap admin from .env (plaintext password only in env; stored as bcrypt in MongoDB)
const seedAdminFromEnv = async () => {
  const username = String(process.env.ADMIN_SEED_USERNAME || '').trim();
  const plain = process.env.ADMIN_SEED_PASSWORD;
  if (!username || !plain) {
    const count = await Admin.countDocuments().catch(() => 0);
    if (!count) {
      console.warn(
        '⚠️ No admins in database. Set ADMIN_SEED_USERNAME and ADMIN_SEED_PASSWORD in .env to create the first admin, or create one via MongoDB.'
      );
    }
    return;
  }
  try {
    const existing = await Admin.findOne({ username });
    if (existing) return;
    const passwordHash = await bcrypt.hash(plain, 12);
    await Admin.create({ username, passwordHash });
    console.log('✅ Admin user created from ADMIN_SEED_USERNAME (password stored as bcrypt hash only).');
  } catch (error) {
    console.warn('Could not seed admin from env:', error.message);
  }
};

setTimeout(seedAdminFromEnv, 2000);

// Admin login endpoint (rate-limited; sets httpOnly session cookie + optional legacy JWT)
router.post('/admin-login', adminLoginLimiterExtra, async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ success: false, message: 'Username and password are required' });
    }

    const uid = String(username).trim();
    const uidEsc = uid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const admin = await Admin.findOne({
      $or: [{ username: uid }, { email: new RegExp(`^${uidEsc}$`, 'i') }],
    });
    if (!admin) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (admin.status === 'suspended') {
      console.log('Admin is suspended:', admin.username);
      return res.status(403).json({
        success: false,
        message: 'Your account has been suspended. Please contact the system administrator.',
      });
    }

    const hash = getAdminPasswordHashField(admin);
    if (!hash) {
      return res.status(401).json({
        success: false,
        code: 'ADMIN_PASSWORD_NOT_SET',
        message:
          'No password on this account yet. Use the first-time setup link and token from your Super-Admin, then sign in.',
      });
    }

    const match = await bcrypt.compare(password, hash);
    if (!match) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (admin.password && !admin.passwordHash) {
      admin.passwordHash = admin.password;
      admin.password = undefined;
      await admin.save().catch(() => {});
    }

    return sendAdminAuthChallenge(req, res, admin);
  } catch (err) {
    console.error('admin-login error:', err);
    return res.status(500).json({ success: false, message: 'Login failed' });
  }
});

function pendingAdminIdFromLegacyJwt(tempToken) {
  const raw = String(tempToken || '')
    .trim()
    .replace(/^bearer\s+/i, '')
    .replace(/\s+/g, '');
  if (!raw || /^[a-f0-9]{64}$/i.test(raw)) return '';
  const candidates = [raw];
  try {
    const once = decodeURIComponent(raw);
    if (once && once !== raw) candidates.push(once.replace(/\s+/g, ''));
  } catch (_e) {
    /* not percent-encoded */
  }
  const secret = getJwtSecret();
  for (let i = 0; i < candidates.length; i++) {
    try {
      const decoded = jwt.verify(candidates[i], secret, { clockTolerance: 90 });
      if (
        decoded &&
        decoded.purpose === (ADMIN_2FA_PENDING_PURPOSE_EXPORT || ADMIN_2FA_PENDING_PURPOSE) &&
        decoded.adminId
      ) {
        return String(decoded.adminId);
      }
    } catch (_err) {
      /* try next candidate */
    }
  }
  return '';
}

async function resolvePendingAdminIdFor2fa(req, tempToken) {
  const fromDb = await findAdminIdByPending2faToken(tempToken);
  if (fromDb) return fromDb;
  const fromJwt = pendingAdminIdFromLegacyJwt(tempToken);
  if (fromJwt) return fromJwt;
  return readAdmin2faPending(req) || '';
}

/** Complete admin sign-in when TOTP is enabled (after password step). Issues session + JWT with twoFactorVerified. */
/** No shared admin-login rate limit here: failed TOTP during a glitch must not lock staff out of the code step. */
router.post('/verify-2fa', async (req, res) => {
  try {
    const { tempToken, code } = req.body || {};
    const digits = code != null ? String(code).replace(/\s/g, '') : '';
    if (!/^\d{6}$/.test(digits)) {
      return res.status(400).json({
        success: false,
        message: 'A valid 6-digit code is required.',
      });
    }

    const adminId = await resolvePendingAdminIdFor2fa(req, tempToken);
    if (!adminId) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired verification token. Sign in again.',
      });
    }

    const admin = await Admin.findById(adminId);
    if (!admin || admin.status === 'suspended' || !admin.isTwoFactorEnabled) {
      return res.status(401).json({ success: false, message: 'Invalid verification request.' });
    }

    const plainSecret = decryptTotpSecret(admin.twoFactorSecret);
    if (!plainSecret) {
      return res.status(500).json({ success: false, message: 'Two-factor is misconfigured. Contact support.' });
    }
    const ok = authenticator.verify({ token: digits, secret: plainSecret, window: adminTotpWindow });
    if (!ok) {
      return res.status(401).json({
        success: false,
        message:
          'Invalid authentication code. Use the latest code from the RemoEdPH Admin entry in your authenticator, and set your phone time to automatic.',
      });
    }

    await clearPending2faToken(admin);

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
      getJwtSecret(),
      { expiresIn: ADMIN_JWT_EXPIRES_IN }
    );

    req.session.regenerate((regenErr) => {
      if (regenErr) {
        console.error('Session regenerate error (verify-2fa):', regenErr);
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
          console.error('Session save error (verify-2fa):', saveErr);
          return res.status(500).json({ success: false, message: 'Could not save session' });
        }
        try {
          await recordAdminLoginActivity(req, admin);
        } catch (logErr) {
          console.error('Admin verify-2fa login activity:', logErr);
        }
        res.json({ success: true, token, username: admin.username, adminRole });
      });
    });
  } catch (err) {
    console.error('verify-2fa:', err);
    res.status(500).json({ success: false, message: 'Verification failed' });
  }
});

/** Public path for the obfuscated admin login page (legacy /admin-login.html returns 404). */
router.get('/admin-login-path', (req, res) => {
  res.json({ success: true, path: adminLoginPublicPath() });
});

/** First-time password for admins created without a password (Super-Admin receives one-time token). */
router.post('/admin-first-setup', authRegisterLimiter, async (req, res) => {
  try {
    const { username, setupToken, password } = req.body || {};
    if (!username || !setupToken || !password) {
      return res.status(400).json({
        success: false,
        message: 'Username, setup token, and new password are required.',
      });
    }
    const pwdRe = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;
    if (!pwdRe.test(String(password))) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters with uppercase, lowercase, a number, and a symbol.',
      });
    }
    const admin = await Admin.findOne({ username: String(username).trim() });
    if (!admin || !admin.mustSetPassword || !admin.passwordSetupTokenHash) {
      return res.status(400).json({
        success: false,
        message: 'Invalid setup request or account already has a password.',
      });
    }
    if (admin.passwordSetupExpires && admin.passwordSetupExpires < new Date()) {
      return res.status(400).json({ success: false, message: 'Setup token has expired. Ask a Super-Admin to re-invite you.' });
    }
    const ok = await bcrypt.compare(String(setupToken), admin.passwordSetupTokenHash);
    if (!ok) {
      return res.status(401).json({ success: false, message: 'Invalid setup token.' });
    }
    admin.passwordHash = await bcrypt.hash(String(password), 12);
    admin.password = undefined;
    admin.mustSetPassword = false;
    admin.passwordSetupTokenHash = null;
    admin.passwordSetupExpires = null;
    await admin.save();
    res.json({
      success: true,
      message: 'Password saved. You can sign in from the admin login page.',
      loginPath: adminLoginPublicPath(),
    });
  } catch (err) {
    console.error('admin-first-setup:', err);
    res.status(500).json({ success: false, message: 'Setup failed' });
  }
});

router.post('/admin-logout', (req, res) => {
  const authHeader = req.headers.authorization;
  const bearer = authHeader && authHeader.split(' ')[1];
  if (bearer) blacklistToken(bearer);

  const { sessionCookieBase } = require('./config/authTokens');
  const cookieOpts = { path: '/', ...sessionCookieBase() };

  req.session.destroy((err) => {
    if (err) {
      return res.status(500).json({ success: false, message: 'Logout failed' });
    }
    res.clearCookie('remoed.admin.sid', cookieOpts);
    res.set(
      'Cache-Control',
      'no-store, no-cache, must-revalidate, proxy-revalidate'
    );
    res.set('Pragma', 'no-cache');
    res.set('Expires', '0');
    res.status(200).json({ success: true });
  });
});

router.post('/login', authLoginLimiter, async (req, res) => {
  console.log('=== TEACHER LOGIN ATTEMPT ===');
  console.log('Request headers:', req.headers);
  console.log('Request body:', req.body);
  
  const { username, password } = req.body;
  
  if (!username || !password) {
    console.log('Missing username or password');
    return res.status(400).json({ success: false, message: 'Username and password are required' });
  }
  
  try {
    const uid = String(username).trim();
    const uidEsc = uid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const identRe = new RegExp(`^${uidEsc}$`, 'i');
    const teacher = await Teacher.findOne({
      $or: [{ username: uid }, { username: identRe }, { email: identRe }],
    });
    console.log('Login attempt for username:', username);
    console.log('Teacher found:', !!teacher);
    
    if (!teacher) {
      console.log('User not found');
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }

    if (isAccountLocked(teacher)) {
      return res.status(423).json({ success: false, message: lockoutMessage() });
    }

    // Check if user is suspended
    if (teacher.status === 'suspended') {
      console.log('User is suspended:', teacher.username);
      return res.status(403).json({ success: false, message: 'Your account has been suspended. Please contact the administrator.' });
    }
    
    if (!teacher.password) {
      return res.status(401).json({
        success: false,
        code: 'USE_SOCIAL_LOGIN',
        message: 'This teacher account uses Google or Facebook sign-in. Use Continue with Google / Facebook on the login page.',
      });
    }
    const passwordMatch = await bcrypt.compare(password, teacher.password);
    // Do not log password checks (avoid leaking auth signals)
    
    if (passwordMatch) {
      await resetLoginAttempts(teacher);
      const token = jwt.sign(
        {
          username: teacher.username,
          teacherId: teacher.teacherId,
          teacherMongoId: String(teacher._id),
          userType: 'teacher',
          role: 'teacher',
        },
        JWT_SECRET,
        { expiresIn: TEACHER_JWT_EXPIRES_IN }
      );
      console.log('Token generated successfully');
      console.log('Sending response:', { success: true, token: token.substring(0, 20) + '...', teacherId: teacher.teacherId });

      // CORS is handled globally by server/index.js (credentials + allowed origins). Do not set
      // Access-Control-Allow-Origin: * here — browsers reject * with credentials:true.

      // Check if user has a generated password and needs to change it
      const needsPasswordChange = teacher.hasGeneratedPassword;
      console.log('Teacher hasGeneratedPassword:', teacher.hasGeneratedPassword);
      console.log('needsPasswordChange:', needsPasswordChange);
      
      res.json({ 
        success: true, 
        token, 
        teacherId: teacher.teacherId,
        teacherMongoId: String(teacher._id),
        needsPasswordChange: needsPasswordChange
      });
    } else {
      console.log('Password incorrect');
      await applyFailedLogin(teacher);
      res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
});

router.post('/register', authRegisterLimiter, async (req, res) => {
  return res.status(403).json({
    success: false,
    message: 'Teacher accounts are invitation-only. Use the sign-up link from your passed-applicant email.',
  });
});

// Student login endpoint
router.post('/student-login', authLoginLimiter, async (req, res) => {
  const { email, username, password } = req.body;
  console.log('=== STUDENT LOGIN ATTEMPT ===');
  console.log('Request body:', { email, username, password: '***' });
  try {
    // Check if database is connected
    if (mongoose.connection.readyState !== 1) {
      console.error('❌ Database not connected. Connection state:', mongoose.connection.readyState);
      return res.status(503).json({ 
        success: false, 
        message: 'Database connection unavailable. Please try again in a moment.' 
      });
    }
    
    // Support both email and username for backward compatibility
    const loginIdentifier = email || username;
    if (!loginIdentifier) {
      return res.status(400).json({ success: false, message: 'Email is required' });
    }
    
    // Search by email first, then fall back to username for backward compatibility
    const student = await Student.findOne({ 
      $or: [
        { email: loginIdentifier },
        { username: loginIdentifier }
      ]
    });
    console.log('Student found:', !!student);
    console.log('Searching for:', loginIdentifier);
    if (!student) {
      console.log('Student not found');
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    if (isAccountLocked(student)) {
      return res.status(423).json({ success: false, message: lockoutMessage() });
    }

    // Check if user is suspended
    if (student.status === 'suspended') {
      console.log('Student is suspended:', student.username);
      return res.status(403).json({ success: false, message: 'Your account has been suspended. Please contact the administrator.' });
    }
    
    if (!student.password) {
      return res.status(401).json({
        success: false,
        code: 'USE_SOCIAL_LOGIN',
        message: 'This student account uses Google or Facebook sign-in. Use Continue with Google / Facebook on the login page.',
      });
    }
    const passwordMatch = await bcrypt.compare(password, student.password);
    // Do not log password checks (avoid leaking auth signals)
    if (passwordMatch) {
      await resetLoginAttempts(student);
      const token = jwt.sign(
        {
          username: student.username,
          studentId: student._id,
          userRole: 'student',
          userType: 'student',
          role: 'student',
        },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
      );
      // Check if user has a generated password and needs to change it
      const needsPasswordChange = student.hasGeneratedPassword;
      console.log('Student hasGeneratedPassword:', student.hasGeneratedPassword);
      console.log('needsPasswordChange:', needsPasswordChange);
      
      let accountStatus = student.accountStatus || 'standard';
      const { applyExpiredCreditsIfNeeded } = require('./services/creditExpiry');
      const expiryAtLogin = await applyExpiredCreditsIfNeeded(student._id, student.toObject ? student.toObject() : student);
      if (expiryAtLogin.applied) {
        student = await Student.findById(student._id);
      }
      if (student.paymentStatus === 'paid' && student.subscriptionStatus === 'active') {
        const subPatch = {};
        if (accountStatus !== 'active_subscriber') {
          subPatch.accountStatus = 'active_subscriber';
          accountStatus = 'active_subscriber';
        }
        if (student.isSubscribed !== true) {
          subPatch.isSubscribed = true;
        }
        if (student.assessmentTrialCreditActive === true) {
          subPatch.assessmentTrialCreditActive = false;
        }
        if (student.hasFreeTrial === true) {
          subPatch.hasFreeTrial = false;
        }
        if (Object.keys(subPatch).length) {
          await Student.updateOne({ _id: student._id }, { $set: subPatch });
        }
      }

      const fresh = await Student.findById(student._id).lean();
      const effectiveSubscribed = fresh
        ? fresh.isSubscribed === true ||
          (fresh.paymentStatus === 'paid' && fresh.subscriptionStatus === 'active')
        : student.isSubscribed === true ||
          (student.paymentStatus === 'paid' && student.subscriptionStatus === 'active');

      const showWelcomeTour = fresh
        ? fresh.hasSeenWelcomeTour !== true
        : student.hasSeenWelcomeTour !== true;

      const response = { 
        success: true, 
        token, 
        studentId: student._id,
        username: student.username,
        needsPasswordChange: needsPasswordChange,
        accountStatus: (fresh && fresh.accountStatus) || accountStatus,
        hasFreeTrial: fresh ? !!fresh.hasFreeTrial : !!student.hasFreeTrial,
        isSubscribed: !!effectiveSubscribed,
        showWelcomeTour: !!showWelcomeTour,
        isFirstLogin: !!showWelcomeTour,
      };
      console.log('Sending response:', { ...response, token: '***' });
      try {
        const { withRedis } = require('./utils/redisClient');
        const sid = String(student._id || '').trim();
        if (sid) {
          await withRedis((r) => r.set(`login:touch:${sid}`, '1', { EX: 600 }));
        }
      } catch (loginRedisErr) {
        console.error(
          '[student-login] Redis optional step failed (login continues):',
          loginRedisErr && loginRedisErr.message ? loginRedisErr.message : loginRedisErr
        );
      }
      res.json(response);
    } else {
      console.log('Password incorrect');
      await applyFailedLogin(student);
      res.status(401).json({ success: false, message: 'Invalid email or password' });
    }
  } catch (err) {
    console.error('❌ Student login error:', err);
    console.error('Error details:', {
      message: err.message,
      name: err.name,
      code: err.code
    });
    
    // Check if it's a database connection error
    if (err.name === 'MongoServerError' || err.message.includes('Mongo') || err.message.includes('connection')) {
      return res.status(503).json({ 
        success: false, 
        message: 'Database connection error. Please try again in a moment.' 
      });
    }
    
    // Provide more specific error messages
    const errorMessage = err.message || 'Server error';
    res.status(500).json({ 
      success: false, 
      message: errorMessage 
    });
  }
});

/**
 * Unified login for Student + Teacher.
 * Strict isolation: does NOT search Admin collection.
 *
 * Request: { email, password }
 * Response (success): { success:true, token, userRole, redirectTo }
 */
router.post('/unified-login', authLoginLimiter, async (req, res) => {
  const { email, password, rememberMe } = req.body || {};
  const identifierRaw = String(email || '').trim();
  const identifierLower = identifierRaw.toLowerCase();

  if (!identifierRaw || !password) {
    return res.status(400).json({ success: false, message: 'Email/username and password are required' });
  }

  // If an admin email is submitted here, do not reveal anything (admins use separate route).
  const forcedAdminIdentifier = String(process.env.FORCE_2FA_ADMIN_IDENTIFIER || 'admin@remoedph.com')
    .trim()
    .toLowerCase();
  if (identifierLower === forcedAdminIdentifier) {
    return res.status(401).json({ success: false, message: 'Invalid email or password' });
  }

  const esc = identifierRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const identRe = new RegExp(`^${esc}$`, 'i');

  try {
    const studentExpiresIn = rememberMe ? '30d' : '2h';
    const teacherExpiresIn = rememberMe ? '30d' : TEACHER_JWT_EXPIRES_IN;

    // Fast dual-search across separate collections (do not query Admin).
    const [student, teacher] = await Promise.all([
      Student.findOne({ $or: [{ email: identRe }, { username: identRe }] }),
      Teacher.findOne({ $or: [{ email: identRe }, { username: identRe }] }),
    ]);

    let useTeacher = !!teacher;
    let useStudent = !!student;
    // Same identifier on both collections: only one password should match in normal setups.
    if (student && teacher) {
      const teacherOk = await bcrypt.compare(String(password), teacher.password).catch(() => false);
      const studentOk = await bcrypt.compare(String(password), student.password).catch(() => false);
      if (teacherOk && !studentOk) {
        useStudent = false;
      } else if (studentOk && !teacherOk) {
        useTeacher = false;
      } else {
        return res.status(401).json({ success: false, message: 'Invalid email or password' });
      }
    }

    if (!useTeacher && !useStudent) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    if (useTeacher) {
      // Pending / under review teachers: allow flexible status values seen in legacy docs.
      const st = String(teacher.status || '').toLowerCase();
      if (teacher.isApproved === false) {
        return res
          .status(403)
          .json({ success: false, message: 'Your teacher account is pending approval' });
      }
      if (st && st !== 'active' && st !== 'suspended') {
        return res
          .status(403)
          .json({ success: false, message: 'Your teacher account is currently under review.' });
      }
      if (st === 'suspended') {
        return res.status(403).json({
          success: false,
          message: 'Your account has been suspended. Please contact the administrator.',
        });
      }

      if (isAccountLocked(teacher)) {
        return res.status(423).json({ success: false, message: lockoutMessage() });
      }

      if (!teacher.password) {
        return res.status(401).json({
          success: false,
          code: 'USE_SOCIAL_LOGIN',
          message: 'This teacher account uses Google or Facebook sign-in. Use Continue with Google / Facebook, or set a password in your profile.',
        });
      }
      const ok = await bcrypt.compare(String(password), teacher.password);
      if (!ok) {
        await applyFailedLogin(teacher);
        return res.status(401).json({ success: false, message: 'Invalid email or password' });
      }

      await resetLoginAttempts(teacher);
      const token = jwt.sign(
        {
          userRole: 'teacher',
          username: teacher.username,
          teacherId: teacher.teacherId,
          teacherMongoId: String(teacher._id),
          userType: 'teacher',
          role: 'teacher',
        },
        JWT_SECRET,
        { expiresIn: teacherExpiresIn }
      );
      return res.json({
        success: true,
        token,
        userRole: 'teacher',
        teacherId: teacher.teacherId,
        teacherMongoId: String(teacher._id),
        needsPasswordChange: !!teacher.hasGeneratedPassword,
        redirectTo: teacher.hasGeneratedPassword ? '/change-password.html' : '/teacher/dashboard',
      });
    }

    // Student
    if (!useStudent) {
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }
    if (student.status === 'suspended') {
      return res.status(403).json({
        success: false,
        message: 'Your account has been suspended. Please contact the administrator.',
      });
    }
    if (isAccountLocked(student)) {
      return res.status(423).json({ success: false, message: lockoutMessage() });
    }

    if (!student.password) {
      return res.status(401).json({
        success: false,
        code: 'USE_SOCIAL_LOGIN',
        message: 'This student account uses Google or Facebook sign-in. Use Continue with Google / Facebook, or set a password in your profile.',
      });
    }
    const ok = await bcrypt.compare(String(password), student.password);
    if (!ok) {
      await applyFailedLogin(student);
      return res.status(401).json({ success: false, message: 'Invalid email or password' });
    }

    await resetLoginAttempts(student);
    const token = jwt.sign(
      {
        userRole: 'student',
        username: student.username,
        studentId: student._id,
        userType: 'student',
        role: 'student',
      },
      JWT_SECRET,
      { expiresIn: studentExpiresIn }
    );
    try {
      const { withRedis } = require('./utils/redisClient');
      const sid = String(student._id || '').trim();
      if (sid) {
        await withRedis((r) => r.set(`login:touch:${sid}`, '1', { EX: 600 }));
      }
    } catch (loginRedisErr) {
      console.error(
        '[unified-login] Redis optional step failed (login continues):',
        loginRedisErr && loginRedisErr.message ? loginRedisErr.message : loginRedisErr
      );
    }
    return res.json({
      success: true,
      token,
      userRole: 'student',
      needsPasswordChange: !!student.hasGeneratedPassword,
      redirectTo: student.hasGeneratedPassword ? '/change-password.html' : '/student/dashboard',
    });
  } catch (err) {
    console.error('Unified login error:', err);
    return res.status(500).json({ success: false, message: 'Login failed. Please try again.' });
  }
});

/**
 * Extend a still-valid teacher session. Identity comes from the JWT.
 * Teachers stay signed in across back-to-back classes; this does not apply to students.
 */
router.post('/teacher-session/refresh', authenticateToken, async (req, res) => {
  const role = String(req.user.userRole || req.user.userType || req.user.role || '')
    .trim()
    .toLowerCase();
  if (role !== 'teacher') {
    return res.status(403).json({ success: false, code: 'WRONG_PORTAL_TOKEN', message: 'Teacher session required' });
  }
  try {
    const teacherId = String(req.user.teacherId || '').trim();
    const username = String(req.user.username || '').trim();
    const or = [];
    if (teacherId) or.push({ teacherId });
    if (username) or.push({ username });
    if (!or.length) {
      return res.status(403).json({ success: false, message: 'Teacher session required' });
    }
    const teacher = await Teacher.findOne({ $or: or });
    const status = String(teacher && teacher.status ? teacher.status : '').toLowerCase();
    if (!teacher || teacher.isApproved === false || status === 'suspended') {
      return res.status(403).json({ success: false, message: 'Teacher account is not active' });
    }
    const token = jwt.sign(
      {
        userRole: 'teacher',
        username: teacher.username,
        teacherId: teacher.teacherId,
        teacherMongoId: String(teacher._id),
        userType: 'teacher',
        role: 'teacher',
      },
      JWT_SECRET,
      { expiresIn: TEACHER_JWT_EXPIRES_IN }
    );
    return res.json({ success: true, token });
  } catch (err) {
    console.error('Teacher session refresh error:', err);
    return res.status(500).json({ success: false, message: 'Could not refresh the teacher session' });
  }
});

// Student registration endpoint
router.post('/student-register', authRegisterLimiter, async (req, res) => {
  const {
    username,
    email,
    password,
    referralCode,
    assessmentTrialToken,
    firstName,
    lastName,
  } = req.body;
  if (!username || !password) {
    return res.status(400).json({ success: false, message: 'Username and password required' });
  }
  if (!email) {
    return res.status(400).json({ success: false, message: 'Email address is required' });
  }
  if (!looksLikeEmail(email)) {
    return res.status(400).json({ success: false, message: 'Enter a valid email address' });
  }
  const safeFirstName = String(firstName || '').trim();
  const safeLastName = String(lastName || '').trim();
  if (!safeFirstName || !safeLastName) {
    return res.status(400).json({
      success: false,
      message: 'Student first name and last name are required',
    });
  }
  if (req.body.termsAccepted !== true) {
    return res.status(400).json({
      success: false,
      code: 'CONSENT_REQUIRED',
      message: 'A parent or guardian must accept the Terms of Service before creating an account.',
    });
  }
  if (req.body.privacyConsentAccepted !== true) {
    return res.status(400).json({
      success: false,
      code: 'CONSENT_REQUIRED',
      message: 'A parent or guardian must accept the Student Privacy and Recording Policy before creating an account.',
    });
  }
  if (req.body.parentalConsentAccepted !== true) {
    return res.status(400).json({
      success: false,
      code: 'CONSENT_REQUIRED',
      message: 'A parent or guardian must consent to processing the child\'s information before creating an account.',
    });
  }

  // Check if database is connected
  if (mongoose.connection.readyState !== 1) {
    console.error('❌ Database not connected. Connection state:', mongoose.connection.readyState);
    return res.status(503).json({ 
      success: false, 
      message: 'Database connection unavailable. Please try again in a moment.' 
    });
  }

  const emailNorm = String(email).trim().toLowerCase();
  const loginName = await availablePortalUsername(Student, { firstName: safeFirstName, email: emailNorm });

  try {
    if (!loginName) {
      return res.status(400).json({ success: false, message: 'A first name or email is required for the username.' });
    }
    
    // Only hard-block when this email already has an account (trial links do not expire)
    const existingEmail = await Student.findOne({
      email: new RegExp('^' + emailNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', 'i'),
    });
    if (existingEmail) {
      return res.status(409).json({ success: false, message: 'Email address already registered' });
    }

    // Resolve assessment trial: prefer unredeemed row for this email (never expires).
    // Invalid/stale token must not block first-time registration.
    let trial = await AssessmentTrial.findOne({
      parentEmail: emailNorm,
      redeemedByStudentId: null,
    }).sort({ createdAt: -1 });

    if (!trial && assessmentTrialToken && String(assessmentTrialToken).trim()) {
      const byToken = await AssessmentTrial.findOne({
        token: String(assessmentTrialToken).trim(),
      });
      if (byToken) {
        const tokenEmail = String(byToken.parentEmail || '').toLowerCase();
        if (byToken.redeemedByStudentId) {
          if (tokenEmail === emailNorm) {
            return res.status(409).json({
              success: false,
              message: 'Email address already registered',
            });
          }
          // Different email + stale redeemed token: ignore token and continue
        } else if (tokenEmail === emailNorm) {
          trial = byToken;
        } else {
          return res.status(400).json({
            success: false,
            message:
              'Use the same email address you used for the level assessment.',
          });
        }
      }
    }
    
    const hashedPassword = await bcrypt.hash(password, 10);
    const student = new Student({ 
      username: loginName, 
      email: emailNorm,
      password: hashedPassword,
      firstName: safeFirstName,
      lastName: safeLastName,
      parentName: req.body.parentName || '',
      parentEmail: String(req.body.parentEmail || emailNorm || '').trim().toLowerCase(),
      contact: req.body.contact || '',
      timeZone: (function () {
        try {
          const { DateTime } = require('luxon');
          const zone = String(req.body.timeZone || '').trim();
          if (zone && DateTime.now().setZone(zone).isValid) return zone;
        } catch (_e) {}
        return 'Asia/Manila';
      })(),
    });

    // Parent share codes are attached before teacher, admin, or affiliate codes.
    if (referralCode && String(referralCode).trim()) {
      const code = String(referralCode).trim();
      try {
        const studentReferral = require('./services/studentReferralService');
        await studentReferral.attachInboundReferral(student, code);
      } catch (e) {
        console.warn('Referral lookup failed during student registration:', e.message);
      }
    }

    await student.save();

    try {
      const { upsertLead } = require('./growth/leadService');
      await upsertLead({
        name: [student.firstName, student.lastName].filter(Boolean).join(' '),
        email: student.email,
        source: 'register',
        stage: 'Registered',
        studentId: student._id,
        referralCode: student.referralCode || '',
        timeZone: student.timeZone,
      });
    } catch (leadErr) {
      console.warn('Lead register update failed:', leadErr.message);
    }

    try {
      const { recordReferralSignup } = require('./utils/awardReferralCommission');
      await recordReferralSignup(student);
    } catch (refSignupErr) {
      console.warn('Referral signup tracking failed:', refSignupErr.message);
    }

    // Free plan is 3 Pre-Level lessons, in order. Do not grant a welcome credit or trial flags.
    const now = new Date();
    const { PRIVACY_CONSENT_VERSION, PARENTAL_CONSENT_VERSION, consentRecord } = require('./config/privacyConsent');
    const marketingOn = req.body.marketingConsent === true;
    const profileSet = {
      isSubscribed: false,
      hasFreeTrial: false,
      assessmentTrialCreditActive: false,
      freeLessonCompletedCount: 0,
      freeLessonPeriodKey: '',
      freeLessonActiveBookingId: null,
      firstName: safeFirstName,
      lastName: safeLastName,
      privacyConsentVersion: PRIVACY_CONSENT_VERSION,
      privacyConsentAcceptedAt: now,
      parentalConsentGiven: true,
      parentalConsentTimestamp: now,
      consentPolicyVersion: PARENTAL_CONSENT_VERSION,
      marketingConsent: marketingOn,
      marketingConsentAt: marketingOn ? now : null,
    };

    let assessmentTrialActivated = false;
    if (trial) {
      const redeem = await AssessmentTrial.findOneAndUpdate(
        { _id: trial._id, redeemedByStudentId: null },
        { $set: { redeemedByStudentId: student._id, redeemedAt: now } },
        { new: true }
      );
      if (redeem) {
        assessmentTrialActivated = true;
        if (redeem.cefrLevel) {
          profileSet.cefrLevel = redeem.cefrLevel;
          profileSet.leveling = redeem.cefrLevel;
        }
        if (redeem.skillProfile && typeof redeem.skillProfile === 'object') {
          profileSet.skillAssessment = redeem.skillProfile;
          const suggested = String(redeem.skillProfile.suggestedLevel || '');
          if (['Little Seeds', 'Sprouts', 'Saplings', 'Young Stewards'].includes(suggested)) {
            profileSet.level = suggested;
          }
          if (redeem.skillProfile.suggestedFocus === 'reading' || redeem.skillProfile.suggestedFocus === 'balanced') {
            profileSet.preferredLessonFocus = redeem.skillProfile.suggestedFocus;
          }
        } else if (redeem.score != null && redeem.score !== undefined) {
          profileSet.assessmentScore = Number(redeem.score) || 0;
        }
        profileSet.assessmentDate = new Date();
        if (redeem.contactNumber) {
          profileSet.contact = redeem.contactNumber;
        }
      }
    }

    await Student.updateOne(
      { _id: student._id },
      { $set: profileSet, $push: { privacyConsents: consentRecord(req, 'register') } }
    );

    if (assessmentTrialActivated) {
      return res.json({
        success: true,
        message: 'Student registered successfully. Log in to book your free Pre-Level lesson.',
        studentId: student._id,
        assessmentTrialActivated: true,
      });
    }

    res.json({
      success: true,
      message: 'Student registered successfully. Log in to book your free Pre-Level lesson.',
      studentId: student._id,
      welcomeTrialGranted: false,
    });
  } catch (err) {
    console.error('❌ Student registration error:', err);
    console.error('Error details:', {
      message: err.message,
      name: err.name,
      code: err.code,
      stack: err.stack
    });
    
    // Provide more specific error messages
    let errorMessage = 'Server error';
    if (err.name === 'ValidationError') {
      errorMessage = `Validation error: ${err.message}`;
    } else if (err.name === 'MongoServerError' && err.code === 11000) {
      // Duplicate key error
      const field = Object.keys(err.keyPattern)[0];
      errorMessage = `${field} already exists`;
    } else if (err.message) {
      errorMessage = err.message;
    }
    
    res.status(500).json({ 
      success: false, 
      message: errorMessage,
      error: process.env.NODE_ENV === 'development' ? err.message : undefined
    });
  }
});

// After PayMongo checkout: finish profile with password check (no JWT yet)
router.post('/complete-checkout-profile', authRegisterLimiter, async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const username = String(req.body.username || '').trim();
    const password = req.body.password;
    const firstName = String(req.body.firstName || '').trim();
    const lastName = String(req.body.lastName || '').trim();
    const contact = req.body.contact != null ? String(req.body.contact).trim() : '';

    if (!email || !username || !password || !firstName || !lastName) {
      return res.status(400).json({
        success: false,
        message: 'Email, username, password, first name, and last name are required.',
      });
    }

    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({
        success: false,
        message: 'Database unavailable. Try again shortly.',
      });
    }

    const student = await Student.findOne({ username });
    const studentEmail = (student && student.email) ? String(student.email).toLowerCase() : '';
    if (!student || studentEmail !== email) {
      return res.status(404).json({
        success: false,
        message: 'No matching account. Check your username and email, or contact support.',
      });
    }

    if (student.paymentStatus !== 'paid') {
      return res.status(403).json({
        success: false,
        message: 'Payment not confirmed yet. If you just paid, wait a moment and try again.',
      });
    }

    const passwordMatch = await bcrypt.compare(password, student.password);
    if (!passwordMatch) {
      return res.status(401).json({
        success: false,
        message: 'Password does not match the one you used at checkout.',
      });
    }

    student.firstName = firstName;
    student.lastName = lastName;
    if (contact) student.contact = contact;
    await student.save();

    return res.json({
      success: true,
      message: 'Profile saved. You can log in with your username and password.',
    });
  } catch (err) {
    console.error('complete-checkout-profile error:', err);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
});

const RESET_PASSWORD_REGEX = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

function hashResetToken(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

function publicSiteOrigin(req) {
  const env = String(process.env.FRONTEND_URL || '').trim().replace(/\/$/, '');
  if (env) return env;
  const host = (req && req.get && (req.get('x-forwarded-host') || req.get('host'))) || '';
  const proto = (req && req.get && (req.get('x-forwarded-proto') || req.protocol)) || 'https';
  if (host) return `${proto}://${host}`.replace(/\/$/, '');
  return 'https://remoedph.com';
}

function looksLikeEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

async function applyChosenPassword(user, role, password) {
  const hashed = await bcrypt.hash(password, role === 'Admin' ? 12 : 10);
  if (role === 'Admin') {
    user.passwordHash = hashed;
    user.password = undefined;
    user.mustSetPassword = false;
    user.passwordSetupTokenHash = null;
    user.passwordSetupExpires = null;
  } else {
    user.password = hashed;
  }
  user.hasGeneratedPassword = false;
  user.resetPasswordToken = undefined;
  user.resetPasswordExpires = undefined;
  await user.save();
}

async function findAccountByResetToken(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) return null;
  const hashed = hashResetToken(token);
  const fresh = { resetPasswordExpires: { $gt: new Date() } };
  const [student, teacher, admin, legacyTeacher] = await Promise.all([
    Student.findOne({ resetPasswordToken: hashed, ...fresh }),
    Teacher.findOne({ resetPasswordToken: hashed, ...fresh }),
    Admin.findOne({ resetPasswordToken: hashed, ...fresh }),
    Teacher.findOne({ resetPasswordToken: token, ...fresh }),
  ]);
  if (student) return { user: student, role: 'Student' };
  if (teacher) return { user: teacher, role: 'Teacher' };
  if (admin) return { user: admin, role: 'Admin' };
  if (legacyTeacher) return { user: legacyTeacher, role: 'Teacher' };
  return null;
}

// Unified forgot password — Student, Teacher, and Admin by email or username.
// Does not change the password; emails a one-hour link to choose a new one.
async function issuePasswordResetLinks(identifier, req) {
  const raw = String(identifier || '').trim();
  if (!raw) {
    return { ok: false, status: 400, body: { success: false, message: 'Email is required.' } };
  }
  if (!looksLikeEmail(raw)) {
    return { ok: false, status: 400, body: { success: false, message: 'Enter a valid email address.' } };
  }

  const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`^${escaped}$`, 'i');
  const query = { email: rx };

  const [student, teacher, admin] = await Promise.all([
    Student.findOne(query),
    Teacher.findOne(query),
    Admin.findOne(query),
  ]);

  const accounts = [];
  if (student) accounts.push({ user: student, role: 'Student' });
  if (teacher) accounts.push({ user: teacher, role: 'Teacher' });
  if (admin) accounts.push({ user: admin, role: 'Admin' });

  const genericOk = {
    success: true,
    message: 'If an account exists for that email, we sent a link to set a new password.',
  };

  if (!accounts.length) {
    return { ok: true, status: 200, body: genericOk };
  }

  const origin = publicSiteOrigin(req);
  let emailFallback = false;
  let lastResetUrl = null;
  const rolesReset = [];

  for (const { user, role } of accounts) {
    const token = crypto.randomBytes(32).toString('hex');
    user.resetPasswordToken = hashResetToken(token);
    user.resetPasswordExpires = new Date(Date.now() + 60 * 60 * 1000);
    await user.save();
    rolesReset.push(role);

    const resetUrl = `${origin}/reset-password.html?token=${encodeURIComponent(token)}`;
    lastResetUrl = resetUrl;
    const toEmail = (user.email && String(user.email).trim()) || (looksLikeEmail(raw) ? raw : '');
    if (!toEmail) {
      emailFallback = true;
      continue;
    }
    const emailResult = await sendPasswordResetEmail(toEmail, user.username, resetUrl, role);
    if (emailResult && emailResult.fallback) {
      emailFallback = true;
    } else if (emailResult && !emailResult.success) {
      console.error('Password reset email failed for', role, emailResult.error);
    }
  }

  const body = {
    success: true,
    message: emailFallback
      ? 'Choose a new password on the next screen. Your current password is unchanged until you save one.'
      : genericOk.message,
    roles: rolesReset,
  };
  if (emailFallback && lastResetUrl) {
    body.resetUrl = lastResetUrl;
  }
  return { ok: true, status: 200, body };
}

router.post('/forgot-password', passwordResetLimiter, async (req, res) => {
  try {
    const result = await issuePasswordResetLinks(req.body && (req.body.email || req.body.username), req);
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('Error in forgot password:', error);
    res.status(500).json({ success: false, message: 'An error occurred while processing your request.' });
  }
});

router.post('/reset-password', passwordResetLimiter, async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (!RESET_PASSWORD_REGEX.test(String(password || ''))) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters with uppercase, lowercase, a number, and a symbol.',
      });
    }
    const found = await findAccountByResetToken(token);
    if (!found) {
      return res.status(400).json({ success: false, message: 'Invalid or expired token.' });
    }
    await applyChosenPassword(found.user, found.role, password);
    res.json({ success: true, message: 'Your password has been saved. You can now log in.' });
  } catch (error) {
    console.error('Error in reset password:', error);
    res.status(500).json({ success: false, message: 'An error occurred while processing your request.' });
  }
});

router.post('/student-forgot-password', passwordResetLimiter, async (req, res) => {
  try {
    const result = await issuePasswordResetLinks(req.body && (req.body.email || req.body.username), req);
    return res.status(result.status).json(result.body);
  } catch (error) {
    console.error('Error in student forgot password:', error);
    res.status(500).json({ success: false, message: 'An error occurred while processing your request.' });
  }
});

router.post('/student-reset-password', passwordResetLimiter, async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (!RESET_PASSWORD_REGEX.test(String(password || ''))) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 8 characters with uppercase, lowercase, a number, and a symbol.',
      });
    }
    const found = await findAccountByResetToken(token);
    if (!found || found.role !== 'Student') {
      return res.status(400).json({ success: false, message: 'Invalid or expired token.' });
    }
    await applyChosenPassword(found.user, found.role, password);
    res.json({ success: true, message: 'Your password has been saved. You can now log in.' });
  } catch (error) {
    console.error('Error in student reset password:', error);
    res.status(500).json({ success: false, message: 'An error occurred while processing your request.' });
  }
});

// Get users by role (admin only — previously unauthenticated)
router.get('/users', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  const role = req.query.role;
  if (role === 'teacher') {
    const teachers = await Teacher.find({}, 'username');
    return res.json(teachers.map(t => ({ username: t.username, role: 'teacher' })));
  } else if (role === 'student') {
    const students = await Student.find({}, 'username');
    return res.json(students.map(s => ({ username: s.username, role: 'student' })));
  } else if (role === 'admin') {
    const admins = await Admin.find({}, 'username');
    return res.json(admins.map(a => ({ username: a.username, role: 'admin' })));
  } else {
    return res.status(400).json({ success: false, message: 'Invalid role' });
  }
});

// Change user role (move between Teacher / Student / Admin collections) — admin only
router.post('/user-role', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const username = req.body && req.body.username;
    const userId = req.body && req.body.userId;
    const fromRole = String((req.body && req.body.fromRole) || '').trim().toLowerCase();
    const toRole = String((req.body && req.body.toRole) || '').trim().toLowerCase();
    const sources = ['teacher', 'student', 'admin', 'affiliate'];
    const targets = ['teacher', 'student', 'admin'];
    if (!fromRole || !toRole || fromRole === toRole || !sources.includes(fromRole) || !targets.includes(toRole)) {
      return res.status(400).json({
        success: false,
        message: 'Role change from ' + (fromRole || 'blank') + ' to ' + (toRole || 'blank') + ' is not allowed.',
      });
    }
    if (fromRole === 'affiliate' && toRole !== 'teacher') {
      return res.status(400).json({ success: false, message: 'An affiliate can be changed to a teacher.' });
    }
    if (!username && !userId) {
      return res.status(400).json({ success: false, message: 'Username or user id is required' });
    }

    const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const modelFor = (role) => {
      if (role === 'teacher') return Teacher;
      if (role === 'student') return Student;
      if (role === 'affiliate') return Affiliate;
      return Admin;
    };

    async function findAccount(Model, { id, uname, email }) {
      if (id && mongoose.Types.ObjectId.isValid(String(id))) {
        const byId = await Model.findById(id);
        if (byId) return byId;
      }
      const candidates = [];
      if (uname && String(uname).trim()) candidates.push(String(uname).trim());
      if (email && String(email).trim()) candidates.push(String(email).trim());
      for (const c of candidates) {
        let doc = await Model.findOne({ username: c });
        if (doc) return doc;
        doc = await Model.findOne({ username: new RegExp('^' + escapeRegex(c) + '$', 'i') });
        if (doc) return doc;
        if (Model === Teacher) {
          doc = await Model.findOne({
            $or: [
              { teacherId: c },
              { teacherId: new RegExp('^' + escapeRegex(c) + '$', 'i') },
              { email: c },
              { email: new RegExp('^' + escapeRegex(c) + '$', 'i') },
            ],
          });
          if (doc) return doc;
        }
        if (Model === Admin || Model === Student || Model === Affiliate) {
          doc = await Model.findOne({
            $or: [
              { email: c },
              { email: new RegExp('^' + escapeRegex(c) + '$', 'i') },
            ],
          });
          if (doc) return doc;
        }
      }
      return null;
    }

    const Source = modelFor(fromRole);
    const Target = modelFor(toRole);
    const userDoc = await findAccount(Source, { id: userId, uname: username });
    if (!userDoc) {
      return res.status(404).json({
        success: false,
        message: `User not found in ${fromRole} accounts. They may already have been moved, or the username does not match.`,
      });
    }

    const uname = String(userDoc.username || username || '').trim();
    const email = (userDoc.email && String(userDoc.email).trim()) || '';
    const passwordHash = userDoc.passwordHash || userDoc.password || null;
    if (!uname) {
      return res.status(400).json({ success: false, message: 'Source account has no username' });
    }
    if (!passwordHash && (toRole === 'teacher' || toRole === 'student')) {
      return res.status(400).json({
        success: false,
        message: 'Cannot convert to teacher/student: source account has no password hash. Set a password first.',
      });
    }

    // Dual accounts (same person as teacher AND admin) are common for staff.
    // Never auto-delete the source when the target already exists — that is how
    // TeacherJean was orphaned (teacher removed, then admin→teacher failed).
    const existingTarget = await findAccount(Target, { uname, email: email || uname });
    if (existingTarget) {
      return res.status(409).json({
        success: false,
        message:
          `${uname} already has a ${toRole} account. ` +
          `Role change was cancelled to avoid deleting the ${fromRole} login. ` +
          `Use Suspend/Delete on the account you want to remove, or keep both roles.`,
      });
    }

    // Snapshot source before any write so we can restore if delete fails after create.
    const archivePayload = {
      fromRole,
      toRole,
      archivedAt: new Date(),
      source: userDoc.toObject ? userDoc.toObject() : userDoc,
    };
    try {
      await mongoose.connection.db.collection('rolechangearchives').insertOne(archivePayload);
    } catch (archErr) {
      console.warn('rolechangearchives insert failed (continuing):', archErr && archErr.message);
    }

    // Create target first, then delete source — avoids orphaning if create fails.
    const sharedName = {
      firstName: userDoc.firstName || '',
      lastName: userDoc.lastName || '',
      status: userDoc.status === 'suspended' ? 'suspended' : 'active',
    };

    let createdId = null;
    if (toRole === 'teacher') {
      const nameParts = String(userDoc.name || '').trim().split(/\s+/).filter(Boolean);
      const teacherFirst = sharedName.firstName || nameParts[0] || '';
      const teacherLast = sharedName.lastName || nameParts.slice(1).join(' ');
      const teacherId =
        (userDoc.teacherId && String(userDoc.teacherId).trim()) ||
        email ||
        uname;
      const teacherUsername = await availablePortalUsername(Teacher, {
        firstName: teacherFirst,
        name: userDoc.name,
        email: email || uname,
      });
      let referralCode = generateReferralCode();
      for (let i = 0; i < 4; i++) {
        const taken = await Teacher.findOne({ referralCode }).select('_id').lean();
        if (!taken) break;
        referralCode = generateReferralCode();
      }
      const created = await Teacher.create({
        teacherId,
        username: teacherUsername || uname,
        password: passwordHash,
        email: email || '',
        firstName: teacherFirst,
        lastName: teacherLast,
        nickname: userDoc.nickname || teacherFirst || uname,
        contact: userDoc.contact || userDoc.phone || '',
        status: sharedName.status === 'pending' || sharedName.status === 'inactive' ? 'active' : sharedName.status,
        hasGeneratedPassword: !!userDoc.hasGeneratedPassword,
        referralCode,
      });
      createdId = created._id;
    } else if (toRole === 'student') {
      const studentPayload = {
        username: uname,
        password: passwordHash,
        firstName: sharedName.firstName || userDoc.studentFirstName || '',
        lastName: sharedName.lastName || userDoc.studentLastName || '',
        status: sharedName.status,
        hasGeneratedPassword: !!userDoc.hasGeneratedPassword,
      };
      if (email) studentPayload.email = email;
      const created = await Student.create(studentPayload);
      createdId = created._id;
    } else if (toRole === 'admin') {
      const created = await Admin.create({
        username: uname,
        email: email || null,
        passwordHash: passwordHash,
        password: userDoc.password || null,
        firstName: sharedName.firstName,
        lastName: sharedName.lastName,
        status: sharedName.status,
        adminRole: 'admin_hr',
        hasGeneratedPassword: !!userDoc.hasGeneratedPassword,
      });
      createdId = created._id;
    }

    try {
      await Source.deleteOne({ _id: userDoc._id });
    } catch (delErr) {
      // Roll back the newly created target so we never leave a half-migrated user.
      console.error('Role change: failed to delete source after create; rolling back target', delErr);
      if (createdId) {
        await Target.findByIdAndDelete(createdId).catch(() => {});
      }
      return res.status(500).json({
        success: false,
        message: 'Role change failed while removing the old account. No changes were kept.',
      });
    }

    res.json({
      success: true,
      message: `${uname} is now a ${toRole}`,
    });
  } catch (err) {
    console.error('Error changing user role:', err);
    const msg = err && err.message ? String(err.message) : 'Failed to change user role';
    if (err && err.code === 11000) {
      const field = err.keyPattern ? Object.keys(err.keyPattern)[0] : '';
      const label = field === 'teacherId' ? 'teacher id' : field || 'username or email';
      return res.status(409).json({
        success: false,
        message: 'A user with this ' + label + ' already exists in the target role.',
      });
    }
    res.status(500).json({ success: false, message: msg });
  }
});

// Migration endpoint to add hasGeneratedPassword field to all users — admin only
router.post('/migrate-generated-password-field', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    // Update all teachers
    const teacherResult = await Teacher.updateMany(
      { hasGeneratedPassword: { $exists: false } },
      { $set: { hasGeneratedPassword: false } }
    );
    
    // Update all students
    const studentResult = await Student.updateMany(
      { hasGeneratedPassword: { $exists: false } },
      { $set: { hasGeneratedPassword: false } }
    );
    
    // Update all admins
    const adminResult = await Admin.updateMany(
      { hasGeneratedPassword: { $exists: false } },
      { $set: { hasGeneratedPassword: false } }
    );
    
    res.json({ 
      success: true, 
      message: 'Migration completed',
      teachersUpdated: teacherResult.modifiedCount,
      studentsUpdated: studentResult.modifiedCount,
      adminsUpdated: adminResult.modifiedCount
    });
  } catch (error) {
    console.error('Migration error:', error);
    res.status(500).json({ success: false, message: 'Migration failed' });
  }
});

// Test endpoint to set hasGeneratedPassword flag for testing — admin only
router.post('/test-set-generated-password', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    const { username, userType } = req.body;
    
    let user;
    if (userType === 'teacher') {
      user = await Teacher.findOne({ username });
    } else if (userType === 'student') {
      user = await Student.findOne({ username });
    } else {
      return res.status(400).json({ success: false, message: 'Invalid user type' });
    }
    
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }
    
    user.hasGeneratedPassword = true;
    await user.save();
    
    res.json({ 
      success: true, 
      message: `hasGeneratedPassword flag set to true for ${username}` 
    });
  } catch (error) {
    console.error('Error setting generated password flag:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

function changePasswordRole(req) {
  const u = req.user || {};
  const claimed = String(
    (req.body && req.body.userType) || u.userType || u.userRole || u.role || ''
  )
    .trim()
    .toLowerCase();
  if (claimed === 'teacher' || claimed === 'student' || claimed === 'admin') return claimed;
  if (u.teacherId || u.teacherMongoId) return 'teacher';
  if (u.studentId) return 'student';
  if (u.adminId || u.isAdmin === true) return 'admin';
  return '';
}

async function findChangePasswordAccount(role, u) {
  const or = [];
  const pushId = (val) => {
    if (val && mongoose.isValidObjectId(String(val))) or.push({ _id: String(val) });
  };
  if (role === 'teacher') {
    pushId(u.teacherMongoId);
    pushId(u.teacherId);
    if (u.teacherId) or.push({ teacherId: u.teacherId });
    if (u.username) {
      or.push({ username: u.username });
      or.push({ email: u.username });
    }
    return or.length ? Teacher.findOne({ $or: or }) : null;
  }
  if (role === 'student') {
    pushId(u.studentId);
    if (u.username) {
      or.push({ username: u.username });
      or.push({ email: u.username });
    }
    return or.length ? Student.findOne({ $or: or }) : null;
  }
  if (role === 'admin') {
    pushId(u.adminId);
    pushId(u.userId);
    if (u.username) or.push({ username: u.username });
    return or.length ? Admin.findOne({ $or: or }) : null;
  }
  return null;
}

function storedPasswordHash(user, role) {
  if (role === 'admin') return user.passwordHash || user.password || '';
  return user.password || '';
}

// Change password endpoint
router.post('/change-password', authenticateToken, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body || {};
    const role = changePasswordRole(req);

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ success: false, message: 'All fields are required' });
    }
    if (!role) {
      return res.status(400).json({ success: false, message: 'Invalid user type' });
    }
    if (!RESET_PASSWORD_REGEX.test(String(newPassword))) {
      return res.status(400).json({
        success: false,
        message: 'New password must be at least 8 characters long and contain uppercase, lowercase, a number, and a symbol',
      });
    }

    const user = await findChangePasswordAccount(role, req.user || {});
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const hash = storedPasswordHash(user, role);
    if (!hash) {
      const hasSocial = !!(user.authProviders && user.authProviders.length);
      if (hasSocial && role !== 'admin') {
        return res.status(400).json({
          success: false,
          code: 'USE_SET_PASSWORD',
          message: 'This account has no password yet. Use Set Password under Connected accounts.',
        });
      }
      return res.status(400).json({ success: false, message: 'Current password is incorrect' });
    }
    const isCurrentPasswordValid = await bcrypt.compare(String(currentPassword), hash);
    if (!isCurrentPasswordValid) {
      return res.status(400).json({ success: false, message: 'Current password is incorrect' });
    }
    const isNewPasswordSame = await bcrypt.compare(String(newPassword), hash);
    if (isNewPasswordSame) {
      return res.status(400).json({ success: false, message: 'New password must be different from current password' });
    }

    const hashedNewPassword = await bcrypt.hash(String(newPassword), role === 'admin' ? 12 : 10);
    if (role === 'admin') {
      user.passwordHash = hashedNewPassword;
      user.password = undefined;
      user.mustSetPassword = false;
    } else {
      user.password = hashedNewPassword;
    }
    user.hasGeneratedPassword = false;
    await user.save();

    res.json({ success: true, message: 'Password updated successfully' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

module.exports = router; 