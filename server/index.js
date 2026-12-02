// Sentry first (auto-instrumentation); no-op without SENTRY_DSN.
const { Sentry, isSentryEnabled } = require('./instrument');
require('dotenv').config();
// Patch Express to forward async handler rejections to error middleware (Sonar Reliability).
require('express-async-errors');
const express = require('express');
const compression = require('compression');
const helmet = require('helmet');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { db, connectDB, getDbConnectionInfo } = require('./db');

// Import route files
const authRoutes = require('./auth');
const teacherRoutes = require('./teacher');
const studentRoutes = require('./routes/studentRoutes');
const adminRoutes = require('./admin');
const adminPortalVideoRoutes = require('./adminPortalVideoRoutes');
const adminTrainingRoutes = require('./adminTrainingRoutes');
const teacherTrainingRoutes = require('./teacherTrainingRoutes');
const paymentRoutes = require('./payments');
const webhookRoutes = require('./webhooks');
const creditsRoutes = require('./credits.routes');
const publicAssessmentRoutes = require('./publicAssessmentRoutes');
const fileRoutes = require('./fileRoutes');
const announcementRoutes = require('./announcement');
const lessonRoutes = require('./lessons');
const classroomRecordingRouter = require('./classroomRecordingApi');
const applicationRoutes = require('./applications');
const bookingsSlotRoutes = require('./routes/bookings');
const slotsRoutes = require('./routes/slots');
const Booking = require('./models/Booking');
const { consumeReservedCreditForBooking } = require('./services/bookingCreditLedger');
const LessonMaterial = require('./models/LessonMaterial');
const Notification = require('./models/Notification');
const StudentNotification = require('./models/StudentNotification');
const { DateTime } = require('luxon');
// LessonSlides model removed - PPTX conversion still works but slides are not saved to database
const fs = require('fs');
// AdmZip removed - no longer needed for file conversion
const { verifyToken, requireTeacher, requireAdmin, verifyAdminApiAuth } = require('./authMiddleware');
const jwt = require('jsonwebtoken');
const { isTokenBlacklisted } = require('./services/jwtBlacklist');
const { assertJwtSecretForBoot, getJwtSecret } = require('./config/jwtSecret');
assertJwtSecretForBoot();
const SOCKET_AUTH_JWT_SECRET = getJwtSecret();
const {
  getClassroomEntryGate,
  getScheduledStartMs,
  currentEarlyEntryMinutes,
  cappedClassEndDate,
} = require('./services/classroomEntryWindow');
const { primeRedisConnection } = require('./utils/redisClient');
const { isMongoObjectId, isBsonOrCastIdError } = require('./utils/mongoObjectId');

const app = express();
// Reduce fingerprinting: hide Express signature header.
app.disable('x-powered-by');

// Reverse proxies (nginx, Cloud Run, etc.) send X-Forwarded-For. express-rate-limit validates that
// trust proxy is enabled when that header is present, or it throws ValidationError (see ERR_ERL_UNEXPECTED_X_FORWARDED_FOR).
const trustProxyRaw = process.env.TRUST_PROXY;
const trustProxyOff = trustProxyRaw === '0' || String(trustProxyRaw || '').toLowerCase() === 'false';
const trustProxyOn =
  trustProxyRaw === '1' ||
  String(trustProxyRaw || '').toLowerCase() === 'true' ||
  (!trustProxyOff && process.env.NODE_ENV !== 'production');
if (trustProxyOn) {
  app.set('trust proxy', 1);
}

/**
 * Gzip/deflate for JSON and text responses. Registered before other middleware and routes so
 * the compressor wraps outbound bodies. threshold=1024 skips tiny payloads. /socket.io is
 * excluded so long-polling / upgrades are not altered here (Nginx can still gzip static assets).
 */
app.use(
  compression({
    threshold: 1024,
    filter: (req, res) => {
      if (req.headers['x-no-compression']) return false;
      const p = String(req.path || req.url || '').split('?')[0];
      if (p.startsWith('/socket.io')) return false;
      // Auth / 2FA: avoid any proxy/client decompression edge-cases
      // (some Brotli setups + intermediaries can break login flows and cause 401s).
      if (p.startsWith('/api/auth') || p.includes('/api/auth/')) return false;
      return compression.filter(req, res);
    },
  })
);

/** Comma-separated full origins (https://...) from env — merged into allowedOrigins. */
function parseCorsOriginUrls(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.includes('://'));
}

/**
 * Exact browser Origin strings allowed for credentialed CORS (production + local dev).
 * Add full URLs only; optional FRONTEND_URL / CORS_ORIGINS (comma-separated URLs) extend the list.
 */
function buildAllowedOrigins() {
  const list = [
    'https://remoedph.com',
    'https://www.remoedph.com',
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173',
    process.env.FRONTEND_URL,
    ...parseCorsOriginUrls(process.env.CORS_ORIGINS || process.env.ALLOWED_ORIGINS || ''),
  ];
  const normalized = list
    .filter(Boolean)
    .map((s) => String(s).trim().replace(/\/$/, ''));
  return [...new Set(normalized)];
}

const allowedOrigins = buildAllowedOrigins();

/** Same-origin / curl (no Origin header), exact list match, localhost any port, or dev tunnels. */
function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (allowedOrigins.indexOf(origin) !== -1) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1') return true;
    if (process.env.FRONTEND_URL) {
      const allowedHost = new URL(process.env.FRONTEND_URL).hostname.toLowerCase();
      if (host === allowedHost) return true;
    }
    if (host.endsWith('.devtunnels.ms')) return true;
  } catch {
    return false;
  }
  return false;
}

const corsOptions = {
  origin(origin, cb) {
    if (isAllowedOrigin(origin)) return cb(null, true);
    return cb(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
};

// Secure HTTP headers. CSP disabled so existing static HTML + inline handlers keep working during migration.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    // Chat apps load the homepage picture from another site. same-origin hides it.
    crossOriginResourcePolicy: { policy: 'cross-origin' },
  })
);
const http = require('http').createServer(app);
const { Server } = require('socket.io');
// Keep the connection alive
const io = new Server(http, {
  cors: {
    origin(origin, cb) {
      if (isAllowedOrigin(origin)) return cb(null, true);
      return cb(new Error('Not allowed by Socket.IO CORS'));
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    credentials: true,
  },
  transports: ['polling', 'websocket'],
  maxHttpBufferSize: 15 * 1024 * 1024, // 15 MB limit (accounts for base64 encoding overhead: 10MB raw ≈ 13.3MB base64)
  pingInterval: 25000,
  pingTimeout: 60000
});
const realtime = require('./realtime');
realtime.setIo(io);
// Do NOT hardcode 5000 or 3000
const PORT = process.env.PORT || 8080;

// Store chat history for each room (memory + classroom_chats until the class ends)
const chatHistory = new Map();
const chatLanguage = require('../public/js/chat-language-filter');
const classroomChatStore = require('./services/classroomChatStore');

async function ensureClassroomChatLoaded(room) {
  if (!room || chatHistory.has(room)) return;
  try {
    const saved = await classroomChatStore.loadRoom(room);
    if (saved.length) chatHistory.set(room, saved);
  } catch (err) {
    console.warn('[classroom-chat] load failed:', err.message || err);
  }
}

function rememberClassroomChat(room) {
  if (!room || !chatHistory.has(room)) return;
  classroomChatStore.saveRoom(room, chatHistory.get(room)).catch((err) => {
    console.warn('[classroom-chat] save failed:', err.message || err);
  });
}

function forgetClassroomChat(room) {
  if (!room) return;
  chatHistory.delete(room);
  classroomChatStore.deleteRoom(room).catch((err) => {
    console.warn('[classroom-chat] delete failed:', err.message || err);
  });
}

function chatRoleOfSocket(sock) {
  if (!sock) return '';
  if (sock.userType) return sock.userType;
  const sess = userSessions.get(sock.id);
  return (sess && sess.userType) || '';
}

function emitChatHistoryToSocket(socket, room) {
  if (!chatHistory.has(room)) return;
  const role = chatRoleOfSocket(socket);
  socket.emit(
    'chat-history',
    chatHistory.get(room).map((m) => chatLanguage.payloadForRole(m, role))
  );
}

function broadcastChatMessage(ioRef, room, stored) {
  const ids = ioRef.sockets.adapter.rooms.get(room);
  if (!ids) return;
  ids.forEach((id) => {
    const sock = ioRef.sockets.sockets.get(id);
    if (!sock) return;
    sock.emit('chat-message', chatLanguage.payloadForRole(stored, chatRoleOfSocket(sock)));
  });
}

// Store user information for attendance tracking
const userSessions = new Map(); // socketId -> { room, userType, userId, username }
// A brief socket drop must not look like the person left the class.
const PEER_LEAVE_GRACE_MS = 20000;
const pendingPeerLeave = new Map(); // room|userType -> timeout

function roomHasRole(room, userType) {
  const ids = io.sockets.adapter.rooms.get(room);
  if (!ids) return false;
  for (const id of ids) {
    const info = userSessions.get(id);
    if (info && info.userType === userType) return true;
  }
  return false;
}

function cancelPeerLeave(room, userType) {
  if (!room || !userType || userType === 'observer') return;
  const key = room + '|' + userType;
  const timer = pendingPeerLeave.get(key);
  if (!timer) return;
  clearTimeout(timer);
  pendingPeerLeave.delete(key);
}

function schedulePeerLeave(room, userType, username) {
  if (!room || !userType || userType === 'observer') return;
  const key = room + '|' + userType;
  if (pendingPeerLeave.has(key)) clearTimeout(pendingPeerLeave.get(key));
  const timer = setTimeout(() => {
    pendingPeerLeave.delete(key);
    if (roomHasRole(room, userType)) return;
    io.to(room).emit('user-left', {
      userType,
      username,
      message: `${username} has left the classroom`
    });
  }, PEER_LEAVE_GRACE_MS);
  pendingPeerLeave.set(key, timer);
}
const mediaControlStateByRoom = new Map(); // room -> { audio, video }
const classroomSettingsByRoom = new Map(); // room -> { videosAllowed, penAllowed }
const roomPresentationSlide = new Map(); // room -> last teacher slide, replayed when a student rejoins

function presentationSlidePayload(data) {
  if (!data || !data.room) return null;
  const idx = data.slideIndex != null ? data.slideIndex : data.currentSlideIndex;
  if (idx == null || Number.isNaN(Number(idx))) return null;
  return {
    currentSlideIndex: data.currentSlideIndex != null ? data.currentSlideIndex : idx,
    slideIndex: Number(idx),
    page: data.page != null ? data.page : Number(idx) + 1,
    materialId: data.materialId,
    slideUrl: data.slideUrl || null,
    totalSlides: data.totalSlides != null ? data.totalSlides : null,
    renderMode: data.renderMode || null,
    room: data.room,
    savedAt: Date.now(),
  };
}

function broadcastPresentationSlide(socket, data) {
  const slidePayload = presentationSlidePayload(data);
  if (!slidePayload) return;
  const prev = roomPresentationSlide.get(slidePayload.room);
  const same =
    prev &&
    String(prev.materialId || '') === String(slidePayload.materialId || '') &&
    Number(prev.slideIndex) === Number(slidePayload.slideIndex) &&
    Date.now() - (prev.savedAt || 0) < 400;
  roomPresentationSlide.set(slidePayload.room, slidePayload);
  if (same) return;
  socket.to(slidePayload.room).emit('presentation-slide-changed', slidePayload);
}
const pendingClassroomSettingsBySocket = new Map(); // socketId -> { videosAllowed, penAllowed }

function defaultClassroomSettings() {
  return { videosAllowed: true, penAllowed: true };
}

function applyClassroomSettings(room, partial, ioRef) {
  const prev = classroomSettingsByRoom.get(room) || defaultClassroomSettings();
  const next = Object.assign(defaultClassroomSettings(), prev);
  if (partial && typeof partial.videosAllowed === 'boolean') {
    next.videosAllowed = partial.videosAllowed;
  }
  if (partial && typeof partial.penAllowed === 'boolean') {
    next.penAllowed = partial.penAllowed;
  }
  classroomSettingsByRoom.set(room, next);
  const payload = Object.assign({ room }, next);
  if (ioRef && room) {
    ioRef.to(room).emit('classroom-settings', payload);
  }
  return payload;
}

function pickPendingClassroomPartial(joinData, pending) {
  const partial = {};
  if (joinData && typeof joinData.videosAllowed === 'boolean') {
    partial.videosAllowed = joinData.videosAllowed;
  } else if (pending && typeof pending.videosAllowed === 'boolean') {
    partial.videosAllowed = pending.videosAllowed;
  }
  if (joinData && typeof joinData.penAllowed === 'boolean') {
    partial.penAllowed = joinData.penAllowed;
  } else if (pending && typeof pending.penAllowed === 'boolean') {
    partial.penAllowed = pending.penAllowed;
  }
  return partial;
}

function flushPendingClassroomSettings(socket, room, userType, joinData, ioRef) {
  if (userType !== 'teacher' || !room) return;
  const pending = pendingClassroomSettingsBySocket.get(socket.id);
  pendingClassroomSettingsBySocket.delete(socket.id);
  const partial = pickPendingClassroomPartial(joinData, pending);
  if (Object.keys(partial).length) {
    applyClassroomSettings(room, partial, ioRef);
  }
}
const whiteboardStateByRoom = new Map(); // room -> { active, strokes }
const WB_STROKE_CAP = 2000;
function getWbState(room) {
  if (!whiteboardStateByRoom.has(room)) {
    whiteboardStateByRoom.set(room, { active: false, strokes: [] });
  }
  return whiteboardStateByRoom.get(room);
}


// Store REST API signaling messages
const signalingMessages = new Map(); // room -> [messages]

/** Cap Map size by removing oldest inserted keys (prevents unbounded growth). */
function capMapSize(map, maxEntries) {
  if (!map || typeof map.size !== 'number') return;
  const max = Math.max(1, Number(maxEntries) || 1);
  while (map.size > max) {
    const firstKey = map.keys().next().value;
    if (firstKey === undefined) break;
    map.delete(firstKey);
  }
}

// Lesson materials are now stored in database (LessonMaterial model)
// Keep in-memory cache for quick access during active sessions
const lessonMaterialsByRoom = new Map(); // room -> [{ id, name, type, size, data, uploader, uploadedAt }]

// Add a minimal startup endpoint FIRST - responds immediately
app.get('/startup', (req, res) => {
  res.json({ 
    status: 'starting', 
    message: 'Server is initializing',
    timestamp: new Date().toISOString()
  });
});

// Middleware — CORS + OPTIONS preflight (browsers send OPTIONS before credentialed POST /api/auth/*).
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

/**
 * Large JSON to verify Content-Encoding: gzip in DevTools (Network tab).
 * Always registered so it works when NODE_ENV=production (common local .env / hosting).
 * Set DISABLE_COMPRESSION_DEBUG=1 to remove this endpoint.
 */
if (process.env.DISABLE_COMPRESSION_DEBUG !== '1') {
  app.get('/api/debug/compression-check', (req, res) => {
    const row = (i) => ({ i, pad: 'x'.repeat(128) });
    res.json({
      ok: true,
      hint: 'Response should exceed 1KB and show gzip when client sends Accept-Encoding: gzip',
      rows: Array.from({ length: 64 }, (_, i) => row(i)),
    });
  });
}

// Keep raw body for PayMongo webhook signature verification.
app.use('/api/webhooks/paymongo', express.raw({ type: 'application/json' }));
app.use('/api/webhooks/hitpay', express.raw({ type: 'application/json' }));
app.use('/api/webhooks/meta', express.json({
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));

// Large JSON bodies: legacy lesson uploads may still send small base64 payloads.
// PPTX / large files should use multipart (disk) — see lessons.js upload-file.
const jsonBodyLimit = process.env.JSON_BODY_LIMIT || '80mb';
app.use(express.json({ limit: jsonBodyLimit }));
app.use(express.urlencoded({ extended: true, limit: jsonBodyLimit }));
app.use(bodyParser.json({ limit: jsonBodyLimit }));
app.use(bodyParser.urlencoded({ extended: true, limit: jsonBodyLimit }));

const { apiLatencyMiddleware } = require('./middleware/apiLatencyTracker');
app.use(apiLatencyMiddleware);

const session = require('express-session');
const rateLimit = require('express-rate-limit');
const { getAdminLoginPathSegment } = require('./utils/adminRouteConfig');
const { sessionCookieBase } = require('./config/authTokens');
const { postApiLogout } = require('./logoutApi');
const { noStoreProtectedResponse } = require('./middleware/noStoreProtected');

const sessionSecret =
  process.env.SESSION_SECRET ||
  process.env.JWT_SECRET ||
  crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn('⚠️ SESSION_SECRET is not set; falling back to JWT_SECRET or a random value (sessions reset if random).');
}

app.use(
  session({
    name: 'remoed.admin.sid',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: sessionCookieBase(),
  })
);

app.post('/api/logout', postApiLogout);

// Obfuscated admin login HTML (blocks legacy /admin-login URLs; access via RBAC + 2FA after sign-in)
const adminLoginHtmlPath = path.join(__dirname, '../public/admin-login.html');
const adminLoginPathSeg = getAdminLoginPathSegment();
app.get(['/admin-login', '/admin-login.html'], (req, res) => {
  res
    .status(404)
    .type('html')
    .send(
      '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Not found</title></head><body><h1>Not found</h1></body></html>'
    );
});
app.get(`/${adminLoginPathSeg}`, (req, res) => {
  res.sendFile(adminLoginHtmlPath);
});
const admin2faSetupHtmlPath = path.join(__dirname, '../public/admin-2fa-setup.html');
app.get('/admin/2fa-setup', (req, res) => {
  res.sendFile(admin2faSetupHtmlPath);
});
const admin2faVerifyHtmlPath = path.join(__dirname, '../public/admin-2fa-verify.html');
app.get('/admin/2fa-verify', (req, res) => {
  res.sendFile(admin2faVerifyHtmlPath);
});
// super-monitor.html is served from static /admin like other admin pages (no session-only gate).
// Client checks super_admin; GET /api/admin/system-stats enforces requireSuperAdminDb so JWT-only sessions still work.
console.log(`🔐 Admin login page path: /${adminLoginPathSeg} (set ADMIN_LOGIN_PATH in .env for production)`);

const adminRouterLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: Number(process.env.ADMIN_API_RATE_LIMIT_MAX || 3000),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many admin API requests from this IP. Please try again later.' },
});

// Ensure PDF.js assets are available under public/vendor/pdfjs
const ensurePdfjsAssets = () => {
  const pdfjsSourceDirs = [
    path.join(__dirname, '../node_modules/pdfjs-dist/build'),
    path.join(__dirname, '../node_modules/pdfjs-dist/legacy/build')
  ];
  const pdfjsDestDir = path.join(__dirname, '../public/vendor/pdfjs');
  const assetNames = ['pdf.min.mjs', 'pdf.worker.min.mjs'];

  try {
    if (!fs.existsSync(pdfjsDestDir)) {
      fs.mkdirSync(pdfjsDestDir, { recursive: true });
    }

    assetNames.forEach((assetName) => {
      const destPath = path.join(pdfjsDestDir, assetName);
      if (fs.existsSync(destPath)) {
        return;
      }

      const sourceDir = pdfjsSourceDirs.find((dir) => fs.existsSync(path.join(dir, assetName)));
      if (!sourceDir) {
        console.warn(`⚠️ PDF.js asset not found: ${assetName}`);
        return;
      }

      fs.copyFileSync(path.join(sourceDir, assetName), destPath);
    });
  } catch (error) {
    console.warn('⚠️ Failed to prepare PDF.js assets:', error);
  }
};

ensurePdfjsAssets();

// Serve PDF.js assets from node_modules to avoid third-party CDN warnings
app.use('/vendor/pdfjs', express.static(path.join(__dirname, '../node_modules/pdfjs-dist/build')));

// Auth-gated uploads (no public static directory listing / anonymous file fetch).
// Public marketing avatars under teacher-profiles remain readable without a token.
const { uploadsAccessHandlers } = require('./middleware/uploadsAccess');
app.get(['/uploads', '/uploads/*', '/api/media', '/api/media/*'], ...uploadsAccessHandlers);
app.head(['/uploads', '/uploads/*', '/api/media', '/api/media/*'], ...uploadsAccessHandlers);

// Public student/teacher login portal (NOT under /admin)
const portalLoginDir = path.join(__dirname, '../login');
app.use('/login', express.static(portalLoginDir));
app.get(['/login', '/login/'], noStoreProtectedResponse, (req, res) => {
  res.sendFile(path.join(portalLoginDir, 'index.html'));
});

// Serve admin static assets under /admin to avoid relative-path MIME issues
// IMPORTANT: keep /admin for admin portal assets only — do not serve directory index files here.
app.get(['/admin', '/admin/', '/admin/index.html'], noStoreProtectedResponse, (req, res) => {
  res.status(404).type('html').send('<!doctype html><html><head><meta charset="utf-8"><title>Not found</title></head><body><h1>Not found</h1></body></html>');
});
// Admin UI (including hub iframes) must not be HTTP-cached: stale HTML/JS causes iframe parse errors.
app.use('/admin', noStoreProtectedResponse, express.static(path.join(__dirname, '../public'), { index: false }));

// Public probes — register BEFORE any /api router that applies auth (e.g. fileRoutes verifyToken).
// Cloud Run + GitHub Actions smoke tests hit these without a JWT.
app.get('/healthz', async (req, res) => {
  try {
    if (!db || db.readyState !== 1 || !db.db) {
      return res.status(503).json({ ok: false });
    }
    await db.db.admin().ping();
    return res.status(200).json({ ok: true });
  } catch (_err) {
    return res.status(503).json({ ok: false });
  }
});

app.get('/api/health', (req, res) => {
  try {
    const dbInfo = getDbConnectionInfo();
    const dbUp = db.readyState === 1;
    const production = String(process.env.NODE_ENV || '').toLowerCase() === 'production';
    const payload = {
      status: dbUp ? 'OK' : production ? 'UNAVAILABLE' : 'OK',
      message: dbUp ? 'Server is running' : 'Server is running (database disconnected)',
      database: dbUp ? 'Connected' : 'Disconnected',
      databaseMode: dbInfo.mode,
      databaseTarget: dbInfo.target,
      databaseName: dbInfo.database,
      port: PORT,
      timestamp: new Date().toISOString(),
    };
    if (production && !dbUp) {
      return res.status(503).json(payload);
    }
    res.json(payload);
  } catch (error) {
    res.status(500).json({
      status: 'ERROR',
      message:
        process.env.NODE_ENV === 'production'
          ? 'Internal server error'
          : String(error && error.message ? error.message : 'Internal server error'),
      timestamp: new Date().toISOString(),
    });
  }
});

app.get('/api', (req, res) => {
  try {
    res.json({
      status: 'OK',
      message: 'API is running',
      version: '1.0.0',
      endpoints: {
        health: '/api/health',
        auth: '/api/auth',
        teacher: '/api/teacher',
        student: '/api/student',
        admin: '/api/admin',
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({
      status: 'ERROR',
      message:
        process.env.NODE_ENV === 'production'
          ? 'Internal server error'
          : String(error && error.message ? error.message : 'Internal server error'),
      timestamp: new Date().toISOString(),
    });
  }
});

// API Routes (no-store on role-protected APIs)
app.use('/api/auth', noStoreProtectedResponse, authRoutes);
app.use('/api/teacher', noStoreProtectedResponse, teacherRoutes);
app.use('/api/teacher', noStoreProtectedResponse, require('./classroomSosRoutes').teacherSosRouter);
app.use('/api/teacher/training', noStoreProtectedResponse, teacherTrainingRoutes);
{
  const landingHandler =
    typeof teacherRoutes.publicLandingHandler === 'function'
      ? teacherRoutes.publicLandingHandler
      : (req, res) => {
          console.error(
            '[api/teachers/landing] teacherRoutes.publicLandingHandler missing — use current server/teacher.js and restart Node'
          );
          res.status(503).json({
            error: 'Teachers landing API unavailable',
            hint: 'Restart the API server after updating server/teacher.js (needs publicLandingHandler).',
          });
        };
  app.get('/api/teachers/landing', landingHandler);
}
app.use('/api/bookings', noStoreProtectedResponse, bookingsSlotRoutes);
app.use('/api/slots', noStoreProtectedResponse, slotsRoutes);
app.use('/api/student', noStoreProtectedResponse, studentRoutes);
app.use('/api/affiliate', noStoreProtectedResponse, require('./affiliate'));
app.use('/api/trials', noStoreProtectedResponse, require('./routes/trials'));
{
  const { gardenRouter, playRouter, sharePageRouter, gardenAdminRouter } = require('./garden').buildRouters();
  app.use('/api/garden', noStoreProtectedResponse, gardenRouter);
  app.use('/api/play-learn', noStoreProtectedResponse, playRouter);
  app.use('/share', sharePageRouter);
  app.use('/api/admin/garden-credits', noStoreProtectedResponse, gardenAdminRouter);
}
app.use('/api/leaderboard', noStoreProtectedResponse, require('./routes/leaderboard'));
/**
 * WebRTC ICE servers for live-classroom.html (public: no Bearer on the classroom fetch).
 * Registered before the `/api` routers that run verifyToken for every path.
 * STUN for NAT discovery; TURN relays when P2P fails.
 * Optional: TURN_URL (comma-separated allowed), TURN_USERNAME, TURN_CREDENTIAL in .env.
 */
app.get('/api/rtc-config', async (req, res) => {
  const iceServers = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];

  const turnUrls = String(process.env.TURN_URL || '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  if (turnUrls.length) {
    const server = { urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls };
    const user = String(process.env.TURN_USERNAME || '').trim();
    if (user) {
      server.username = user;
      server.credential = String(process.env.TURN_CREDENTIAL || '');
    }
    iceServers.push(server);
  }

  // Hosted relay (Cloudflare Realtime TURN) works through networks that block our own TURN port.
  let hostedCount = 0;
  try {
    const hosted = await require('./services/hostedTurn').getHostedTurnServers();
    hostedCount = hosted.length;
    hosted.forEach((s) => iceServers.push(s));
  } catch (_e) { /* never fail the classroom config */ }

  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json({ iceServers, turnConfigured: turnUrls.length > 0 || hostedCount > 0 });
});

// Public: Microsoft PowerPoint viewer pulls the lesson deck with a signed per-file token.
app.get(
  '/api/office-viewer/presentation/:fileId/:token/:name',
  rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false }),
  require('./officeViewerRoutes').officeViewerPresentationHandler
);

// Public teacher application form: POST /api/applications
app.use('/api', applicationRoutes);
// Must be before /api/admin: same path prefix /api/admin/... is otherwise swallowed by adminRoutes → 404
app.use('/api', noStoreProtectedResponse, classroomRecordingRouter);
// Main admin router MUST run before portal-video routes: portal router applies admin-only auth to every
// request, which blocked public GET /api/admin/teacher-rate (teacher Teaching Fee page).
// Teacher training LMS: mount BEFORE adminRoutes so /training/* is not run through
// admin.js RBAC fallthrough (which can break PUT/POST under some tunnel setups).
const adminApiCombined = express.Router();
adminApiCombined.use('/training', adminTrainingRoutes);
adminApiCombined.use('/admin-fee', require('./adminFeeRoutes'));
adminApiCombined.use('/affiliate-payroll', require('./affiliatePayrollRoutes'));
adminApiCombined.use(require('./adminRbacRoutes'));
adminApiCombined.use(require('./siteSettingsRoutes'));
adminApiCombined.use(require('./siteContentRoutes').adminRouter);
adminApiCombined.use(require('./classroomSosRoutes').adminSosRouter);
adminApiCombined.use('/level-assessments', require('./routes/levelAssessments'));
adminApiCombined.use('/money-split', require('./moneySplitRoutes'));
adminApiCombined.use('/payouts', require('./routes/payouts').adminRouter);
app.use('/api/payouts', noStoreProtectedResponse, require('./routes/payouts').teacherRouter);
adminApiCombined.use(adminRoutes);
adminApiCombined.use(adminPortalVideoRoutes);
app.use('/api/admin/marketing', noStoreProtectedResponse, require('./routes/marketingAi'));
app.use('/api/admin/growth', noStoreProtectedResponse, require('./growth/routes'));
app.use('/api/marketing', noStoreProtectedResponse, require('./growth/marketingRoutes'));
app.use('/api/admin', noStoreProtectedResponse, adminRouterLimiter, adminApiCombined);
app.use('/api/payments', paymentRoutes);
app.use('/api/subscriptions', noStoreProtectedResponse, require('./routes/subscriptions'));
app.use('/api/webhooks/hitpay', require('./routes/hitpayWebhook'));
const growthInbox = require('./growth/inboxRoutes');
app.use('/api/webhooks', growthInbox.metaRouter);
app.post('/api/webhooks/brevo', async (req, res) => {
  try {
    await require('./growth/brevo').recordBrevoEvent(req.body || {});
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false });
  }
});
app.use('/api/public', growthInbox.chatRouter);
app.use('/api/webhooks', webhookRoutes);
app.use('/api/credits', noStoreProtectedResponse, adminRouterLimiter, creditsRoutes);
app.use('/api/public', require('./siteContentRoutes').publicRouter);
app.use('/api/public', require('./fxRatesRoutes'));
app.use('/api/public', publicAssessmentRoutes);
app.use('/api/public', require('./skillAssessmentRoutes'));
app.use('/api/public', require('./lessonFocusRoutes'));
app.use('/api/public', require('./routes/referralClickPublic'));
app.use('/api/files', fileRoutes);
app.use('/api/upload', fileRoutes); // Add alias for upload endpoint
app.use('/api', announcementRoutes); // Mount announcement routes directly under /api
app.use('/api', fileRoutes); // Add direct access to file routes (moved after announcement routes)
app.use('/api/lessons', noStoreProtectedResponse, lessonRoutes);

const { findActivePassedInvitation, inviteErrorMessage, applicantPayload, canShowSignupPage } = require('./utils/teacherInvitation');

function sendInviteErrorPage(res, reason, customMessage) {
  const message = customMessage || inviteErrorMessage(reason);
  const safe = String(message)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  res.status(404).type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Invitation unavailable — RemoEdPH</title>
  <link rel="icon" href="/images/remoed-favicon.png" type="image/png" sizes="any" />
  <style>
    body { font-family: system-ui, sans-serif; margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #f4f4f5; color: #18181b; }
    .box { background: #fff; padding: 1.5rem 2rem; border-radius: 12px; box-shadow: 0 4px 24px rgba(0,0,0,.08); max-width: 28rem; text-align: center; }
    p { margin: 0 0 1rem; line-height: 1.5; }
    a { color: #1ca7e7; }
  </style>
</head>
<body>
  <div class="box">
    <p>${safe}</p>
    <p><a href="/">Back to RemoEdPH</a></p>
  </div>
</body>
</html>`);
}

function sendTeacherSignupPage(res, bootstrap) {
  const filePath = path.join(__dirname, '../public/teacher-signup.html');
  let html = fs.readFileSync(filePath, 'utf8');
  const payload = bootstrap && typeof bootstrap === 'object' ? bootstrap : null;
  const json = JSON.stringify(payload).replace(/</g, '\\u003c');
  html = html.replace('__TEACHER_SIGNUP_BOOTSTRAP__', json);
  res.type('html').send(html);
}

// Protected teacher signup route: requires a valid invitation token in URL.
app.get('/teacher-signup', async (req, res) => {
  try {
    const found = await findActivePassedInvitation(req.query.invitation);
    if (!canShowSignupPage(found)) {
      return sendInviteErrorPage(res, found.reason);
    }
    return sendTeacherSignupPage(res, {
      alreadyUsed: found.reason === 'used',
      expired: found.reason === 'expired',
      applicant: applicantPayload(found.application, found.invitation),
    });
  } catch (error) {
    console.error('Protected /teacher-signup route failed:', error);
    return sendInviteErrorPage(res, 'invalid');
  }
});

// Prevent bypassing invitation checks via direct file URL.
app.get('/teacher-signup.html', (req, res) => sendInviteErrorPage(res, 'missing'));

// Public teacher register is closed — accounts are created only from a passed invitation.
app.get(['/teacher-register', '/teacher-register.html'], (req, res) => {
  return sendInviteErrorPage(
    res,
    'not_passed',
    'Teacher accounts are invitation-only. Use the sign-up link from your passed-applicant email.'
  );
});

/**
 * Entry page for passed applicants (email links with ?appId= + invitation).
 * If `invitation` is present, it must match a valid unused invite for a passed application (same as /teacher-signup).
 * If only `appId` is present, the static page resolves an invite via /api/auth/teacher-signup/invitation-by-application.
 */
app.get('/register.html', async (req, res) => {
  try {
    const token = String(req.query.invitation || '').trim();
    const appIdFromQuery = String(req.query.appId || '').trim();
    if (!token && !appIdFromQuery) {
      return res.redirect('/');
    }
    if (token) {
      const found = await findActivePassedInvitation(token);
      if (!canShowSignupPage(found)) {
        return sendInviteErrorPage(res, found.reason);
      }
      if (appIdFromQuery && found.application && String(found.application._id) !== appIdFromQuery) {
        return sendInviteErrorPage(res, 'invalid');
      }
    }
    return res.sendFile(path.join(__dirname, '../public/register.html'));
  } catch (error) {
    console.error('GET /register.html failed:', error);
    return sendInviteErrorPage(res, 'invalid');
  }
});

// Public teacher application form (React build output).
const applicationFormDist = path.join(__dirname, '../application-form/dist');
const applicationFormAssets = path.join(applicationFormDist, 'assets');
app.use('/assets', express.static(applicationFormAssets));
app.get('/application-form', noStoreProtectedResponse, (req, res) => {
  return res.sendFile(path.join(applicationFormDist, 'index.html'));
});

// Main marketing SPA (Vite + React). Build: npm run client:build
const clientDist = path.join(__dirname, '../client/dist');
const clientIndex = path.join(clientDist, 'index.html');
if (fs.existsSync(clientIndex)) {
  app.get('/app', noStoreProtectedResponse, (req, res) => res.redirect(301, '/app/'));
  const appFaviconPng = path.join(clientDist, 'favicon.png');
  const publicFaviconPng = path.join(__dirname, '../public/images/remoed-favicon.png');
  app.get('/app/favicon.ico', noStoreProtectedResponse, (req, res) => {
    const file = fs.existsSync(appFaviconPng) ? appFaviconPng : publicFaviconPng;
    if (!fs.existsSync(file)) {
      return res.status(404).end();
    }
    res.type('image/png');
    res.set('Cache-Control', 'public, max-age=604800, immutable');
    res.sendFile(file);
  });
  app.use('/app', noStoreProtectedResponse, express.static(clientDist));
  app.use('/app', noStoreProtectedResponse, (req, res) => {
    res.sendFile(clientIndex);
  });
}

/** Repo-root `public/` folder (not `server/public` — that path would be wrong for this layout). */
const publicDir = path.join(__dirname, '..', 'public');
const protectedHtmlFiles = new Set([
  'student-dashboard.html',
  'student-booking-history.html',
  'student-book.html',
  'teacher-dashboard.html',
  'student-profile.html',
  'student-learning-journey.html',
  'student-virtual-garden.html',
  'teacher-profile.html',
  'teacher-view-profile.html',
]);
try {
  fs.readdirSync(publicDir).forEach((name) => {
    // Admin + teacher portal HTML must never be sticky-cached (dev tunnels / Back button
    // otherwise serve stale scripts until a hard refresh).
    // Skip legacy login stubs — they redirect to unified /login/.
    if (/^(admin|teacher)-.*\.html$/i.test(name) && !/^(teacher-login|student-login)\.html$/i.test(name)) {
      protectedHtmlFiles.add(name);
    }
  });
} catch (e) {
  /* ignore */
}

// Prefer 302 redirect over serving stub HTML for legacy login URLs
protectedHtmlFiles.delete('teacher-login.html');
protectedHtmlFiles.delete('student-login.html');

app.get('/legal/student-privacy', (req, res) => {
  res.sendFile(path.join(publicDir, 'legal', 'student-privacy.html'));
});
app.get('/legal/terms', (req, res) => {
  res.sendFile(path.join(publicDir, 'legal', 'terms.html'));
});
app.get('/teacher/emergency-guidelines', (req, res) => {
  res.sendFile(path.join(publicDir, 'teacher-emergency-guidelines.html'));
});

protectedHtmlFiles.forEach((htmlName) => {
  app.get(`/${htmlName}`, noStoreProtectedResponse, (req, res) => {
    res.sendFile(path.join(publicDir, htmlName));
  });
});

// Legacy login pages → unified login page
app.get(
  ['/student-login', '/student-login.html', '/teacher-login', '/teacher-login.html'],
  noStoreProtectedResponse,
  (req, res) => {
    res.redirect(302, '/login/');
  }
);

// Legacy manual student payment form → PayMongo Credits checkout only
app.get(['/student-payment', '/student-payment.html'], noStoreProtectedResponse, (req, res) => {
  res.redirect(301, '/student-credits.html');
});

// Back-compat: old unified login path
app.get(['/login.html'], noStoreProtectedResponse, (req, res) => {
  res.redirect(302, '/login/');
});

// Browsers request /favicon.ico by default; serve site logo PNG.
const faviconPngPath = path.join(publicDir, 'images', 'remoed-favicon.png');
app.get('/favicon.ico', (req, res) => {
  if (!fs.existsSync(faviconPngPath)) {
    return res.status(404).end();
  }
  res.type('image/png');
  res.set('Cache-Control', 'public, max-age=604800, immutable');
  res.sendFile(faviconPngPath);
});

// Homepage share cards: the picture URL must use the same host as the link (www or apex).
function sendLandingHtml(req, res) {
  const host = String(req.headers.host || 'remoedph.com').split(',')[0].trim();
  const origin = 'https://' + host.replace(/:\d+$/, '');
  const file = path.join(publicDir, 'index.html');
  let html = fs.readFileSync(file, 'utf8');
  html = html.replaceAll('https://remoedph.com', origin);
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  res.type('html');
  res.send(html);
}
app.get(['/', '/index.html'], sendLandingHtml);

app.get('/signup', (req, res) => {
  const q = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  res.redirect(302, '/student-register.html' + q);
});

/** Affiliate marketing alias → assessment funnel; keeps ?ref= for referral-tracking.js */
app.get(['/enroll', '/enroll/'], (req, res) => {
  const params = new URLSearchParams();
  Object.keys(req.query || {}).forEach((key) => {
    const val = req.query[key];
    if (Array.isArray(val)) val.forEach((v) => params.append(key, v));
    else if (val != null) params.append(key, String(val));
  });
  const q = params.toString();
  res.redirect(302, '/index.html' + (q ? `?${q}` : '') + '#assessment');
});

app.get('/badges/:id', async (req, res) => {
  try {
    const svc = require('./services/studentReferralService');
    const badge = await svc.publicBadgeById(req.params.id);
    if (!badge) return res.status(404).type('html').send('<!DOCTYPE html><title>Badge</title><p>Badge not found.</p>');
    res.set('Cache-Control', 'public, max-age=300');
    res.type('html').send(svc.renderBadgePage(badge));
  } catch (err) {
    console.error('GET /badges/:id', err);
    res.status(500).type('html').send('<!DOCTYPE html><title>Badge</title><p>Could not load this badge.</p>');
  }
});

app.get('/u/:username', async (req, res) => {
  try {
    const svc = require('./services/studentReferralService');
    const profile = await svc.publicProfileBadges(req.params.username);
    if (!profile) return res.status(404).type('html').send('<!DOCTYPE html><title>Profile</title><p>Profile not available.</p>');
    res.set('Cache-Control', 'public, max-age=60');
    res.type('html').send(svc.renderPublicProfile(profile));
  } catch (err) {
    console.error('GET /u/:username', err);
    res.status(500).type('html').send('<!DOCTYPE html><title>Profile</title><p>Could not load this profile.</p>');
  }
});

// Debug and test HTML must not be reachable in production.
app.use((req, res, next) => {
  if (String(process.env.NODE_ENV || '').toLowerCase() !== 'production') return next();
  const base = String(req.path || '').split('/').pop().toLowerCase();
  if (base === 'debug-upload.html' || /^test-.*\.html$/.test(base)) {
    return res.status(404).type('html').send('<!doctype html><html><head><meta charset="utf-8"><title>Not found</title></head><body><h1>Not found</h1></body></html>');
  }
  return next();
});

// Marketing locales reuse the live landing page.
app.get(['/ja', '/ko', '/zh', '/vi', '/th', '/ar', '/es'], (req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});
app.get('/sitemap.xml', (req, res) => {
  const paths = ['/', '/ja', '/ko', '/zh', '/vi', '/th', '/ar', '/es', '/about', '/site-faq.html'];
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    paths.map((p) => '  <url><loc>https://remoedph.com' + p + '</loc></url>').join('\n') +
    '\n</urlset>\n';
  res.type('application/xml').send(xml);
});
app.get('/api/public/testimonials', async (_req, res) => {
  try {
    const Feedback = require('./models/Feedback');
    const rows = await Feedback.find({ publicTestimonial: true, comment: { $nin: [null, ''] } })
      .sort({ submittedAt: -1 })
      .limit(6)
      .select('comment')
      .lean();
    res.json({
      success: true,
      testimonials: rows.map((row) => ({ quote: row.comment, parentName: 'Parent' })),
    });
  } catch (err) {
    res.json({ success: true, testimonials: [] });
  }
});

app.get('/subscription/status', (req, res) => {
  res.sendFile(path.join(publicDir, 'subscription-status.html'));
});

// Static files after core /api mounts so API paths are never shadowed by public files
app.use(
  express.static(publicDir, {
    setHeaders(res, filePath) {
      const lower = String(filePath).toLowerCase();
      if (lower.endsWith('.css')) {
        res.setHeader('Content-Type', 'text/css; charset=utf-8');
      }
      // Portal HTML/JS updates must land without requiring Ctrl+F5.
      if (lower.endsWith('.html') || /[\\/]js[\\/].+\.js$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      }
    },
  })
);

// Email diagnostic endpoint (for debugging)
app.get('/api/email/status', (req, res) => {
  const { getEmailConfigStatus } = require('./emailService');
  const status = getEmailConfigStatus();
  res.json({
    success: true,
    email: status,
    environment: {
      emailServiceType: process.env.EMAIL_SERVICE_TYPE || '(not set)',
      smtpHost: process.env.SMTP_HOST || '(default smtp.hostinger.com)',
      emailUserSet: !!(process.env.EMAIL_USER || process.env.SMTP_USER),
    }
  });
});

// Email test endpoint (for debugging - requires email parameter)
app.post('/api/email/test', async (req, res) => {
  try {
    const { testEmailSending } = require('./emailService');
    const { email } = req.body;
    
    if (!email) {
      return res.status(400).json({ 
        success: false, 
        error: 'Email address is required' 
      });
    }
    
    const result = await testEmailSending(email);
    res.json(result);
  } catch (error) {
    const msg = error && error.message ? String(error.message) : 'Email test failed';
    res.status(500).json({
      success: false,
      error: process.env.NODE_ENV === 'production' ? 'Email test failed' : msg,
    });
  }
}); // Lesson tracker and curriculum routes

// Get already-converted slides for a booking (students and teachers can access)
app.get('/api/slides/:bookingId', verifyToken, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const userType = req.user.userType || (req.user.studentId ? 'student' : req.user.teacherId ? 'teacher' : 'unknown');
    
    console.log(`📚 Fetching slides for booking ${bookingId} (user: ${userType})`);
    
    // LessonSlides collection removed - this endpoint is no longer functional
    console.log(`⚠️ LessonSlides collection removed - slides endpoint disabled`);
    return res.status(410).json({ 
      success: false, 
      error: 'LessonSlides collection removed. Slides are no longer stored in the database.' 
    });
  } catch (error) {
    console.error('❌ Error fetching slides:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch slides',
    });
  }
});

// File conversion endpoint removed - files are now displayed directly without conversion
app.post('/api/convert-pptx', verifyToken, requireTeacher, (req, res) => {
  return res.status(410).json({ 
    success: false, 
    error: 'File conversion has been removed. Files are now displayed directly without conversion.' 
  });
});

// Add legacy routes for frontend compatibility
// These routes are needed because the frontend calls them directly
const Feedback = require('./models/Feedback');
// IssueReport is handled by the admin router; kept out of legacy index routes.

const {
  FEEDBACK_ROLE_TEACHER_TO_STUDENT,
  isBookingSessionFinalized,
  emitBookingsUpdatedForTeacher,
  finalizeBookingAfterTeacherFeedbackWrap,
} = require('./services/teacherClassFinalize');
const {
  lessonYmdFromBooking,
  feedbackCutoffYmd,
  isFeedbackOpenForCutoff,
} = require('./utils/feedbackCutoff');

function resolveLessonDateFromBooking(booking) {
  if (!booking) return new Date();
  if (booking.dateTimeUtc) {
    const fromUtc = new Date(booking.dateTimeUtc);
    if (!Number.isNaN(fromUtc.getTime())) return fromUtc;
  }
  const dateStr = String(booking.date || '').trim();
  const dateOnly = /^\d{4}-\d{2}-\d{2}/.test(dateStr) ? dateStr.slice(0, 10) : dateStr;
  let timeStr = String(booking.time || '12:00').trim();
  if (/^\d{1,2}:\d{2}$/.test(timeStr)) timeStr += ':00';
  if (!/^\d{1,2}:\d{2}:\d{2}/.test(timeStr)) timeStr = '12:00:00';
  const parsed = new Date(`${dateOnly}T${timeStr}`);
  if (!Number.isNaN(parsed.getTime())) return parsed;
  return new Date();
}

function teacherOwnsBooking(req, booking) {
  const bid = String((booking && booking.teacherId) || '').trim();
  if (!bid) return false;
  const ids = [
    req.teacher && req.teacher.teacherId,
    req.teacher && req.teacher.username,
    req.teacher && req.teacher.email,
    req.user && req.user.teacherId,
    req.user && req.user.username,
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  return ids.includes(bid);
}

// Mark student as absent (legacy route)
app.post('/api/booking/:bookingId/mark-student-absent', verifyToken, requireTeacher, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const teacherId = req.user.teacherId;
    
    console.log('🚫 Marking student as absent for booking:', bookingId, 'by teacher:', teacherId);

    if (!isMongoObjectId(bookingId)) {
      return res.status(400).json({ success: false, error: 'Invalid booking ID' });
    }
    
    // Find the booking and verify it belongs to this teacher
    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ 
        success: false, 
        error: 'Booking not found' 
      });
    }
    
    if (booking.teacherId !== teacherId) {
      return res.status(403).json({ 
        success: false, 
        error: 'Access denied. This booking does not belong to you.' 
      });
    }
    
    // Check if booking is already finalized for pay/credits or absent-marked
    if (isBookingSessionFinalized(booking)) {
      return res.status(400).json({ 
        success: false, 
        error: 'Cannot mark student as absent for a finalized class' 
      });
    }
    if (booking.absentMarkedAt) {
      if (String(booking.status || '').toLowerCase() !== 'absent') {
        booking.status = 'absent';
        await booking.save();
        await emitBookingsUpdatedForTeacher(teacherId, booking);
      }
      return res.json({
        success: true,
        message: 'Student already marked absent. No further feedback is required.',
        booking: {
          id: booking._id,
          status: 'absent',
          absentMarkedAt: booking.absentMarkedAt,
          absentType: booking.absentType || 'student',
        },
      });
    }
    
    // Mark as absent. Status must be absent so a later Finish cannot turn this into pending feedback.
    booking.status = 'absent';
    booking.absentMarkedAt = new Date();
    booking.absentType = 'student';
    booking.absentReason = 'Marked as absent by teacher';

    const useTransactions =
      String(process.env.USE_TRANSACTIONS || '').toLowerCase() !== 'false';

    function isTransactionUnsupportedError(err) {
      const msg = String(err && (err.message || err)).toLowerCase();
      return (
        msg.includes('transaction numbers are only allowed') ||
        msg.includes('replica set') ||
        msg.includes('mongos') ||
        msg.includes('does not support transactions')
      );
    }

    // Policy: booked slot = used slot. Consume one reserved credit (or fail if none).
    if (useTransactions) {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          booking.$session(session);
          await consumeReservedCreditForBooking(booking, 'Student absent', {
            session,
            actorType: 'teacher',
            actorId: String(teacherId || ''),
          });
          await booking.save({ session });
        });
      } catch (txnErr) {
        if (isTransactionUnsupportedError(txnErr)) {
          await consumeReservedCreditForBooking(booking, 'Student absent', {
            actorType: 'teacher',
            actorId: String(teacherId || ''),
          });
          await booking.save();
        } else {
          throw txnErr;
        }
      } finally {
        session.endSession();
      }
    } else {
      await consumeReservedCreditForBooking(booking, 'Student absent', {
        actorType: 'teacher',
        actorId: String(teacherId || ''),
      });
      await booking.save();
    }
    
    console.log('✅ Student marked as absent successfully');
    await emitBookingsUpdatedForTeacher(teacherId, booking);
    
    res.json({
      success: true,
      message: 'Student marked as absent successfully',
      booking: {
        id: booking._id,
        absentMarkedAt: booking.absentMarkedAt,
        absentType: booking.absentType
      }
    });
    
  } catch (error) {
    console.error('❌ Error marking student as absent:', error);
    const code = String(error && error.code ? error.code : '');
    if (code === 'NO_CREDITS' || code === 'NO_RESERVED_CREDIT') {
      return res.status(400).json({
        success: false,
        error: 'Student has no available credits for this booking.',
      });
    }
    res.status(500).json({
      success: false,
      error: 'Failed to mark student as absent',
    });
  }
});

// Teacher ended live session (WebRTC) — persists pending feedback; no credits / fee until feedback submit
app.post('/api/booking/:bookingId/end-session', verifyToken, requireTeacher, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const teacherId = req.user.teacherId;
    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }
    if (booking.teacherId !== teacherId) {
      return res.status(403).json({ success: false, error: 'Access denied. This booking does not belong to you.' });
    }

    const st = String(booking.status || '').toLowerCase();
    if (booking.absentMarkedAt || st === 'absent') {
      if (st !== 'absent') {
        booking.status = 'absent';
        await booking.save();
      }
      forgetClassroomChat(booking.classroomId);
      return res.json({
        success: true,
        alreadyAbsent: true,
        code: 'ALREADY_ABSENT',
        message: 'Student is already marked absent. This class does not need finish feedback.',
        booking: { id: booking._id, status: 'absent', absentMarkedAt: booking.absentMarkedAt },
      });
    }
    if (['cancelled', 'canceled'].includes(st)) {
      return res.status(400).json({ success: false, error: 'Invalid booking state for end-session' });
    }
    if (isBookingSessionFinalized(booking)) {
      forgetClassroomChat(booking.classroomId);
      return res.json({
        success: true,
        message: 'Class already finalized',
        alreadyFinalized: true,
        booking: {
          id: booking._id,
          status: booking.status,
          finishedAt: booking.finishedAt,
          classCompleted: !!(booking.attendance && booking.attendance.classCompleted),
        },
      });
    }
    if (st === 'pending_feedback') {
      forgetClassroomChat(booking.classroomId);
      return res.json({
        success: true,
        message: 'Session already ended; submit feedback to finalize.',
        pendingFeedback: true,
        booking: { id: booking._id, status: booking.status, sessionEndedAt: booking.sessionEndedAt },
      });
    }

    const MIN_FINISH_MS = 15 * 60 * 1000;
    const startMs = getScheduledStartMs(booking);
    if (startMs != null && Date.now() < startMs + MIN_FINISH_MS) {
      const unlockAt = new Date(startMs + MIN_FINISH_MS);
      const minutesRemaining = Math.max(1, Math.ceil((startMs + MIN_FINISH_MS - Date.now()) / 60000));
      return res.status(400).json({
        success: false,
        code: 'TOO_EARLY_TO_FINISH',
        error: `You can finish the class only after 15 minutes from the scheduled start (~${minutesRemaining} min remaining).`,
        unlockAt: unlockAt.toISOString(),
        minutesRemaining,
      });
    }

    const endAt = cappedClassEndDate(booking, new Date());
    booking.sessionEndedAt = endAt;
    const finMs = booking.finishedAt ? new Date(booking.finishedAt).getTime() : 0;
    if (!finMs || finMs > endAt.getTime()) booking.finishedAt = endAt;
    booking.status = 'pending_feedback';
    await booking.save();
    forgetClassroomChat(booking.classroomId);
    await emitBookingsUpdatedForTeacher(teacherId, booking);

    try {
      const { safeUpsertLessonProgressFromBooking } = require('./services/lessonProgressFromBooking');
      await safeUpsertLessonProgressFromBooking(booking, {
        status: 'in_progress',
        teacherId,
        notes: 'Live session ended; awaiting teacher feedback finalize',
      });
    } catch (_progErr) {
      /* non-blocking */
    }

    try {
      const { rebuildMonth, currentMonthKey } = require('./services/leaderboardService');
      rebuildMonth(currentMonthKey()).catch(() => {});
    } catch (_lbErr) {
      /* non-blocking */
    }

    res.json({
      success: true,
      message: 'Live session ended. Submit feedback to finalize credits and teacher pay.',
      booking: {
        id: booking._id,
        status: booking.status,
        sessionEndedAt: booking.sessionEndedAt,
      },
    });
  } catch (error) {
    console.error('❌ Error end-session:', error);
    res.status(500).json({ success: false, error: 'Failed to end session' });
  }
});

// Retry ledger only if teacher wrap-up feedback exists (legacy / network recovery)
app.patch('/api/bookings/:bookingId/complete', verifyToken, requireTeacher, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const teacherId = req.user.teacherId;
    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }
    if (booking.teacherId !== teacherId) {
      return res.status(403).json({ success: false, error: 'Access denied. This booking does not belong to you.' });
    }
    const { feedbackBlockForBooking } = require('./utils/feedbackEligibility');
    const feedbackBlock = await feedbackBlockForBooking(booking);
    if (feedbackBlock.blocked) {
      return res.status(400).json({
        success: false,
        error: feedbackBlock.error,
        code: feedbackBlock.code,
      });
    }
    if (isBookingSessionFinalized(booking)) {
      return res.json({
        success: true,
        message: 'Class already finalized',
        booking: {
          id: booking._id,
          status: booking.status,
          finishedAt: booking.finishedAt,
          classCompleted: booking.attendance && booking.attendance.classCompleted,
        },
      });
    }

    const teacherFb = await Feedback.findOne({
      bookingId: String(bookingId),
      feedbackRole: FEEDBACK_ROLE_TEACHER_TO_STUDENT,
    });
    if (!teacherFb) {
      return res.status(400).json({
        success: false,
        error:
          'Submit teacher feedback first (stars and comments). Finalization runs automatically after a successful feedback submit.',
      });
    }

    await finalizeBookingAfterTeacherFeedbackWrap(booking, teacherId);
    const fresh = await Booking.findById(bookingId);
    return res.json({
      success: true,
      message: 'Class finalized',
      booking: {
        id: fresh._id,
        status: fresh.status,
        finishedAt: fresh.finishedAt,
        classCompleted: fresh.attendance && fresh.attendance.classCompleted,
      },
    });
  } catch (error) {
    console.error('❌ Error completing class (PATCH /api/bookings):', error);
    return res.status(500).json({ success: false, error: 'Failed to complete class' });
  }
});

app.post('/api/booking/:bookingId/complete', verifyToken, requireTeacher, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const teacherId = req.user.teacherId;

    console.log('✅ Completing class (retry/finalize):', bookingId, 'for teacher:', teacherId);

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: 'Booking not found',
      });
    }

    if (booking.teacherId !== teacherId) {
      return res.status(403).json({
        success: false,
        error: 'Access denied. This booking does not belong to you.',
      });
    }

    const { feedbackBlockForBooking: blockCompleteFeedback } = require('./utils/feedbackEligibility');
    const completeBlock = await blockCompleteFeedback(booking);
    if (completeBlock.blocked) {
      return res.status(400).json({
        success: false,
        error: completeBlock.error,
        code: completeBlock.code,
      });
    }

    if (isBookingSessionFinalized(booking)) {
      return res.json({
        success: true,
        message: 'Class already finalized',
        booking: {
          id: booking._id,
          status: booking.status,
          finishedAt: booking.finishedAt,
          classCompleted: booking.attendance && booking.attendance.classCompleted,
        },
      });
    }

    const teacherFb = await Feedback.findOne({
      bookingId: String(bookingId),
      feedbackRole: FEEDBACK_ROLE_TEACHER_TO_STUDENT,
    });
    if (!teacherFb) {
      return res.status(400).json({
        success: false,
        error:
          'Submit teacher feedback first (stars and comments). Finalization runs automatically after a successful feedback submit.',
      });
    }

    await finalizeBookingAfterTeacherFeedbackWrap(booking, teacherId);
    const fresh = await Booking.findById(bookingId);

    res.json({
      success: true,
      message: 'Class finalized',
      booking: {
        id: fresh._id,
        status: fresh.status,
        finishedAt: fresh.finishedAt,
        classCompleted: fresh.attendance && fresh.attendance.classCompleted,
      },
    });
  } catch (error) {
    console.error('❌ Error completing class:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to complete class',
    });
  }
});

// Check teacher wrap-up feedback + finalization state for a booking
app.get('/api/feedback/check/:bookingId', verifyToken, requireTeacher, async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }
    if (!teacherOwnsBooking(req, booking)) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    const teacherFeedback = await Feedback.findOne({
      bookingId: String(bookingId),
      feedbackRole: FEEDBACK_ROLE_TEACHER_TO_STUDENT,
    }).lean();

    const sessionFinalized = isBookingSessionFinalized(booking);
    const pendingSessionEnd = String(booking.status || '').toLowerCase() === 'pending_feedback';
    const cutoffDate = feedbackCutoffYmd(lessonYmdFromBooking(booking));
    const { feedbackBlockForBooking } = require('./utils/feedbackEligibility');
    const feedbackBlock = await feedbackBlockForBooking(booking);
    const canRevise = !feedbackBlock.blocked && isFeedbackOpenForCutoff(booking);

    res.json({
      success: true,
      exists: !!teacherFeedback,
      hasTeacherFeedback: !!teacherFeedback,
      sessionFinalized,
      pendingSessionEnd,
      canRevise,
      feedbackBlocked: !!feedbackBlock.blocked,
      feedbackBlockCode: feedbackBlock.code || null,
      feedbackBlockReason: feedbackBlock.error || null,
      cutoffDate,
      bookingStatus: booking.status,
      feedback: teacherFeedback
        ? {
            id: teacherFeedback._id,
            rating: teacherFeedback.rating,
            comment: teacherFeedback.comment,
            submittedAt: teacherFeedback.submittedAt,
            soundsPracticed: teacherFeedback.soundsPracticed || '',
            wordsRead: teacherFeedback.wordsRead || '',
            needsMorePractice: teacherFeedback.needsMorePractice || '',
            homeTip: teacherFeedback.homeTip || '',
          }
        : null,
    });
  } catch (error) {
    console.error('❌ Error checking feedback:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to check feedback',
    });
  }
});

// Submit teacher→student wrap-up feedback; then finalize credits + fee eligibility in one transaction path
app.post('/api/feedback/submit', verifyToken, requireTeacher, async (req, res) => {
  try {
    const { bookingId, studentId, rating, comment, submittedAt } = req.body;
    const clipReading = (value) => String(value || '').replace(/<[^>]*>/g, '').trim().slice(0, 500);
    const readingFields = {
      soundsPracticed: clipReading(req.body.soundsPracticed),
      wordsRead: clipReading(req.body.wordsRead),
      needsMorePractice: clipReading(req.body.needsMorePractice),
      homeTip: clipReading(req.body.homeTip),
    };

    if (!bookingId || !rating || rating < 1 || rating > 5) {
      return res.status(400).json({
        success: false,
        error: 'Missing required fields or invalid rating',
      });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        error: 'Booking not found',
      });
    }

    if (!teacherOwnsBooking(req, booking)) {
      return res.status(403).json({
        success: false,
        error: 'Access denied. This booking does not belong to you.',
      });
    }

    const teacherId = String(booking.teacherId || '').trim();

    const effectiveStudentId = String(booking.studentId || studentId || '').trim();
    if (!effectiveStudentId) {
      return res.status(400).json({
        success: false,
        error: 'Could not resolve student for this booking. Contact support.',
      });
    }

    const { feedbackBlockForBooking } = require('./utils/feedbackEligibility');
    const feedbackBlock = await feedbackBlockForBooking(booking);
    if (feedbackBlock.blocked) {
      return res.status(400).json({
        success: false,
        error: feedbackBlock.error,
        code: feedbackBlock.code,
      });
    }

    const cutoffOpen = isFeedbackOpenForCutoff(booking);
    if (isBookingSessionFinalized(booking) && !cutoffOpen) {
      return res.status(400).json({
        success: false,
        error: 'This cut-off has closed. Feedback can no longer be changed.',
        cutoffClosed: true,
      });
    }

    const lessonDate = resolveLessonDateFromBooking(booking);

    let existingTeacherFeedback = await Feedback.findOne({
      bookingId: String(bookingId),
      feedbackRole: FEEDBACK_ROLE_TEACHER_TO_STUDENT,
    });
    if (!existingTeacherFeedback) {
      existingTeacherFeedback = await Feedback.findOne({
        bookingId: String(bookingId),
        teacherId,
        $or: [{ feedbackRole: { $exists: false } }, { feedbackRole: null }],
      });
    }

    let feedback;
    if (existingTeacherFeedback) {
      existingTeacherFeedback.rating = rating;
      existingTeacherFeedback.comment = comment || '';
      existingTeacherFeedback.submittedAt = submittedAt || new Date();
      existingTeacherFeedback.studentId = effectiveStudentId;
      existingTeacherFeedback.teacherId = teacherId;
      existingTeacherFeedback.lessonDate = lessonDate;
      existingTeacherFeedback.feedbackRole = FEEDBACK_ROLE_TEACHER_TO_STUDENT;
      existingTeacherFeedback.soundsPracticed = readingFields.soundsPracticed;
      existingTeacherFeedback.wordsRead = readingFields.wordsRead;
      existingTeacherFeedback.needsMorePractice = readingFields.needsMorePractice;
      existingTeacherFeedback.homeTip = readingFields.homeTip;
      feedback = await existingTeacherFeedback.save();
      console.log('✅ Teacher feedback updated successfully');
    } else {
      feedback = new Feedback({
        bookingId: String(bookingId),
        teacherId,
        studentId: effectiveStudentId,
        rating,
        comment: comment || '',
        submittedAt: submittedAt || new Date(),
        lessonDate,
        feedbackRole: FEEDBACK_ROLE_TEACHER_TO_STUDENT,
        ...readingFields,
      });
      await feedback.save();
      console.log('✅ Teacher feedback created successfully');
    }

    try {
      const StarReceived = require('./models/StarReceived');
      await StarReceived.findOneAndUpdate(
        {
          bookingId: String(bookingId),
          giverType: 'teacher',
          recipientType: 'student',
        },
        {
          recipientId: effectiveStudentId,
          recipientType: 'student',
          giverId: teacherId,
          giverType: 'teacher',
          bookingId: String(bookingId),
          rating,
          feedbackId: feedback._id,
          lessonDate,
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    } catch (srErr) {
      console.warn('StarReceived upsert:', srErr.message || srErr);
    }

    if (!existingTeacherFeedback) {
      try {
        const { notifyStudentLesson1FeedbackReady } = require('./services/studentLessonFeedbackEmail');
        setImmediate(() => {
          notifyStudentLesson1FeedbackReady(booking).catch((err) =>
            console.error('[lesson1 feedback email]', err.message || err)
          );
        });
      } catch (e) {
        console.error('[lesson1 feedback email] setup', e.message || e);
      }
    }

    await finalizeBookingAfterTeacherFeedbackWrap(booking, teacherId);
    const saved = await Booking.findById(bookingId);

    res.json({
      success: true,
      message: existingTeacherFeedback
        ? 'Feedback updated'
        : 'Feedback submitted and class finalized',
      feedback: {
        id: feedback._id,
        rating,
        comment: feedback.comment,
        submittedAt: feedback.submittedAt,
        soundsPracticed: feedback.soundsPracticed || '',
        wordsRead: feedback.wordsRead || '',
        needsMorePractice: feedback.needsMorePractice || '',
        homeTip: feedback.homeTip || '',
      },
      booking: {
        id: saved._id,
        status: saved.status,
        sessionFinalized: isBookingSessionFinalized(saved),
      },
    });
  } catch (error) {
    console.error('❌ Error submitting teacher feedback:', error);
    const msg = String((error && error.message) || '');
    const validation = error && (error.name === 'ValidationError' || error.name === 'CastError');
    res.status(validation ? 400 : 500).json({
      success: false,
      error: validation
        ? 'Could not save feedback. Check the rating and try again.'
        : msg && msg !== 'Failed to submit feedback'
          ? msg
          : 'Failed to submit feedback',
    });
  }
});

// Manual trigger for absent student check (admin-only)
app.post('/api/admin/check-absent-students', verifyAdminApiAuth, requireAdmin, async (req, res) => {
  try {
    console.log('🔍 Manual absent student check triggered');
    await checkAndMarkAbsentStudents();
    res.json({ 
      success: true, 
      message: 'Absent student check completed',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('❌ Error in manual absent check:', error);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to check absent students'
    });
  }
});

// Test endpoint
app.get('/api/test', (req, res) => {
  res.json({ message: 'API is working!' });
});

// REST API Signaling endpoints (authenticated; debug dumps are admin-only)
app.post('/api/signaling/send', verifyToken, (req, res) => {
  try {
    const { room, userType, type, data, timestamp } = req.body;
    
    if (!room || !userType || !type) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    
    // Initialize room if it doesn't exist
    if (!signalingMessages.has(room)) {
      signalingMessages.set(room, []);
      capMapSize(signalingMessages, 500);
    }
    
    const message = {
      id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
      room,
      userType,
      type,
      data,
      timestamp: timestamp || Date.now(),
      createdAt: new Date().toISOString()
    };
    
    // Add message to room
    signalingMessages.get(room).push(message);
    
    // Keep only last 100 messages per room to prevent memory issues
    const roomMessages = signalingMessages.get(room);
    if (roomMessages.length > 100) {
      roomMessages.splice(0, roomMessages.length - 100);
    }
    
    console.log(`🌐 REST: Message stored for room ${room}:`, type);
    
    res.json({ success: true, messageId: message.id });
  } catch (error) {
    console.error('🌐 REST: Error storing message:', error);
    res.status(500).json({ error: 'Failed to store message' });
  }
});

app.get('/api/signaling/messages', verifyToken, (req, res) => {
  try {
    const { room, userType, timestamp } = req.query;
    
    if (!room || !userType) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    
    // Get messages for the room
    const roomMessages = signalingMessages.get(room) || [];
    
    // Filter messages that are not from the current user and are newer than the timestamp
    const filteredMessages = roomMessages.filter(message => {
      const isFromOtherUser = message.userType !== userType;
      const isNewer = !timestamp || message.timestamp > parseInt(timestamp);
      return isFromOtherUser && isNewer;
    });
    
    console.log(`🌐 REST: Returning ${filteredMessages.length} messages for room ${room}`);
    
    res.json(filteredMessages);
  } catch (error) {
    console.error('🌐 REST: Error retrieving messages:', error);
    res.status(500).json({ error: 'Failed to retrieve messages' });
  }
});

app.get('/api/signaling/room-status', verifyToken, (req, res) => {
  try {
    const { room } = req.query;
    
    if (!room) {
      return res.status(400).json({ error: 'Missing room parameter' });
    }
    
    // Get messages for the room
    const roomMessages = signalingMessages.get(room) || [];
    
    // Check if there's a recent teacher message (within last 30 seconds)
    const thirtySecondsAgo = Date.now() - 30000;
    
    // Check if teacher has sent any recent messages
    const teacherMessagePresent = roomMessages.some(message => 
      message.userType === 'teacher' && message.timestamp > thirtySecondsAgo
    );
    
    // Check if teacher is connected via Socket.IO
    const roomExists = io.sockets.adapter.rooms.has(room);
    const roomClients = roomExists ? Array.from(io.sockets.adapter.rooms.get(room) || []) : [];
    
    console.log(`🔍 Socket.IO room check for ${room}:`);
    console.log(`  - Room exists: ${roomExists}`);
    console.log(`  - Clients in room: ${roomClients.length}`);
    
    const teacherSocketPresent = roomExists && roomClients.some(socketId => {
      const socket = io.sockets.sockets.get(socketId);
      const hasUserType = socket && socket.userType;
      const isTeacher = hasUserType && socket.userType === 'teacher';
      
      console.log(`  - Socket ${socketId}: userType=${socket?.userType}, isTeacher=${isTeacher}`);
      
      return isTeacher;
    });

    const teacherPresent = teacherMessagePresent || teacherSocketPresent;

    console.log(`🌐 REST: Room ${room} status check:`);
    console.log(`  - Room messages: ${roomMessages.length}`);
    console.log(`  - Teacher message present: ${teacherMessagePresent}`);
    console.log(`  - Teacher socket present: ${teacherSocketPresent}`);
    console.log(`  - Final result - Teacher present: ${teacherPresent}`);
    
    res.json({ 
      room, 
      teacherPresent,
      teacherMessagePresent,
      teacherSocketPresent,
      roomExists,
      clientCount: roomClients.length,
      lastActivity: roomMessages.length > 0 ? Math.max(...roomMessages.map(m => m.timestamp)) : null
    });
  } catch (error) {
    console.error('🌐 REST: Error checking room status:', error);
    res.status(500).json({ error: 'Failed to check room status' });
  }
});

// Manual teacher presence endpoint — teacher session required
app.post('/api/signaling/teacher-present', verifyToken, requireTeacher, (req, res) => {
  try {
    const { room, teacherId, username } = req.body;
    
    if (!room) {
      return res.status(400).json({ error: 'Missing room parameter' });
    }

    const resolvedTeacherId =
      (req.teacher && req.teacher.teacherId) ||
      (req.user && req.user.teacherId) ||
      teacherId;
    
    // Store a teacher presence message
    const message = {
      id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
      room: room,
      userType: 'teacher',
      type: 'teacher-present',
      data: { teacherId: resolvedTeacherId, username: username || (req.user && req.user.username) },
      timestamp: Date.now(),
      createdAt: new Date().toISOString()
    };
    
    if (!signalingMessages.has(room)) {
      signalingMessages.set(room, []);
      capMapSize(signalingMessages, 500);
    }
    signalingMessages.get(room).push(message);
    
    console.log(`👨‍🏫 Manual teacher presence message stored for room ${room}:`, message);
    
    res.json({ 
      success: true, 
      message: 'Teacher presence recorded',
      room,
      teacherId: resolvedTeacherId,
      username: username || (req.user && req.user.username)
    });
  } catch (error) {
    console.error('🌐 REST: Error recording teacher presence:', error);
    res.status(500).json({ error: 'Failed to record teacher presence' });
  }
});

// Get all rooms for debugging — admin only (leaks all room participants + signaling)
app.get('/api/signaling/all-rooms', verifyAdminApiAuth, requireAdmin, (req, res) => {
  try {
    const rooms = Array.from(io.sockets.adapter.rooms.keys());
    const roomData = {};
    
    rooms.forEach(room => {
      const clients = Array.from(io.sockets.adapter.rooms.get(room) || []);
      roomData[room] = {
        clientCount: clients.length,
        clients: clients.map(socketId => {
          const socket = io.sockets.sockets.get(socketId);
          return {
            socketId,
            userType: socket?.userType || 'unknown',
            username: socket?.username || 'unknown'
          };
        })
      };
    });
    
    res.json({ 
      rooms: roomData,
      signalingMessages: Object.fromEntries(signalingMessages)
    });
  } catch (error) {
    console.error('🌐 REST: Error getting all rooms:', error);
    res.status(500).json({ error: 'Failed to get all rooms' });
  }
});

// Clear room data for debugging — admin only
app.post('/api/signaling/clear-room', verifyAdminApiAuth, requireAdmin, (req, res) => {
  try {
    const { room } = req.body;
    
    if (!room) {
      return res.status(400).json({ error: 'Missing room parameter' });
    }
    
    // Clear signaling messages for the room
    signalingMessages.delete(room);
    
    // Disconnect all clients in the room
    const roomExists = io.sockets.adapter.rooms.has(room);
    if (roomExists) {
      const clients = Array.from(io.sockets.adapter.rooms.get(room) || []);
      clients.forEach(socketId => {
        const socket = io.sockets.sockets.get(socketId);
        if (socket) {
          socket.disconnect();
        }
      });
    }
    
    console.log(`🧹 Cleared room data for ${room}`);
    
    res.json({ 
      success: true, 
      message: 'Room data cleared',
      room
    });
  } catch (error) {
    console.error('🌐 REST: Error clearing room data:', error);
    res.status(500).json({ error: 'Failed to clear room data' });
  }
});

// Check if class time allows access to live classroom (strict: not before start − 10 min)
app.post('/api/class/check-time-access', async (req, res) => {
  try {
    const { bookingId } = req.body;
    
    if (!bookingId) {
      return res.status(400).json({ error: 'Missing booking ID' });
    }
    if (!isMongoObjectId(bookingId)) {
      return res.status(400).json({ error: 'Invalid booking ID' });
    }
    
    // Get booking from database
    const Booking = require('./models/Booking');
    const booking = await Booking.findById(bookingId);
    
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found' });
    }
    
    const classStartTime = new Date(booking.date + ' ' + booking.time);
    const classEndTime = new Date(classStartTime.getTime() + (25 * 60 * 1000)); // 25 minutes
    const currentTime = new Date();
    const gate = getClassroomEntryGate(booking, currentTime.getTime());
    const accessAllowed = gate.allowed;
    const tooEarly = gate.code === 'TOO_EARLY';
    const sessionEnded = gate.code === 'SESSION_ENDED';
    const isBeforeClass = currentTime < classStartTime;
    const isAfterClass = currentTime > classEndTime;
    const isDuringClass = currentTime >= classStartTime && currentTime <= classEndTime;

    console.log(`⏰ Class entry check for booking ${bookingId}: accessAllowed=${accessAllowed} tooEarly=${tooEarly} sessionEnded=${sessionEnded}`);
    
    res.json({
      accessAllowed,
      tooEarly,
      sessionEnded,
      code: gate.code || null,
      earlyEntryMinutes: currentEarlyEntryMinutes(),
      opensAt: gate.opensAt || null,
      scheduledStart: gate.scheduledStart || null,
      classStartTime: classStartTime.toISOString(),
      classEndTime: classEndTime.toISOString(),
      currentTime: currentTime.toISOString(),
      isBeforeClass,
      isAfterClass,
      isDuringClass,
      bookingId,
      message: gate.message || null,
    });
    
  } catch (error) {
    console.error('⏰ Error checking class time access:', error);
    res.status(500).json({ error: 'Failed to check class time access' });
  }
});

// Canonical scheduled start time for classroom timer (UTC ISO string). If string from DB doesn't end in 'Z', append 'Z' so it's treated as UTC.
const { getScheduledStartTime } = require('./utils/bookingScheduledStart');

// Get student booking information
app.get('/api/student/booking/:bookingId', verifyToken, async (req, res) => {
  try {
    const { bookingId } = req.params;
    console.log('🔍 [STUDENT BOOKING] Fetching booking:', bookingId);
    
    if (!bookingId) {
      return res.status(400).json({ success: false, error: 'Missing booking ID' });
    }
    if (!isMongoObjectId(bookingId)) {
      console.warn('⚠️ [STUDENT BOOKING] Invalid booking id (not ObjectId):', String(bookingId).slice(0, 64));
      return res.status(400).json({ success: false, error: 'Invalid booking ID' });
    }

    const booking = await Booking.findById(bookingId);
    
    if (!booking) {
      console.log('❌ [STUDENT BOOKING] Booking not found:', bookingId);
      return res.status(404).json({ success: false, error: 'Booking not found' });
    }

    const bookingObj = booking.toObject ? booking.toObject() : { ...booking };
    bookingObj.scheduledStartTime = getScheduledStartTime(booking);
    try {
      const { findStudentByAnyId } = require('./services/studentBadgeService');
      const { studentClassroomLabel } = require('./utils/studentDisplayName');
      const student = await findStudentByAnyId(booking.studentId);
      bookingObj.studentNickname = (student && student.nickname) || '';
      bookingObj.studentDisplayName = studentClassroomLabel(student, booking.studentId);
    } catch (labelErr) {
      console.warn('⚠️ [STUDENT BOOKING] Could not resolve student display name:', labelErr.message);
    }
    if (!bookingObj.teacherName) {
      try {
        const { publicTeacherLabel } = require('./utils/publicTeacherLabel');
        const Teacher = require('./models/Teacher');
        const teacher = await Teacher.findOne({ teacherId: booking.teacherId })
          .select('teacherId username email firstName lastName fullname nickname')
          .lean();
        bookingObj.teacherName = publicTeacherLabel(teacher, 'Teacher');
      } catch (teacherErr) {
        console.warn('⚠️ [STUDENT BOOKING] Could not resolve teacher label:', teacherErr.message);
      }
    }
    if (!bookingObj.lessonId) {
      const { resolveLessonIdFromBooking } = require('./lessonResolveFromBooking');
      const rid = await resolveLessonIdFromBooking(booking);
      if (rid) bookingObj.resolvedLessonId = rid;
    }
    console.log('✅ [STUDENT BOOKING] Booking found:', bookingId);
    res.json({ success: true, booking: bookingObj });
  } catch (error) {
    if (isBsonOrCastIdError(error)) {
      console.warn('⚠️ [STUDENT BOOKING] Invalid id:', error.message);
      return res.status(400).json({ success: false, error: 'Invalid booking ID' });
    }
    console.error('❌ [STUDENT BOOKING] Error fetching student booking:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch booking information' });
  }
});

// Mark attendance for live classroom — authenticated participant only
app.post('/api/attendance/mark', verifyToken, async (req, res) => {
  try {
    const { bookingId, userType, enteredAt } = req.body;
    
    if (!bookingId || !userType) {
      return res.status(400).json({ error: 'Missing booking ID or user type' });
    }
    if (!isMongoObjectId(bookingId)) {
      return res.status(400).json({ error: 'Invalid booking ID' });
    }

    const allowedTypes = new Set(['teacher', 'student']);
    const role = String(userType || '').trim().toLowerCase();
    if (!allowedTypes.has(role)) {
      return res.status(400).json({ error: 'Invalid user type' });
    }

    const BookingModel = require('./models/Booking');
    const booking = await BookingModel.findById(bookingId);
    
    if (!booking) {
      return res.status(404).json({ error: 'Booking not found' });
    }

    const u = req.user || {};
    if (role === 'teacher') {
      const tokenTeacher = String(u.teacherId || '').trim().toLowerCase();
      const bookingTeacher = String(booking.teacherId || '').trim().toLowerCase();
      if (!tokenTeacher || tokenTeacher !== bookingTeacher) {
        return res.status(403).json({ error: 'Access denied. Teacher must own this booking.' });
      }
      booking.attendance.teacherEntered = true;
      booking.attendance.teacherEnteredAt = new Date(enteredAt || Date.now());
    } else {
      // Booking.studentId is username/email; JWT studentId is usually Mongo ObjectId
      const bookingStudent = String(booking.studentId || '').trim().toLowerCase();
      const tokenUser = String(u.username || '').trim().toLowerCase();
      let studentMatch = !!(tokenUser && bookingStudent && tokenUser === bookingStudent);
      if (!studentMatch && u.studentId) {
        const Student = require('./models/Student');
        const student = await Student.findById(u.studentId).select('username email').lean();
        const aliases = [student && student.username, student && student.email]
          .map((s) => String(s || '').trim().toLowerCase())
          .filter(Boolean);
        studentMatch = aliases.includes(bookingStudent);
      }
      if (!studentMatch) {
        return res.status(403).json({ error: 'Access denied. Student must own this booking.' });
      }
      booking.attendance.studentEntered = true;
      booking.attendance.studentEnteredAt = new Date(enteredAt || Date.now());
    }

    await booking.save();
    
    console.log(`✅ Attendance marked for booking ${bookingId}: ${role} entered at ${enteredAt}`);
    
    res.json({ 
      success: true, 
      message: 'Attendance marked successfully',
      booking: {
        id: booking._id,
        teacherEntered: booking.attendance.teacherEntered,
        studentEntered: booking.attendance.studentEntered,
        teacherEnteredAt: booking.attendance.teacherEnteredAt,
        studentEnteredAt: booking.attendance.studentEnteredAt
      }
    });
    
  } catch (error) {
    console.error('Error marking attendance:', error);
    res.status(500).json({ error: 'Failed to mark attendance' });
  }
});



app.get('/teachers', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/teachers.html'));
});

app.get('/about', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/about.html'));
});

app.get('/student-waiting-room', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/student-waiting-room.html'));
});

/* Legacy /uploads/slides/screenshot-* → issue-screenshots remapping lives in uploadsAccess middleware. */

// Sentry Express error handler (before other error middleware) — no-op if DSN unset.
if (isSentryEnabled()) {
  Sentry.setupExpressErrorHandler(app);
}

// Error handling middleware
app.use((err, req, res, next) => {
  const tooLarge =
    err &&
    (err.type === 'entity.too.large' ||
      err.status === 413 ||
      err.statusCode === 413 ||
      String(err.message || '').toLowerCase().includes('too large'));
  if (tooLarge) {
    console.warn('⚠️ Payload too large:', req.method, req.originalUrl, err.message || err.type);
    return res.status(413).json({
      success: false,
      error: 'Request body too large',
      hint:
        'If this happens for small files on production, Nginx/Apache in front of Node is likely limiting the body (default often 1m). Raise client_max_body_size (Nginx) or LimitRequestBody (Apache). See RemoEdPH/deploy/nginx-increase-body-size.conf',
    });
  }
  // Invalid Mongo ObjectId in params/query — client bug, not a server crash.
  if (isBsonOrCastIdError(err)) {
    console.warn(
      '⚠️ Invalid ObjectId:',
      req.method,
      req.originalUrl,
      err.path || '',
      err.value != null ? String(err.value).slice(0, 64) : err.message
    );
    return res.status(400).json({
      success: false,
      error: 'Invalid id',
      path: err.path || undefined,
    });
  }
  const status = Number(err && (err.statusCode || err.status)) || 500;
  const msg = err && err.message ? String(err.message) : 'Internal server error';
  const safeMsg = msg.replace(/\/\/([^:]+):([^@]+)@/g, '//$1:***@');
  console.error('Error:', safeMsg);
  // Avoid leaking internals in production responses.
  const body = process.env.NODE_ENV === 'production'
    ? { error: status === 500 ? 'Internal server error' : safeMsg }
    : { error: status === 500 ? 'Internal server error' : safeMsg, message: safeMsg };
  return res.status(status).json(body);
});

// 404 handler
app.use((req, res) => {
  const accept = String(req.headers && req.headers.accept ? req.headers.accept : '');
  if (accept.includes('text/html')) {
    return res.status(404).type('html').send('<!doctype html><html><body><h1>Not found</h1></body></html>');
  }
  return res.status(404).json({ error: 'Route not found' });
});

function getSocketBearerToken(socket) {
  try {
    const a = socket.handshake.auth;
    if (a && a.token) return String(a.token).trim();
    const q = socket.handshake.query;
    if (q && q.token) return String(q.token).trim();
    const auth = socket.handshake.headers && socket.handshake.headers.authorization;
    if (auth && String(auth).startsWith('Bearer ')) return String(auth).slice(7).trim();
  } catch (_e) {}
  return '';
}

/**
 * Personal inbox / notification rooms: identity comes from a verified JWT (join payload `token`
 * or handshake), never from the client-supplied username / teacherId.
 */
async function resolveSocketIdentity(socket, data) {
  const token = String((data && data.token) || '').trim() || getSocketBearerToken(socket);
  if (!token) return null;
  try {
    if (await isTokenBlacklisted(token)) return null;
    const decoded = jwt.verify(token, SOCKET_AUTH_JWT_SECRET);
    const role = (v) => String(v == null ? '' : v).trim().toLowerCase();
    if (decoded.isAdmin === true || role(decoded.role) === 'admin') {
      const username = String(decoded.username || '').trim();
      return username ? { role: 'admin', username } : null;
    }
    if (role(decoded.userType) === 'student' || role(decoded.userRole) === 'student') {
      const username = String(decoded.username || '').trim();
      return username ? { role: 'student', username } : null;
    }
    if (decoded.teacherId || role(decoded.userType) === 'teacher' || role(decoded.role) === 'teacher') {
      const { resolveToCanonicalTeacherId } = require('./services/teacherSlotResolve');
      const raw = String(decoded.teacherId || decoded.username || '').trim();
      const teacherId = (raw && (await resolveToCanonicalTeacherId(raw))) || raw;
      return teacherId ? { role: 'teacher', teacherId: String(teacherId) } : null;
    }
  } catch (_e) {}
  return null;
}

/** Real classroom rooms require a valid JWT on the socket handshake. */
async function disconnectIfClassroomUnauthenticated(socket, room) {
  if (!room || room === 'default-room') return true;
  const token = getSocketBearerToken(socket);
  if (!token) {
    try {
      socket.emit('auth-error', { code: 'NO_TOKEN', message: 'Classroom connection requires a valid session.' });
    } catch (_e) {}
    socket.disconnect(true);
    return false;
  }
  if (await isTokenBlacklisted(token)) {
    try {
      socket.emit('auth-error', { code: 'TOKEN_REVOKED', message: 'Session was revoked. Please sign in again.' });
    } catch (_e2) {}
    socket.disconnect(true);
    return false;
  }
  try {
    socket.userJwt = jwt.verify(token, SOCKET_AUTH_JWT_SECRET);
  } catch (_e3) {
    try {
      socket.emit('auth-error', { code: 'INVALID_TOKEN', message: 'Invalid or expired session.' });
    } catch (_e4) {}
    socket.disconnect(true);
    return false;
  }
  return true;
}

function logClassroomLoad(reason, roomId) {
    const rooms = new Set();
    let participants = 0;
    for (const session of userSessions.values()) {
        if (!session || !session.room) continue;
        rooms.add(String(session.room));
        participants += 1;
    }
    console.log(
        `[class-capacity] ${reason} room=${roomId || '-'} activeRooms=${rooms.size} participants=${participants}`
    );
}

// Socket.IO signaling server functionality
io.on('connection', socket => {
    console.log('🔌 New client connected:', socket.id);

    // Teacher-to-teacher messaging room (for real-time inbox updates)
    socket.on('join-teacher-messages', async (data = {}) => {
        try {
            const who = await resolveSocketIdentity(socket, data);
            if (!who || who.role !== 'teacher') {
                socket.emit('auth-error', { code: 'INBOX_AUTH_REQUIRED', message: 'Sign in again to receive messages.' });
                return;
            }
            const teacherId = who.teacherId;
            const roomName = `teacher-msg:${teacherId}`;
            socket.join(roomName);
            console.log(`💬 Socket ${socket.id} joined teacher message room: ${roomName}`);
        } catch (e) {
            console.warn('join-teacher-messages error:', e.message);
        }
    });

    socket.on('join-admin-messages', async (data = {}) => {
        try {
            const who = await resolveSocketIdentity(socket, data);
            if (!who || who.role !== 'admin') {
                socket.emit('auth-error', { code: 'INBOX_AUTH_REQUIRED', message: 'Sign in again to receive messages.' });
                return;
            }
            const username = who.username.toLowerCase();
            const roomName = `admin-msg:${username}`;
            socket.join(roomName);
            socket.userType = 'admin';
            socket.presenceKey = `admin:${username}`;
            console.log(`💬 Socket ${socket.id} joined admin message room: ${roomName}`);
        } catch (e) {
            console.warn('join-admin-messages error:', e.message);
        }
    });

    socket.on('join-student-messages', async (data = {}) => {
        try {
            const who = await resolveSocketIdentity(socket, data);
            if (!who || who.role !== 'student') {
                socket.emit('auth-error', { code: 'INBOX_AUTH_REQUIRED', message: 'Sign in again to receive messages.' });
                return;
            }
            const username = who.username;
            const roomName = `student-msg:${username}`;
            socket.join(roomName);
            console.log(`💬 Socket ${socket.id} joined student message room: ${roomName}`);
        } catch (e) {
            console.warn('join-student-messages error:', e.message);
        }
    });

    socket.on('join-notifications', async (data = {}) => {
        try {
            const who = await resolveSocketIdentity(socket, data);
            if (!who) {
                socket.emit('auth-error', { code: 'NOTIF_AUTH_REQUIRED', message: 'Sign in again to receive notifications.' });
                return;
            }
            if (who.role === 'teacher') {
                const teacherId = who.teacherId;
                socket.join(`notif:teacher:${teacherId}`);
                socket.userType = 'teacher';
                socket.presenceKey = `teacher:${teacherId}`;
            } else if (who.role === 'student') {
                const username = who.username;
                socket.join(`notif:student:${username}`);
                socket.userType = 'student';
                socket.presenceKey = `student:${username}`;
            } else if (who.role === 'admin') {
                const username = who.username;
                socket.join(`notif:admin:${username}`);
                socket.userType = 'admin';
                socket.presenceKey = `admin:${username}`;
            }
        } catch (e) {
            console.warn('join-notifications error:', e.message);
        }
    });
    
    socket.on('join', async (data) => {
        const { room, userId, username } = data || {};
        let userType = data && data.userType;
        console.log('🚪 Client', socket.id, 'joining room:', room, 'as', userType, username);

        if (!(await disconnectIfClassroomUnauthenticated(socket, room))) {
            return;
        }

        if (String(userType || '') === 'observer') {
            const who = await resolveSocketIdentity(socket, data || {});
            if (!who || who.role !== 'admin') {
                socket.emit('entry-denied', {
                    code: 'OBSERVER_FORBIDDEN',
                    message: 'Observer join requires an admin session.',
                });
                return;
            }
            socket.userType = 'observer';
            userType = 'observer';
        }

        if (room && room !== 'default-room') {
            try {
                if (db.readyState === 1) {
                    const bookingForGate = await Booking.findOne({ classroomId: room });
                    if (bookingForGate) {
                        const gate = getClassroomEntryGate(bookingForGate, Date.now());
                        if (!gate.allowed && (gate.code === 'TOO_EARLY' || gate.code === 'SESSION_ENDED')) {
                            socket.emit('entry-denied', {
                                code: gate.code,
                                opensAt: gate.opensAt,
                                scheduledStart: gate.scheduledStart,
                                message: gate.message || 'Classroom entry is not allowed.',
                                earlyEntryMinutes: currentEarlyEntryMinutes(),
                            });
                            console.log(`🚫 Socket join blocked (${gate.code}) room=${room} socket=${socket.id}`);
                            return;
                        }
                    }
                }
            } catch (gateErr) {
                console.warn('classroom entry gate error:', gateErr.message);
            }
        }
        
        // Store user session information
        userSessions.set(socket.id, { room, userType, userId, username });
        cancelPeerLeave(room, userType);
        
        // Set socket properties for room status detection
        socket.room = room;
        socket.userType = userType;
        socket.username = username;
        if (userType && (userId || username)) {
            socket.presenceKey = `${String(userType).toLowerCase()}:${String(userId || username).trim()}`;
        }
        
        console.log(`🔧 Socket properties set for ${socket.id}:`);
        console.log(`  - room: ${socket.room}`);
        console.log(`  - userType: ${socket.userType}`);
        console.log(`  - username: ${socket.username}`);
        
        socket.join(room);
        logClassroomLoad('join', room);
        const savedSlide = roomPresentationSlide.get(room);
        if (savedSlide && String(userType || '').toLowerCase() !== 'teacher') {
            socket.emit('presentation-slide-changed', savedSlide);
        }
        const clients = io.sockets.adapter.rooms.get(room);
        console.log('👥 Room', room, 'now has', clients.size, 'clients');
        
        // Log all clients in the room for debugging
        if (clients) {
            console.log('👥 Clients in room', room, ':');
            clients.forEach(clientId => {
                const clientInfo = userSessions.get(clientId);
                console.log('  - Socket ID:', clientId, 'User:', clientInfo ? `${clientInfo.userType} ${clientInfo.username}` : 'Unknown');
            });
        }
        
        // Update booking attendance when user enters classroom
        await updateBookingAttendance(room, userType, userId, username);
        
        // Send existing chat history to the new user (memory, or the saved class chat)
        await ensureClassroomChatLoaded(room);
        if (chatHistory.has(room)) {
            emitChatHistoryToSocket(socket, room);
        } else {
            console.log('📜 No chat history for room:', room);
        }

        try {
            const wbSt = getWbState(room);
            if (wbSt.active || (wbSt.strokes && wbSt.strokes.length)) {
                socket.emit('whiteboard-state-sync', {
                    room,
                    strokes: wbSt.strokes.slice(),
                    active: wbSt.active,
                });
            }
            const mediaSt = mediaControlStateByRoom.get(room);
            if (mediaSt && userType === 'student') {
                socket.emit('media-control', Object.assign({ room, targetRole: 'student' }, mediaSt));
            }
            flushPendingClassroomSettings(socket, room, userType, data, io);
            const classSettings = classroomSettingsByRoom.get(room) || defaultClassroomSettings();
            socket.emit('classroom-settings', Object.assign({ room }, classSettings));
        } catch (_wbJoin) {}

        // Send any existing lesson materials to the new participant (from database)
        loadLessonMaterialsFromDB(room).then(materials => {
            if (materials && materials.length > 0) {
                console.log(`📚 [SERVER] Sending ${materials.length} shared lesson materials to ${socket.id} (${userType}) in room ${room}`);
                socket.emit('lesson-materials-sync', { materials });
            } else {
                console.log(`📚 [SERVER] No lesson materials found in database for room ${room} (sending empty to ${socket.id}, ${userType})`);
                // Always send response, even if empty, so client knows sync completed
                socket.emit('lesson-materials-sync', { materials: [] });
            }
        }).catch(err => {
            console.error('❌ [SERVER] Error loading lesson materials for new participant:', err);
            // Send empty array on error
            socket.emit('lesson-materials-sync', { materials: [] });
        });
        
        // Also send a signaling message to indicate teacher presence
        if (userType === 'teacher') {
            const message = {
                id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
                room: room,
                userType: 'teacher',
                type: 'teacher-joined',
                data: { username },
                timestamp: Date.now(),
                createdAt: new Date().toISOString()
            };
            
            if (!signalingMessages.has(room)) {
                signalingMessages.set(room, []);
            }
            signalingMessages.get(room).push(message);
            
            console.log(`👨‍🏫 Teacher joined message stored for room ${room}`);

            // In-app notify student once when teacher enters the classroom
            try {
              const Booking = require('./models/Booking');
              const { notifyStudent } = require('./services/notifyService');
              const booking = await Booking.findOneAndUpdate(
                {
                  $or: [{ classroomId: room }, { classroomId: String(room) }],
                  teacherJoinedNotifiedAt: null,
                  status: { $nin: ['cancelled', 'cancelled_by_student_emergency', 'completed', 'Completed', 'absent'] },
                },
                { $set: { teacherJoinedNotifiedAt: new Date(), 'attendance.teacherEntered': true, 'attendance.teacherEnteredAt': new Date() } },
                { new: true }
              );
              if (booking && booking.studentId) {
                await notifyStudent(
                  booking.studentId,
                  'teacher-joined',
                  'Your teacher has joined the classroom. You can enter now.',
                  {
                    bookingId: String(booking._id),
                    actionUrl: '/student-waiting-room.html?bookingId=' + encodeURIComponent(String(booking._id)),
                    importance: 'actionable',
                  }
                );
              }
            } catch (tjErr) {
              console.warn('teacher-joined notify failed:', tjErr.message || tjErr);
            }
        }
        
        realtime.noteClassroomPeerJoined(room, socket);
        
        // Send updated participant count to all users in the room
        io.to(room).emit('room-users', { count: clients.size });
        console.log('👥 Sent participant count update:', clients.size);
    });

    // Handle disconnect-call event
    socket.on('disconnect-call', (data) => {
        const { room, userType } = data;
        console.log('🔚 Disconnect call signal received from:', userType, 'in room:', room);
        
        // Forward the disconnect signal to other users in the room
        socket.to(room).emit('disconnect-call', { userType });
        
        // Also store as a signaling message for REST API
        const message = {
            id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
            room: room,
            userType: userType,
            type: 'disconnect-call',
            data: { userType },
            timestamp: Date.now(),
            createdAt: new Date().toISOString()
        };
        
        if (!signalingMessages.has(room)) {
            signalingMessages.set(room, []);
            capMapSize(signalingMessages, 500);
        }
        signalingMessages.get(room).push(message);
        
        console.log(`🔚 Disconnect call message stored for room ${room}`);
    });

    // Handle class-finished event
    socket.on('class-finished', (data) => {
        const info = userSessions.get(socket.id);
        const room = (info && info.room) || (data && data.room);
        const userType = (info && info.userType) || (data && data.userType);
        const teacherId = data && data.teacherId;
        if (!room) return;
        console.log('🏁 Class finished signal received from:', userType, 'in room:', room);

        // Class is over: drop this room's chat so the next class starts clean.
        forgetClassroomChat(room);
        
        // Broadcast to all users in the room that the class is finished
        if (room) socket.to(room).emit('class-finished', { userType, teacherId, room });
        
        // Also store as a signaling message for REST API
        const message = {
            id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
            room: room,
            userType: userType,
            type: 'class-finished',
            data: { userType, teacherId },
            timestamp: Date.now(),
            createdAt: new Date().toISOString()
        };
        
        if (!signalingMessages.has(room)) {
            signalingMessages.set(room, []);
            capMapSize(signalingMessages, 500);
        }
        signalingMessages.get(room).push(message);
        
        console.log(`🏁 Class finished message stored for room ${room}`);
        logClassroomLoad('class-finished', room);
    });

    // Handle join-room event (for compatibility with client)
    socket.on('join-room', async (data) => {
        const { room, userType } = data;
        const username = userType === 'teacher' ? 'Teacher' : 'Student';
        const userId = socket.id;
        
        console.log('🚪 Client', socket.id, 'joining room:', room, 'as', userType, username);

        if (!(await disconnectIfClassroomUnauthenticated(socket, room))) {
            return;
        }

        if (room && room !== 'default-room') {
            try {
                if (db.readyState === 1) {
                    const bookingForGate = await Booking.findOne({ classroomId: room });
                    if (bookingForGate) {
                        const gate = getClassroomEntryGate(bookingForGate, Date.now());
                        if (!gate.allowed && (gate.code === 'TOO_EARLY' || gate.code === 'SESSION_ENDED')) {
                            socket.emit('entry-denied', {
                                code: gate.code,
                                opensAt: gate.opensAt,
                                scheduledStart: gate.scheduledStart,
                                message: gate.message || 'Classroom entry is not allowed.',
                                earlyEntryMinutes: currentEarlyEntryMinutes(),
                            });
                            return;
                        }
                    }
                }
            } catch (gateErr) {
                console.warn('classroom entry gate (join-room) error:', gateErr.message);
            }
        }
        
        // Store user session information
        userSessions.set(socket.id, { room, userType, userId, username });
        cancelPeerLeave(room, userType);
        
        // Set socket properties for room status detection
        socket.room = room;
        socket.userType = userType;
        socket.username = username;
        if (userType && (userId || username)) {
            socket.presenceKey = `${String(userType).toLowerCase()}:${String(userId || username).trim()}`;
        }
        
        console.log(`🔧 Socket properties set for ${socket.id}:`);
        console.log(`  - room: ${socket.room}`);
        console.log(`  - userType: ${socket.userType}`);
        console.log(`  - username: ${socket.username}`);
        
        socket.join(room);
        logClassroomLoad('join', room);
        const savedSlide = roomPresentationSlide.get(room);
        if (savedSlide && String(userType || '').toLowerCase() !== 'teacher') {
            socket.emit('presentation-slide-changed', savedSlide);
        }
        const clients = io.sockets.adapter.rooms.get(room);
        console.log('👥 Room', room, 'now has', clients.size, 'clients');
        
        // Log all clients in the room for debugging
        if (clients) {
            console.log('👥 Clients in room', room, ':');
            clients.forEach(clientId => {
                const clientInfo = userSessions.get(clientId);
                console.log('  - Socket ID:', clientId, 'User:', clientInfo ? `${clientInfo.userType} ${clientInfo.username}` : 'Unknown');
            });
        }
        
        // Update booking attendance when user enters classroom
        await updateBookingAttendance(room, userType, userId, username);
        
        // Send existing chat history to the new user (memory, or the saved class chat)
        await ensureClassroomChatLoaded(room);
        if (chatHistory.has(room)) {
            emitChatHistoryToSocket(socket, room);
        } else {
            console.log('📜 No chat history for room:', room);
        }

        try {
            const wbSt = getWbState(room);
            if (wbSt.active || (wbSt.strokes && wbSt.strokes.length)) {
                socket.emit('whiteboard-state-sync', {
                    room,
                    strokes: wbSt.strokes.slice(),
                    active: wbSt.active,
                });
            }
            const mediaSt = mediaControlStateByRoom.get(room);
            if (mediaSt && userType === 'student') {
                socket.emit('media-control', Object.assign({ room, targetRole: 'student' }, mediaSt));
            }
            flushPendingClassroomSettings(socket, room, userType, data, io);
            const classSettings = classroomSettingsByRoom.get(room) || defaultClassroomSettings();
            socket.emit('classroom-settings', Object.assign({ room }, classSettings));
        } catch (_wbJoin) {}
        
        // Also send a signaling message to indicate teacher presence
        if (userType === 'teacher') {
            const message = {
                id: crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'),
                room: room,
                userType: 'teacher',
                type: 'teacher-joined',
                data: { username },
                timestamp: Date.now(),
                createdAt: new Date().toISOString()
            };
            
            if (!signalingMessages.has(room)) {
                signalingMessages.set(room, []);
            capMapSize(signalingMessages, 500);
            }
            signalingMessages.get(room).push(message);
            
            console.log(`👨‍🏫 Teacher joined message stored for room ${room}`);

            try {
              const Booking = require('./models/Booking');
              const { notifyStudent } = require('./services/notifyService');
              const booking = await Booking.findOneAndUpdate(
                {
                  $or: [{ classroomId: room }, { classroomId: String(room) }],
                  teacherJoinedNotifiedAt: null,
                  status: { $nin: ['cancelled', 'cancelled_by_student_emergency', 'completed', 'Completed', 'absent'] },
                },
                { $set: { teacherJoinedNotifiedAt: new Date(), 'attendance.teacherEntered': true, 'attendance.teacherEnteredAt': new Date() } },
                { new: true }
              );
              if (booking && booking.studentId) {
                await notifyStudent(
                  booking.studentId,
                  'teacher-joined',
                  'Your teacher has joined the classroom. You can enter now.',
                  {
                    bookingId: String(booking._id),
                    actionUrl: '/student-waiting-room.html?bookingId=' + encodeURIComponent(String(booking._id)),
                    importance: 'actionable',
                  }
                );
              }
            } catch (tjErr) {
              console.warn('teacher-joined notify failed:', tjErr.message || tjErr);
            }
        }
        
        realtime.noteClassroomPeerJoined(room, socket);
    });
    
    socket.on('ready', ({ room } = {}) => {
        if (realtime.isClassroomObserver(socket)) return;
        const target = room || socket.room;
        if (!target) return;
        socket.emit('ready');
    });

    socket.on('offer', ({ room, offer }) => {
        console.log('📤 Forwarding offer to room:', room);
        console.log('📤 Offer type:', offer.type);
        console.log('📤 Offer SDP length:', offer.sdp ? offer.sdp.length : 'No SDP');
        console.log('📤 Sender socket ID:', socket.id);
        
        // Get the room to see how many clients are in it
        const clients = io.sockets.adapter.rooms.get(room);
        console.log('📤 Clients in room:', clients ? clients.size : 0);
        
        // Log all clients in the room for debugging
        if (clients) {
            console.log('📤 Clients in room', room, ':');
            clients.forEach(clientId => {
                const clientInfo = userSessions.get(clientId);
                console.log('  - Socket ID:', clientId, 'User:', clientInfo ? `${clientInfo.userType} ${clientInfo.username}` : 'Unknown');
            });
        }
        
        // Check if sender is in the room
        if (clients && clients.has(socket.id)) {
            console.log('📤 Sender is in the room');
        } else {
            console.log('❌ Sender is NOT in the room!');
        }
        
        if (realtime.isClassroomObserver(socket)) return;
        realtime.emitToOppositeRole(room, socket, 'offer', { offer });
        console.log('📤 Offer forwarded successfully');
    });

    // Handle room info broadcast for debugging
    socket.on('room-info-broadcast', (data) => {
        console.log('🏠 Room info broadcast received from:', data.userType, data.username);
        console.log('🏠 Room:', data.room);
        console.log('🏠 Socket ID:', data.socketId);
        console.log('🏠 Timestamp:', data.timestamp);
        
        // Broadcast this info to all other users in the same room
        socket.to(data.room).emit('room-info-received', {
            from: data.userType + ' ' + data.username,
            room: data.room,
            socketId: data.socketId,
            timestamp: data.timestamp
        });
    });
    
    socket.on('answer', ({ room, answer }) => {
        console.log('📤 Forwarding answer to room:', room);
        if (realtime.isClassroomObserver(socket)) return;
        realtime.emitToOppositeRole(room, socket, 'answer', { answer });
    });
    
    socket.on('ice-candidate', ({ room, candidate }) => {
        console.log('📤 Forwarding ICE candidate to room:', room);
        if (realtime.isClassroomObserver(socket)) return;
        realtime.emitToOppositeRole(room, socket, 'ice-candidate', { candidate });
    });

    socket.on('request-ice-restart', ({ room }) => {
        console.log('🔄 ICE restart requested in room:', room);
        if (realtime.isClassroomObserver(socket)) return;
        realtime.emitToOppositeRole(room, socket, 'request-ice-restart', {});
    });
    
    // Handle chat messages
    socket.on('chat-message', (messageData) => {
        if (!messageData || typeof messageData !== 'object') return;
        // Room comes from the socket's join, not the message body.
        const info = userSessions.get(socket.id);
        const room = info && info.room;
        if (!room) return;
        const sender = messageData.sender || messageData.username;
        const message =
            messageData.message == null ? '' : String(messageData.message);
        const screened = chatLanguage.screenMessage(message);
        const payload = {
          ...messageData,
          sender,
          message: screened.display,
          display: screened.display,
          flagged: screened.flagged,
          flagUncertain: screened.flagged,
        };
        if (screened.flagged) {
          payload.originalMessage = screened.original;
        }

        if (!chatHistory.has(room)) {
            chatHistory.set(room, []);
            capMapSize(chatHistory, 500);
        }

        const roomHistory = chatHistory.get(room);
        roomHistory.push(payload);

        if (roomHistory.length > 50) {
            roomHistory.shift();
        }

        rememberClassroomChat(room);
        broadcastChatMessage(io, room, payload);
    });

    // Handle reward giving
    socket.on('give-reward', (rewardData) => {
        const { type, teacherId, studentId, bookingId, reason } = rewardData;
        console.log('🏆 Teacher', teacherId, 'gave', type, 'reward to student', studentId);
        
        // Get user session info to verify it's a teacher
        const userInfo = userSessions.get(socket.id);
        if (!userInfo || userInfo.userType !== 'teacher') {
            console.log('❌ Non-teacher attempted to give reward:', userInfo ? userInfo.userType : 'unknown');
            return;
        }
        
        // Get room from user session
        const room = userInfo.room;
        
        // Broadcast reward to all users in the room
        const clients = io.sockets.adapter.rooms.get(room);
        console.log('🏆 Broadcasting reward to', clients ? clients.size : 0, 'clients in room', room);
        
        // Send reward to all users in the room
        io.to(room).emit('reward-received', {
            type: type,
            teacherId: teacherId,
            studentId: studentId,
            bookingId: bookingId,
            reason: reason,
            timestamp: new Date().toISOString()
        });
        
        // Also add reward as a system message to chat history
        const rewardMessage = {
            username: 'System',
            message: `🏆 Teacher gave a ${type === 'cookie' ? '🍪 Cookie' : '⭐ Star'} reward to the student!`,
            timestamp: new Date().toLocaleTimeString(),
            isReward: true,
            rewardType: type
        };
        
        // Store in chat history
        if (!chatHistory.has(room)) {
            chatHistory.set(room, []);
            capMapSize(chatHistory, 500);
        }
        const roomHistory = chatHistory.get(room);
        roomHistory.push(rewardMessage);
        
        // Keep only last 50 messages
        if (roomHistory.length > 50) {
            roomHistory.shift();
        }
        
        console.log(`🏆 Reward given in room ${room}: ${teacherId} -> ${studentId} (${type})`);
    });
    
    // Handle student absent notification
    socket.on('student-absent', (data) => {
        const { room, studentId, bookingId } = data;
        console.log('🚫 Student absent notification:', data);
        
        // Get user session info to verify it's a student
        const userInfo = userSessions.get(socket.id);
        if (!userInfo || userInfo.userType !== 'student') {
            console.log('❌ Non-student attempted to send absent notification:', userInfo ? userInfo.userType : 'unknown');
            return;
        }
        
        // Notify teacher about student absence
        socket.to(room).emit('student-absent-notification', {
            studentId: studentId,
            studentName: userInfo.username,
            bookingId: bookingId,
            timestamp: new Date().toISOString()
        });
        
        console.log(`🚫 Student absent notification sent for room ${room}: ${studentId}`);
    });
    
    // Typing indicator. Room is the socket's joined room, not a room from the client.
    socket.on('typing', (data) => {
        const info = userSessions.get(socket.id);
        if (!info || !info.room || String(info.userType || '') === 'observer') return;
        const raw = data && typeof data.label === 'string' ? data.label : '';
        const label = raw.replace(/[\r\n]/g, ' ').trim().slice(0, 40) || info.username || 'Someone';
        socket.to(info.room).emit('user-typing', { label });
    });

    socket.on('stop-typing', () => {
        const info = userSessions.get(socket.id);
        if (!info || !info.room) return;
        socket.to(info.room).emit('user-stop-typing', {});
    });
    
    // Handle disconnection
    socket.on('disconnect', () => {
        console.log('User disconnected:', socket.id);
        
        // Get user info before cleanup
        const userInfo = userSessions.get(socket.id);
        if (userInfo) {
            const { room, userType, username } = userInfo;
            console.log(`👋 ${userType} ${username} left room ${room}`);
            
            // Wait before saying they left. A weak signal reconnects inside this window.
            schedulePeerLeave(room, userType, username);
            
            // Get updated participant count after user leaves
            const clients = io.sockets.adapter.rooms.get(room);
            const updatedCount = clients ? clients.size - 1 : 0; // Subtract 1 because socket hasn't left yet
            
            // Send updated participant count to remaining users in the room
            if (updatedCount > 0) {
                socket.to(room).emit('room-users', { count: updatedCount });
                console.log('👥 Sent updated participant count after user left:', updatedCount);
            }
            if (room && String(userType || '') !== 'observer') {
                realtime.schedulePeerReady(room);
            }
            socket.to(room).emit('user-stop-typing', {});
        }
        
        // Clean up user session
        try {
          const leftRoom = (userSessions.get(socket.id) || {}).room || socket.room;
          if (leftRoom) {
            const roomSet = io.sockets.adapter.rooms.get(leftRoom);
            if (!roomSet || roomSet.size <= 1) {
              whiteboardStateByRoom.delete(leftRoom);
              mediaControlStateByRoom.delete(leftRoom);
              // Keep classroomSettingsByRoom so a teacher refresh does not unlock Videos
            }
          }
        } catch (_cleanErr) {}
        pendingClassroomSettingsBySocket.delete(socket.id);
        userSessions.delete(socket.id);
        logClassroomLoad('leave', (userInfo && userInfo.room) || socket.room);
    });

    socket.on('media-path', (data) => {
        const info = userSessions.get(socket.id);
        const roomId = info && info.room;
        if (!roomId) return;
        const pathKind = data && data.path === 'relay' ? 'relay' : 'direct';
        console.log(`[class-capacity] media-path path=${pathKind} room=${roomId}`);
    });
    
    // Presentation events
    socket.on('presentation-started', (data) => {
        console.log('🎬 Presentation started in room:', data.room);
        socket.to(data.room).emit('presentation-started', {
            slides: data.slides,
            currentSlideIndex: data.currentSlideIndex
        });
    });
    
    socket.on('presentation-slide-changed', (data) => {
        broadcastPresentationSlide(socket, data);
    });

    socket.on('slide-changed', (data) => {
        broadcastPresentationSlide(socket, data);
    });
    
    socket.on('presentation-ended', (data) => {
        console.log('🎬 Presentation ended in room:', data.room);
        socket.to(data.room).emit('presentation-ended', {});
    });
    
    // Presenter Mode Handlers for PDF synchronization
    socket.on('presenter-mode-start', (data) => {
        const { room } = data;
        console.log('📺 [SERVER] Presenter mode started in room:', room, 'by socket:', socket.id);
        // Broadcast to all students in the room
        socket.to(room).emit('presenter-mode-start', { room });
    });
    
    socket.on('presenter-mode-stop', (data) => {
        const { room } = data;
        console.log('⏹️ [SERVER] Presenter mode stopped in room:', room, 'by socket:', socket.id);
        // Broadcast to all students in the room
        socket.to(room).emit('presenter-mode-stop', { room });
    });
    
    socket.on('presenter-sync-update', (data = {}) => {
        const { room, page, scrollTop, scrollLeft, materialId } = data;
        if (!room) {
            console.warn('⚠️ [SERVER] presenter-sync-update missing room', data);
            return;
        }
        const fromSync = presentationSlidePayload({
            room,
            materialId,
            page,
            slideIndex: data.slideIndex != null ? data.slideIndex : (page != null ? Number(page) - 1 : undefined),
            currentSlideIndex: data.slideIndex != null ? data.slideIndex : (page != null ? Number(page) - 1 : undefined),
            totalSlides: data.totalSlides,
            slideUrl: data.slideUrl || null,
            renderMode: data.renderMode || null,
        });
        if (fromSync) roomPresentationSlide.set(room, fromSync);
        socket.to(room).emit('presenter-sync-update', data);
        console.log('📄 [SERVER] presenter-sync-update broadcast', {
            room,
            page,
            scrollTop,
            scrollLeft,
            materialId
        });
    });

    // Reward animation handler (teacher sends reward to students)
    socket.on('reward-animation', (data) => {
        const { room, type } = data || {};
        console.log('🎁 [SERVER] Reward animation received:', type, 'in room:', room, 'from socket:', socket.id);
        const userInfo = userSessions.get(socket.id);
        const role = (userInfo && userInfo.userType) || socket.userType || '';
        console.log('🎁 [SERVER] User info:', userInfo, 'role:', role);
        
        if (role === 'teacher' && room && (type === 'flag' || type === 'cookie' || type === 'star')) {
            const clients = io.sockets.adapter.rooms.get(room);
            const clientCount = clients ? clients.size : 0;
            console.log('🎁 [SERVER] Broadcasting reward animation to', clientCount, 'clients in room:', room);
            io.to(room).emit('reward-animation', { type, room });
            console.log('✅ [SERVER] Reward animation broadcasted to room:', room);
        } else {
            console.warn('⚠️ [SERVER] Reward animation rejected:', {
              role,
              type,
              room,
              hasSession: !!userInfo,
            });
        }
    });

    // Lesson material sharing
    // Helper function to load materials from database
    async function loadLessonMaterialsFromDB(room) {
        try {
            console.log(`📚 [SERVER] Loading lesson materials from DB for room: ${room}`);
            const materials = await LessonMaterial.find({ room }).sort({ uploadedAt: -1 }).lean();
            console.log(`📚 [SERVER] Found ${materials.length} materials in DB for room ${room}`);
            
            const mapped = materials.map(m => ({
                id: m.materialId,
                name: m.name,
                type: m.type,
                size: m.size,
                data: m.data,
                uploader: m.uploader,
                uploadedAt: m.uploadedAt.getTime(),
                presentationType: m.presentationType || 'file',
                embedUrl: m.embedUrl || '',
                html5EntryUrl: m.html5EntryUrl || ''
            })).filter(m => {
                const pType = m.presentationType || 'file';
                if (pType === 'office_embed' && m.embedUrl) return true;
                if (pType === 'html5_zip' && m.html5EntryUrl) return true;
                const hasValidData = m.data && m.data.length >= 100;
                if (!hasValidData) {
                    console.warn(`⚠️ [SERVER] Filtering out material ${m.name} - missing or invalid data (length: ${m.data?.length || 0})`);
                }
                return hasValidData;
            });
            
            console.log(`📚 [SERVER] Mapped ${mapped.length} valid materials (filtered ${materials.length - mapped.length} invalid), data present:`, mapped.map(m => ({ name: m.name, hasData: !!m.data, dataLength: m.data?.length })));
            
            return mapped;
        } catch (err) {
            console.error('❌ [SERVER] Error loading lesson materials from DB:', err);
            return [];
        }
    }

    socket.on('lesson-upload', async (data = {}) => {
        try {
            const { room, material } = data;
            const pType = material && (material.presentationType || 'file');
            const hasEmbed = pType === 'office_embed' && material && material.embedUrl;
            const hasHtml5 = pType === 'html5_zip' && material && material.html5EntryUrl;
            if (!room || !material || (!material.data && !hasEmbed && !hasHtml5)) {
                console.warn('⚠️ Invalid lesson-upload request:', { room, hasMaterial: !!material, hasData: !!(material && material.data) });
                return;
            }

            console.log(`📤 [SERVER] ========== lesson-upload RECEIVED ==========`);
            console.log(`📤 [SERVER] Room: "${room}"`);
            console.log(`📤 [SERVER] Material: ${material.name}`);
            console.log(`📤 [SERVER] Type: ${material.type}`);
            console.log(`📤 [SERVER] Data length: ${material.data?.length || 0} bytes`);
            console.log(`📤 [SERVER] Size: ${material.size || 'unknown'} bytes`);

            const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB cap to match Socket.IO buffer size
            if (material.size && material.size > MAX_FILE_SIZE) {
                console.warn(`⚠️ File ${material.name} is too large: ${material.size} bytes (max ${MAX_FILE_SIZE})`);
                socket.emit('lesson-upload-error', {
                    message: `File "${material.name}" is too large to share (max 10 MB). File size: ${(material.size / 1024 / 1024).toFixed(2)} MB`
                });
                return;
            }
            
            // Log file type for debugging
            if (material.type && material.type.includes('pdf')) {
                console.log(`📄 [SERVER] Processing PDF file: ${material.name}, size: ${(material.data?.length || 0) / 1024} KB`);
            }

            const materialId =
                material.id ||
                material.materialId ||
                (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'));
            const uploader = material.uploader || socket.username || 'Unknown';

            // Check if material already exists for this room
            let lessonMaterial;
            const existing = await LessonMaterial.findOne({ room, materialId });
            if (existing) {
                console.log(`📚 Material ${materialId} already exists in room ${room}, updating...`);
                existing.name = material.name || existing.name;
                existing.type = material.type || existing.type;
                existing.size = material.size || existing.size;
                if (material.data) existing.data = material.data;
                existing.presentationType = material.presentationType || existing.presentationType || 'file';
                existing.embedUrl = material.embedUrl || existing.embedUrl || '';
                existing.html5EntryUrl = material.html5EntryUrl || existing.html5EntryUrl || '';
                existing.html5PackagePath = material.html5PackagePath || existing.html5PackagePath || '';
                existing.uploader = uploader;
                await existing.save();
                lessonMaterial = existing;
                console.log(`💾 [SERVER] Updated lesson material in database:`);
                console.log(`   - Name: ${material.name}`);
                console.log(`   - Room: "${room}"`);
                console.log(`   - Material ID: ${materialId}`);
                console.log(`   - Size: ${material.size || 0} bytes`);
                console.log(`   - Data length: ${material.data?.length || 0} bytes`);
            } else {
                // Save to database
                lessonMaterial = new LessonMaterial({
                    room: room,
                    materialId: materialId,
                    name: material.name || 'Untitled material',
                    type: material.type || 'application/octet-stream',
                    size: material.size || 0,
                    data: material.data || '',
                    presentationType: material.presentationType || 'file',
                    embedUrl: material.embedUrl || '',
                    html5EntryUrl: material.html5EntryUrl || '',
                    html5PackagePath: material.html5PackagePath || '',
                    uploader: uploader,
                    uploadedAt: material.uploadedAt ? new Date(material.uploadedAt) : new Date()
                });

                await lessonMaterial.save();
                console.log(`💾 [SERVER] Saved lesson material to database:`);
                console.log(`   - Name: ${material.name}`);
                console.log(`   - Room: "${room}"`);
                console.log(`   - Material ID: ${materialId}`);
                console.log(`   - Size: ${material.size || 0} bytes`);
                console.log(`   - Data length: ${material.data?.length || 0} bytes`);
                
                // Verify the save by checking database
                const verifySave = await LessonMaterial.findOne({ room, materialId });
                if (verifySave) {
                    console.log(`✅ [SERVER] Verified: Material saved successfully in room "${room}"`);
                } else {
                    console.error(`❌ [SERVER] ERROR: Material save verification failed! Material not found in database!`);
                }
            }

            // Also update in-memory cache for quick access
            const entry = {
                id: materialId,
                name: lessonMaterial.name,
                type: lessonMaterial.type,
                size: lessonMaterial.size,
                data: lessonMaterial.data,
                uploader: lessonMaterial.uploader,
                uploadedAt: lessonMaterial.uploadedAt.getTime(),
                presentationType: lessonMaterial.presentationType || 'file',
                embedUrl: lessonMaterial.embedUrl || '',
                html5EntryUrl: lessonMaterial.html5EntryUrl || ''
            };

            const materials = lessonMaterialsByRoom.get(room) || [];
            const existingIndex = materials.findIndex(item => item.id === entry.id);
            if (existingIndex >= 0) {
                materials[existingIndex] = entry;
            } else {
                materials.push(entry);
            }
            lessonMaterialsByRoom.set(room, materials);

            // Get all clients in the room to verify broadcast
            const clients = io.sockets.adapter.rooms.get(room);
            const clientCount = clients ? clients.size : 0;
            console.log(`📚 ${entry.name} shared in room ${room} by ${entry.uploader} (${clientCount} clients in room)`);
            
            // Broadcast to all clients in the room (including sender for consistency)
            io.in(room).emit('lesson-uploaded', { material: entry });
            console.log(`📤 Broadcasted lesson-uploaded to room ${room} (${clientCount} clients should receive it)`);
            
            // Also trigger a materials sync for all clients in the room to ensure they have all materials
            const allMaterials = await loadLessonMaterialsFromDB(room);
            
            // Reuse existing clients variable for logging
            console.log(`📚 [SERVER] Broadcasting lesson-materials-sync to room "${room}" with ${allMaterials.length} materials to ${clientCount} clients`);
            
            if (allMaterials.length > 0) {
                console.log(`📚 [SERVER] Materials being broadcasted:`, allMaterials.map(m => ({
                    id: m.id,
                    name: m.name,
                    type: m.type,
                    hasData: !!m.data,
                    dataLength: m.data?.length || 0
                })));
            } else {
                console.warn(`⚠️ [SERVER] WARNING: No materials found for room "${room}"! This means students will receive empty array.`);
                console.log(`💡 [SERVER] Possible reasons:`);
                console.log(`  1. Materials were not saved to database`);
                console.log(`  2. Room ID mismatch (teacher room: "${room}")`);
                console.log(`  3. Database query failed`);
            }
            
            io.in(room).emit('lesson-materials-sync', { materials: allMaterials });
            console.log(`✅ [SERVER] lesson-materials-sync broadcasted to room ${room}`);
        } catch (err) {
            console.error('Error handling lesson-upload:', err);
            socket.emit('lesson-upload-error', {
                message: 'Failed to share lesson material.'
            });
        }
    });

    socket.on('lesson-materials-request', async (data = {}) => {
        try {
            const { room } = data;
            if (!room) {
                console.warn('⚠️ [SERVER] lesson-materials-request: missing room');
                return;
            }
            
            const userInfo = userSessions.get(socket.id);
            const userType = userInfo ? userInfo.userType : 'unknown';
            
            console.log(`📚 [SERVER] ========== lesson-materials-request RECEIVED ==========`);
            console.log(`📚 [SERVER] From: ${socket.id} (${userType})`);
            console.log(`📚 [SERVER] Requested room: "${room}"`);
            
            // Load from database first, then sync cache
            const materials = await loadLessonMaterialsFromDB(room);
            
            console.log(`📚 [SERVER] Loaded ${materials.length} materials from DB for room "${room}"`);
            
            if (materials.length === 0) {
                console.warn(`⚠️ [SERVER] WARNING: No materials found in database for room "${room}"`);
                console.log(`💡 [SERVER] Checking if room exists in database...`);
                
                // Check if any materials exist in database at all
                const allMaterials = await LessonMaterial.find({}).select('room materialId name').limit(5);
                if (allMaterials.length > 0) {
                    console.log(`📚 [SERVER] Found materials in database for these rooms:`, [...new Set(allMaterials.map(m => m.room))]);
                    console.log(`💡 [SERVER] Possible room mismatch! Teacher might be using a different room ID.`);
                } else {
                    console.log(`📚 [SERVER] No materials found in database at all. Teacher may not have uploaded any files yet.`);
                }
            } else {
                console.log(`📚 [SERVER] Materials found:`, materials.map(m => ({
                    id: m.id,
                    name: m.name,
                    type: m.type,
                    hasData: !!m.data,
                    dataLength: m.data?.length || 0
                })));
            }
            
            // Update cache
            if (materials.length > 0) {
                lessonMaterialsByRoom.set(room, materials);
                console.log(`📚 [SERVER] Updated cache for room ${room} with ${materials.length} materials`);
            }
            
            socket.emit('lesson-materials-sync', { materials });
            console.log(`✅ [SERVER] Sent ${materials.length} lesson materials to ${socket.id} (${userType}) for room "${room}"`);
        } catch (err) {
            console.error('❌ [SERVER] Error handling lesson-materials-request:', err);
            // Fallback to cache if DB fails
            const materials = lessonMaterialsByRoom.get(data.room) || [];
            console.log(`📚 [SERVER] Using cache fallback: ${materials.length} materials`);
            socket.emit('lesson-materials-sync', { materials });
        }
    });

    // Handle lesson file selection (teacher selects a file to display)
    socket.on('lesson-file-select', (data = {}) => {
        try {
            const { room, materialId, material } = data;
            if (!room) {
                console.warn('⚠️ [SERVER] lesson-file-select: missing room');
                return;
            }
            
            // Get sender info
            const senderInfo = userSessions.get(socket.id);
            const senderType = senderInfo ? senderInfo.userType : 'unknown';
            
            // Get all clients in the room to verify broadcast
            const clients = io.sockets.adapter.rooms.get(room);
            const clientCount = clients ? clients.size : 0;
            
            console.log(`📚 [SERVER] ========== lesson-file-select RECEIVED ==========`);
            console.log(`📚 [SERVER] From: ${socket.id} (${senderType})`);
            console.log(`📚 [SERVER] Room: ${room}`);
            console.log(`📚 [SERVER] Material: ${material ? material.name : 'clear'}`);
            console.log(`📚 [SERVER] Material data:`, { 
                hasMaterial: !!material, 
                hasId: !!(material?.id), 
                hasData: !!(material?.data),
                dataLength: material?.data?.length || 0,
                materialName: material?.name,
                materialId: material?.id
            });
            
            // List all clients in the room
            if (clients && clients.size > 0) {
                console.log(`📚 [SERVER] Clients in room ${room} (${clientCount} total):`);
                clients.forEach(clientId => {
                    const clientInfo = userSessions.get(clientId);
                    console.log(`  - ${clientId}: ${clientInfo ? `${clientInfo.userType} ${clientInfo.username}` : 'Unknown'}`);
                });
            } else {
                console.warn(`⚠️ [SERVER] No clients found in room ${room}!`);
            }
            
            // Check if material data is within size limits (base64 encoded can be larger)
            const dataSize = material?.data?.length || 0;
            const maxDataSize = 15 * 1024 * 1024; // 15 MB (accounts for base64 encoding)
            
            if (material && dataSize > maxDataSize) {
                console.error(`❌ [SERVER] Material data too large: ${(dataSize / 1024 / 1024).toFixed(2)} MB (max ${maxDataSize / 1024 / 1024} MB)`);
                socket.emit('lesson-upload-error', {
                    message: `File "${material.name}" is too large to share. Please compress it or use a smaller file.`
                });
                return;
            }
            
            // Broadcast to all clients in the room (including sender for consistency)
            io.in(room).emit('lesson-file-select', { materialId, material });
            console.log(`✅ [SERVER] lesson-file-select broadcasted to ${clientCount} clients in room ${room}, data size: ${(dataSize / 1024 / 1024).toFixed(2)} MB`);
        } catch (err) {
            console.error('❌ [SERVER] Error handling lesson-file-select:', err);
        }
    });

    // Handle PDF navigation synchronization (teacher scrolls/changes pages)
    socket.on('pdf-navigation', (data = {}) => {
        try {
            const { room, scrollTop, scrollLeft, page, materialId } = data;
            if (!room) {
                console.warn('⚠️ [SERVER] pdf-navigation: missing room');
                return;
            }
            
            const senderInfo = userSessions.get(socket.id);
            const senderType = senderInfo ? senderInfo.userType : 'unknown';
            
            // Only teachers can control navigation
            if (senderType !== 'teacher') {
                console.warn('⚠️ [SERVER] pdf-navigation: only teachers can control navigation');
                return;
            }
            
            // Forward to all students in the room (but not back to teacher)
            socket.to(room).emit('pdf-navigation', { scrollTop, scrollLeft, page, materialId });
            console.log(`📄 [SERVER] PDF navigation forwarded from teacher to students in room ${room}`, { scrollTop, scrollLeft, page, materialId });
        } catch (err) {
            console.error('❌ [SERVER] Error handling pdf-navigation:', err);
        }
    });

    // Lesson video follow-mode (teacher play/pause/seek → students)
    socket.on('lesson-video-sync', (data = {}) => {
        try {
            const room = data.room;
            if (!room) {
                console.warn('⚠️ [SERVER] lesson-video-sync: missing room');
                return;
            }
            const senderInfo = userSessions.get(socket.id);
            const senderType = (senderInfo && senderInfo.userType) || socket.userType || '';
            if (senderType !== 'teacher') {
                console.warn('⚠️ [SERVER] lesson-video-sync: only teachers can sync video playback');
                return;
            }
            const currentTime = Number(data.currentTime);
            if (!Number.isFinite(currentTime)) {
                console.warn('⚠️ [SERVER] lesson-video-sync: invalid currentTime');
                return;
            }
            const payload = {
                room,
                videoId: data.videoId || '',
                src: typeof data.src === 'string' ? data.src : '',
                playing: !!data.playing,
                currentTime,
                rate: Number.isFinite(Number(data.rate)) ? Number(data.rate) : 1,
                updatedAt: data.updatedAt || Date.now()
            };
            io.to(room).emit('lesson-video-sync', payload);
        } catch (err) {
            console.error('❌ [SERVER] Error handling lesson-video-sync:', err);
        }
    });


  // Teacher media control (mic/camera lock for students)
  socket.on('media-control', (data = {}) => {
    try {
      const room = data.room || socket.room;
      const sender = userSessions.get(socket.id);
      if (!room || !sender || sender.userType !== 'teacher') return;
      const clients = io.sockets.adapter.rooms.get(room);
      if (!clients) return;
      const prev = mediaControlStateByRoom.get(room) || {};
      const next = Object.assign({}, prev);
      if (typeof data.audio === 'boolean') next.audio = data.audio;
      if (typeof data.video === 'boolean') next.video = data.video;
      mediaControlStateByRoom.set(room, next);
      const payload = Object.assign({ room, targetRole: 'student' }, next);
      clients.forEach((clientId) => {
        if (clientId === socket.id) return;
        const info = userSessions.get(clientId);
        if (info && info.userType === 'student') {
          io.to(clientId).emit('media-control', payload);
        }
      });
      socket.emit('media-control-state', next);
    } catch (err) {
      console.error('Error handling media-control:', err);
    }
  });

  // Teacher classroom settings (e.g. student Videos tab access)
  socket.on('classroom-settings', (data = {}) => {
    try {
      const room = data.room || socket.room;
      const sender = userSessions.get(socket.id);
      const role = (sender && sender.userType) || socket.userType;
      const hasVideos = typeof data.videosAllowed === 'boolean';
      const hasPen = typeof data.penAllowed === 'boolean';
      if (!hasVideos && !hasPen) return;
      const partial = {};
      if (hasVideos) partial.videosAllowed = data.videosAllowed;
      if (hasPen) partial.penAllowed = data.penAllowed;
      if (sender && role !== 'teacher') {
        console.warn('classroom-settings ignored (not teacher)', {
          socketId: socket.id,
          room,
          role,
        });
        return;
      }
      if (!sender || !room || role !== 'teacher') {
        pendingClassroomSettingsBySocket.set(socket.id, Object.assign({
          room: room || null,
        }, partial));
        console.log('classroom-settings queued until join', socket.id, partial);
        return;
      }
      try {
        socket.join(room);
      } catch (_joinErr) {}
      const payload = applyClassroomSettings(room, partial, io);
      socket.emit('classroom-settings-ack', payload);
    } catch (err) {
      console.error('Error handling classroom-settings:', err);
    }
  });

  socket.on('classroom-settings-request', (data = {}) => {
    try {
      const room = data.room || socket.room;
      if (!room) return;
      const settings = classroomSettingsByRoom.get(room) || defaultClassroomSettings();
      socket.emit('classroom-settings', Object.assign({ room }, settings));
    } catch (err) {
      console.error('Error handling classroom-settings-request:', err);
    }
  });

  socket.on('whiteboard-mode-start', (data = {}) => {
    try {
      const room = data.room || socket.room;
      const sender = userSessions.get(socket.id);
      if (!room || !sender || sender.userType !== 'teacher') return;
      const st = getWbState(room);
      st.active = true;
      socket.to(room).emit('whiteboard-mode-start', { room });
      socket.to(room).emit('whiteboard-state-sync', { room, strokes: st.strokes.slice(), active: true });
    } catch (err) {
      console.error('Error whiteboard-mode-start:', err);
    }
  });
  socket.on('whiteboard-mode-stop', (data = {}) => {
    try {
      const room = data.room || socket.room;
      const sender = userSessions.get(socket.id);
      if (!room || !sender || sender.userType !== 'teacher') return;
      const st = getWbState(room);
      st.active = false;
      socket.to(room).emit('whiteboard-mode-stop', { room });
    } catch (err) {
      console.error('Error whiteboard-mode-stop:', err);
    }
  });
  socket.on('whiteboard-state-request', (data = {}) => {
    try {
      const room = data.room || socket.room;
      if (!room) return;
      const st = getWbState(room);
      socket.emit('whiteboard-state-sync', { room, strokes: st.strokes.slice(), active: st.active });
    } catch (err) {
      console.error('Error whiteboard-state-request:', err);
    }
  });

  // Whiteboard / Annotation forwarding
  socket.on('whiteboard-draw', (data) => {
    try {
      const room = (data && data.room) || socket.room;
      if (!room || !data) return;
      const x0 = Number(data.x0);
      const y0 = Number(data.y0);
      const x1 = Number(data.x1);
      const y1 = Number(data.y1);
      if (![x0, y0, x1, y1].every(Number.isFinite)) return;
      const stroke = {
        x0, y0, x1, y1,
        color: typeof data.color === 'string' ? data.color.slice(0, 32) : '#ff0000',
        width: Number.isFinite(Number(data.width)) ? Number(data.width) : 8,
        tool: data.tool === 'eraser' ? 'eraser' : 'draw',
      };
      const st = getWbState(room);
      st.strokes.push(stroke);
      if (st.strokes.length > WB_STROKE_CAP) {
        st.strokes.splice(0, st.strokes.length - WB_STROKE_CAP);
      }
      socket.to(room).emit('whiteboard-draw', Object.assign({ room }, stroke));
    } catch (err) {
      console.error('Error forwarding whiteboard-draw:', err);
    }
  });

  socket.on('whiteboard-clear', (data) => {
    try {
      const room = (data && data.room) || socket.room;
      if (!room) return;
      const st = getWbState(room);
      st.strokes = [];
      socket.to(room).emit('whiteboard-clear', { room });
    } catch (err) {
      console.error('Error forwarding whiteboard-clear:', err);
    }
  });

  // Teacher can enable/disable annotations for students
  socket.on('annotation-enable', (data) => {
    try {
      const { room } = data || {};
      if (!room) return;
      socket.to(room).emit('annotation-enable', data);
    } catch (err) {
      console.error('Error forwarding annotation-enable:', err);
    }
  });

  socket.on('annotation-disable', (data) => {
    try {
      const { room } = data || {};
      if (!room) return;
      socket.to(room).emit('annotation-disable', data);
    } catch (err) {
      console.error('Error forwarding annotation-disable:', err);
    }
  });

  // Optional: send a full annotation snapshot (base64/png) to sync late joiners
  socket.on('annotation-sync', (data) => {
    try {
      const { room } = data || {};
      if (!room) return;
      socket.to(room).emit('annotation-sync', data);
    } catch (err) {
      console.error('Error forwarding annotation-sync:', err);
    }
  });

  socket.on('presentation-interaction-mode', (data) => {
    try {
      const { room } = data || {};
      if (!room) return;
      socket.to(room).emit('presentation-interaction-mode', data);
    } catch (err) {
      console.error('Error forwarding presentation-interaction-mode:', err);
    }
  });

  socket.on('qa-tab-share', (data) => {
    try {
      const { room } = data || {};
      if (!room) return;
      socket.to(room).emit('qa-tab-share', data);
    } catch (err) {
      console.error('Error forwarding qa-tab-share:', err);
    }
  });
});

// Function to check and mark absent students
async function checkAndMarkAbsentStudents() {
  try {
    // Check if database is connected before attempting queries
    if (db.readyState !== 1) {
      console.warn('⚠️  Database not connected, skipping absent student check');
      return;
    }
    
    const now = new Date();
    const today = now.toISOString().split('T')[0];
    
    // Find all booked classes for today
    const todayBookings = await Booking.find({
      status: 'booked',
      date: today
    });
    
    console.log(`🔍 Checking ${todayBookings.length} bookings for absent students...`);
    
    for (const booking of todayBookings) {
      if (!booking.time) continue;
      
      // Parse the class start time
      const [hours, minutes] = booking.time.split(':').map(Number);
      const classStartTime = new Date(today);
      classStartTime.setHours(hours, minutes, 0, 0);
      
      // Calculate 15 minutes after class start
      const absentDeadline = new Date(classStartTime.getTime() + 15 * 60 * 1000);
      
      // If it's past the 15-minute deadline and student hasn't entered
      if (now > absentDeadline && !booking.attendance?.studentEntered) {
        console.log(`🚫 Marking student as absent for booking ${booking._id} (class started at ${booking.time})`);
        
        booking.status = 'absent';
        booking.absentReason = 'Student did not enter classroom within 15 minutes of class start';
        booking.absentMarkedAt = new Date();
        try {
          const useTransactions =
            String(process.env.USE_TRANSACTIONS || '').toLowerCase() !== 'false';

          function isTransactionUnsupportedError(err) {
            const msg = String(err && (err.message || err)).toLowerCase();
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
                await consumeReservedCreditForBooking(booking, 'Student absent', {
                  session,
                  actorType: 'system',
                  actorId: 'attendance-checker',
                });
                await booking.save({ session });
              });
            } catch (txnErr) {
              if (isTransactionUnsupportedError(txnErr)) {
                await consumeReservedCreditForBooking(booking, 'Student absent', {
                  actorType: 'system',
                  actorId: 'attendance-checker',
                });
                await booking.save();
              } else {
                throw txnErr;
              }
            } finally {
              session.endSession();
            }
          } else {
            await consumeReservedCreditForBooking(booking, 'Student absent', {
              actorType: 'system',
              actorId: 'attendance-checker',
            });
            await booking.save();
          }

          console.log(`✅ Student marked as absent for booking ${booking._id}`);
        } catch (absentErr) {
          const code = String(absentErr && absentErr.code ? absentErr.code : '');
          if (code === 'NO_CREDITS' || code === 'NO_RESERVED_CREDIT') {
            console.warn(
              `⚠️  Could not consume credit for absent booking ${booking._id}: ${code}`
            );
          } else {
            console.error(
              `❌ Failed to mark absent + consume credit for booking ${booking._id}:`,
              absentErr
            );
          }
        }
      }
    }
  } catch (error) {
    console.error('❌ Error checking for absent students:', error);
  }
}

// Function to update booking attendance when user enters classroom
async function updateBookingAttendance(room, userType, userId, username) {
    try {
        // Check if database is connected before attempting queries
        if (db.readyState !== 1) {
            console.warn(`⚠️  Database not connected, skipping attendance update for ${userType} ${username} in room ${room}`);
            return;
        }
        
        console.log(`📊 Updating attendance for ${userType} ${username} in room ${room}`);
        
        // Find the booking by classroomId
        const booking = await Booking.findOne({ classroomId: room });
        if (!booking) {
            console.log(`❌ No booking found for classroom ${room}`);
            return;
        }

        const gate = getClassroomEntryGate(booking, Date.now());
        if (!gate.allowed) {
            console.log(`🚫 Entry window closed (${gate.code || 'blocked'}) for ${userType} in room ${room}`);
            return;
        }
        
        const now = new Date();
        
        if (userType === 'teacher') {
            // Update teacher attendance
            if (!booking.attendance.teacherEntered) {
                booking.attendance.teacherEntered = true;
                booking.attendance.teacherEnteredAt = now;
                console.log(`✅ Teacher ${username} entered classroom at ${now.toLocaleTimeString()}`);
            }
        } else if (userType === 'student') {
            // Update student attendance
            if (!booking.attendance.studentEntered) {
                booking.attendance.studentEntered = true;
                booking.attendance.studentEnteredAt = now;
                console.log(`✅ Student ${username} entered classroom at ${now.toLocaleTimeString()}`);
            }
        }
        
        // Save the updated booking
        await booking.save();
        console.log(`💾 Updated attendance for booking ${booking._id}`);
        
    } catch (error) {
        console.error('❌ Error updating booking attendance:', error);
    }
}

// Cleanup job: Delete expired lesson materials (runs every hour)
async function cleanupExpiredMaterials() {
    try {
        const result = await LessonMaterial.deleteMany({
            expiresAt: { $lt: new Date() }
        });
        if (result.deletedCount > 0) {
            console.log(`🧹 Cleaned up ${result.deletedCount} expired lesson materials`);
        }
    } catch (err) {
        console.error('Error cleaning up expired materials:', err);
    }
}

/** Delete teacher/admin and student notifications older than 31 days. */
async function cleanupOldNotifications() {
    try {
        const cutoff = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
        const [teacherRes, studentRes] = await Promise.all([
            Notification.deleteMany({ createdAt: { $lt: cutoff } }),
            StudentNotification.deleteMany({ createdAt: { $lt: cutoff } }),
        ]);
        const total = (teacherRes.deletedCount || 0) + (studentRes.deletedCount || 0);
        if (total > 0) {
            console.log(
                `🧹 Cleaned up notifications older than 31 days (teacher/admin: ${teacherRes.deletedCount}, student: ${studentRes.deletedCount})`
            );
        }
    } catch (err) {
        console.error('Error cleaning up old notifications:', err);
    }
}

// Run cleanup after database is connected (not at startup to avoid blocking)
// This will be scheduled after DB connection in startServer()
let cleanupInterval = null;


// Start server - listen immediately, connect DB in background
const startServer = () => {
  try {
    console.log(`🔧 Starting server on port ${PORT}...`);
    console.log(`📦 Environment: PORT=${PORT}, NODE_ENV=${process.env.NODE_ENV || 'not set'}`);
    
    // You MUST listen on 0.0.0.0 (not localhost or 127.0.0.1)
    // Start listening IMMEDIATELY - don't wait for anything
    console.log(`🌐 Attempting to listen on 0.0.0.0:${PORT}...`);
    
    // Start listening FIRST - this is critical for Cloud Run health checks
    http.listen(PORT, '0.0.0.0', () => {
      console.log(`🚀 Server is live on port ${PORT}`);
      console.log(`🌐 Listening on 0.0.0.0:${PORT}`);
      console.log(`📊 Health check: http://localhost:${PORT}/api/health`);
      console.log(`🔗 API base: http://localhost:${PORT}/api`);
      console.log(`🔌 Socket.IO signaling server running on 0.0.0.0:${PORT}`);
      if (String(process.env.NODE_ENV || '').toLowerCase() === 'production') {
        try {
          const status = require('./utils/officeViewerLink').describeOfficeViewerOrigin();
          (status.ok ? console.log : console.warn)(status.message);
        } catch (_e) { /* never block startup */ }
      }

      // Redis: connect in background — never block listen; cache paths use getRedis() with fast timeouts.
      primeRedisConnection();
      
      // Connect to database in background (non-blocking)
      connectDB().then((connected) => {
        if (connected) {
          // Start periodic check for absent students (every minute) only if DB connected
          setInterval(checkAndMarkAbsentStudents, 60 * 1000);
          console.log(`⏰ Absent student check scheduled (every minute)`);

          const { autoEndOverlongClasses, capStoredClassDuration } = require('./services/classAutoEnd');
          setInterval(() => {
            autoEndOverlongClasses().catch((e) =>
              console.warn('[class-auto-end]', e.message || e)
            );
          }, 60 * 1000);
          setTimeout(() => {
            capStoredClassDuration().catch((e) =>
              console.warn('[class-auto-end] cap', e.message || e)
            );
            autoEndOverlongClasses().catch(() => {});
          }, 12000);
          console.log(`⏰ Live classes auto-end 30 minutes after the scheduled start`);
          
          // Run initial check for any students who should already be marked as absent
          setTimeout(checkAndMarkAbsentStudents, 5000); // Run after 5 seconds
          console.log(`⏰ Initial absent student check scheduled (in 5 seconds)`);

          const { runClassNotificationJobs } = require('./services/classReminderService');
          const { runEmergencySubstituteJob } = require('./services/emergencySubstituteService');
          setInterval(() => {
            runClassNotificationJobs().catch((e) =>
              console.warn('[class-reminder] interval error:', e.message || e)
            );
            runEmergencySubstituteJob().catch((e) =>
              console.warn('[emergency-substitute] interval error:', e.message || e)
            );
          }, 60 * 1000);
          setTimeout(() => {
            runClassNotificationJobs().catch(() => {});
            runEmergencySubstituteJob().catch(() => {});
          }, 8000);
          console.log(`⏰ Class reminder + teacher-late jobs scheduled (every minute)`);
          console.log(`⏰ Approved emergency classes are assigned until 5 minutes before the start`);

          const { closeOpenSessions } = require('./services/attendanceExceptionService');
          const runAttendanceClose = () =>
            closeOpenSessions().catch((e) => console.warn('[attendance-close]', e.message || e));
          setInterval(runAttendanceClose, 15 * 60 * 1000);
          setTimeout(runAttendanceClose, 20000);
          console.log('⏰ Open attendance sessions close at 12:00 midnight Asia/Manila');

          // Daily notification digest (opt-in) — run shortly after Manila midnight-ish via 6h tick check
          let lastDigestDay = '';
          setInterval(async () => {
            try {
              const dayKey = new Intl.DateTimeFormat('en-CA', {
                timeZone: 'Asia/Manila',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
              }).format(new Date());
              const hour = Number(
                new Intl.DateTimeFormat('en-US', {
                  timeZone: 'Asia/Manila',
                  hour: 'numeric',
                  hour12: false,
                }).formatToParts(new Date()).find((p) => p.type === 'hour')?.value || 0
              );
              if (hour === 8 && lastDigestDay !== dayKey) {
                lastDigestDay = dayKey;
                const { sendDailyNotificationDigests } = require('./services/notificationDigestService');
                await sendDailyNotificationDigests();
              }
            } catch (e) {
              console.warn('[digest] tick error:', e.message || e);
            }
          }, 30 * 60 * 1000);
          console.log(`📧 Notification digest scheduler armed (Manila 08:00)`);

          const { runLeadReminders } = require('./growth/leadReminders');
          setInterval(() => {
            runLeadReminders().catch((e) => console.warn('[lead-reminder]', e.message || e));
          }, 60 * 60 * 1000);
          const { runCreditExpiryJobs } = require('./services/creditExpiry');
          setInterval(() => {
            runCreditExpiryJobs().catch((e) =>
              console.warn('[credit-expiry] interval error:', e.message || e)
            );
          }, 6 * 60 * 60 * 1000);
          setTimeout(() => {
            runCreditExpiryJobs().catch(() => {});
          }, 20000);
          console.log(`⏰ Credit expiry + 10/5/2-day notices scheduled (every 6 hours)`);

          // Schedule cleanup jobs only after DB is connected
          cleanupExpiredMaterials(); // Run once immediately
          cleanupOldNotifications();
          cleanupInterval = setInterval(() => {
            cleanupExpiredMaterials();
            cleanupOldNotifications();
          }, 60 * 60 * 1000); // Every hour
          console.log(`🧹 Cleanup jobs scheduled (every hour)`);

          try {
            if (typeof classroomRecordingRouter.purgeExpiredClassroomRecordings === 'function') {
              // How long files stay before expiresAt (see CLASSROOM_RECORDING_RETENTION_DAYS in classroomRecordingApi).
              // How often we *scan* for expired rows (not daily — default weekly).
              const purgeEveryDays = Math.max(
                1,
                Number(process.env.CLASSROOM_RECORDING_PURGE_INTERVAL_DAYS || 7)
              );
              const purgeMs = purgeEveryDays * 24 * 60 * 60 * 1000;
              classroomRecordingRouter.purgeExpiredClassroomRecordings();
              if (typeof classroomRecordingRouter.sweepStaleClassroomRecordings === 'function') {
                const sweepUploads = () =>
                  classroomRecordingRouter.sweepStaleClassroomRecordings().catch((e) =>
                    console.warn('Classroom recording sweep:', e.message)
                  );
                sweepUploads();
                setInterval(sweepUploads, 60 * 1000);
              }
              setInterval(() => {
                classroomRecordingRouter.purgeExpiredClassroomRecordings().catch((e) =>
                  console.warn('Classroom recording purge:', e.message)
                );
              }, purgeMs);
              console.log(
                `🧹 Classroom QA recording purge scheduled (every ${purgeEveryDays} day(s), not daily)`
              );
            }
          } catch (e) {
            console.warn('Classroom recording purge init:', e.message);
          }
          
        }
      }).catch((err) => {
        console.error('❌ Database connection failed in background:', err.message);
      });
    }).on('error', (err) => {
      console.error(`❌ Failed to start server on port ${PORT}:`, err);
      console.error(`Error code: ${err.code}, Error message: ${err.message}`);
      if (err.code === 'EADDRINUSE') {
        console.error(`⚠️  Port ${PORT} is already in use.`);
      } else if (err.code === 'EACCES') {
        console.error(`⚠️  Permission denied. Cannot bind to port ${PORT}.`);
      }
      process.exit(1);
    });
  } catch (error) {
    console.error('❌ Failed to start server:', error);
    console.error('Stack trace:', error.stack);
    process.exit(1);
  }
};

// Handle uncaught exceptions to prevent crashes
process.on('uncaughtException', (error) => {
  console.error('❌ Uncaught Exception:', error);
  console.error('Stack:', error.stack);
  if (isSentryEnabled()) {
    Sentry.captureException(error);
  }
  // Don't exit - let the server try to continue
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
  if (isSentryEnabled()) {
    Sentry.captureException(reason instanceof Error ? reason : new Error(String(reason)));
  }
  // Don't exit - let the server try to continue
});

// Start the server immediately - wrap in try-catch to catch any startup errors
console.log('🚀 Initializing RemoEdPH server...');
console.log(`📦 Node version: ${process.version}`);
console.log(`📦 Platform: ${process.platform}`);

try {
  startServer();
} catch (error) {
  console.error('❌ CRITICAL: Failed to initialize server:', error);
  console.error('Stack trace:', error.stack);
  // Try to start a minimal server anyway
  try {
    const minimalApp = require('express')();
    minimalApp.get('/', (req, res) => {
      res.json({
        error: 'Server initialization failed',
        message:
          process.env.NODE_ENV === 'production'
            ? 'Internal server error'
            : String(error && error.message ? error.message : 'Internal server error'),
      });
    });
    const minimalHttp = require('http').createServer(minimalApp);
    minimalHttp.listen(PORT, '0.0.0.0', () => {
      console.log(`⚠️  Minimal error server started on port ${PORT} for debugging`);
    });
  } catch (minimalError) {
    console.error('❌ Even minimal server failed:', minimalError);
    process.exit(1);
  }
}

async function gracefulShutdown(signal) {
  console.log(`\n🛑 Shutting down server (${signal})...`);
  try {
    await db.close();
    console.log('📊 Database connection closed.');
  } catch (error) {
    console.error('Error closing database connection:', error);
  }
  if (isSentryEnabled()) {
    try {
      await Sentry.close(2000);
    } catch (_) {
      /* ignore flush errors on shutdown */
    }
  }
  process.exit(0);
}

process.on('SIGINT', () => {
  gracefulShutdown('SIGINT');
});

process.on('SIGTERM', () => {
  gracefulShutdown('SIGTERM');
});

module.exports = { app, io };
