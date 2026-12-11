import 'dotenv/config';
import { operationalMonitoring } from './middleware/operationalMonitoring.js';
import { reportIncident } from './services/operationalIncidents.js';
import { startOperationalMonitoring } from './services/operationalJobs.js';
import { previewAdditionalWeight } from './services/additionalWeightQuote.js';
import { bizumReturnPage, createBizumCheckoutSession, createStripePaymentIntent, createStripeWebCheckoutSession, getBizumCheckoutSession, getBizumEligibility, getStripeCheckoutConfig, isBizumCheckoutEnabled, isStripeCheckoutEnabled, stripeConnectWebhook } from './controllers/StripeController.js';
import express from 'express';
import { securityHeaders } from './middleware/securityHeaders.js';
import cors from 'cors';
import { apiCorsOptions } from './middleware/apiCors.js';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import path from 'path';
import { fileURLToPath } from 'url';
import { readdir, readFile } from 'fs/promises';
import dotenv from 'dotenv';
import cookieParser from 'cookie-parser';
import { csrfGuard } from './middleware/csrfGuard.js';
import { createServer } from 'http';
import { Server } from 'socket.io';
import fetch from 'node-fetch';
import crypto from 'crypto';
import userRouter from './routers/userRouters.js';
import cloudinary from 'cloudinary';
import multer from 'multer';
import { messageController } from './controllers/MessageController.js';
import AdminRouter from './AdminRouter/AdminRouter.js';
import chatModerationRouter from './routers/chatModerationRouter.js';
import { repairStuckInspections } from './lib/postgres/shipping.js';
import bago2Router from './routers/bago2Router.js';
import bago2AdminRouter from './AdminRouter/bago2AdminRouter.js';
import priceRoutes from "./AdminRouter/priceperkgRoute.js";
import { query as pgQuery, queryOne } from './lib/postgres/db.js';
import { Resend } from 'resend';
import { startEscrowAutoRelease } from './cron/escrowCron.js'
import { startBago2Jobs } from './cron/bago2Cron.js'
import { startFastPayoutRelease } from './cron/fastPayoutCron.js'
import { startBirthdayGreetings } from './cron/birthdayCron.js'
import { startBusinessGracePeriodCron } from './cron/businessGracePeriodCron.js'
import { startInsuranceRetry } from './cron/insuranceRetryCron.js'
import { startPaidBookingRecovery } from './cron/paidBookingRecoveryCron.js'
import {
  initializeFlutterwavePayment,
  verifyFlutterwavePayment,
  flutterwaveWebhook,
  getFlutterwaveBanks,
  resolveFlutterwaveAccount,
  connectFlutterwaveBeneficiary,
  verifyFlutterwaveBankOtp,
  withdrawFundsFlutterwave,
} from './controllers/FlutterwaveController.js';
import { assessShipment, filterCompatibleTrips, quickCompatibilityCheck } from './services/shipmentAssessment.js';
import { generateCustomsDeclarationPDF, generateShipmentSummaryPDF, generateShippingLabelPDF } from './services/pdfGenerator.js';
import { getPushProviderStatus, sendPushNotification, sendPushNotificationToToken } from './services/pushNotificationService.js';
import { startPremblySessionReconciler, trackPremblyInlineStart } from './controllers/PremblyController.js';

dotenv.config();

// Fail fast if critical secrets are missing or misconfigured
const _requiredSecrets = ['JWT_SECRET', 'ADMIN_SECRET_KEY', 'JWT_REFRESH_SECRET'];
for (const key of _requiredSecrets) {
  if (!process.env[key]) {
    console.error(`FATAL: Environment variable ${key} is not set. Refusing to start.`);
    process.exit(1);
  }
}
if (process.env.ADMIN_SECRET_KEY === process.env.JWT_SECRET) {
  console.error('FATAL: ADMIN_SECRET_KEY must differ from JWT_SECRET. Refusing to start.');
  process.exit(1);
}

const app = express();
app.use(securityHeaders);
app.use(operationalMonitoring);

// Never send database, provider, filesystem, or stack details to a browser.
// Many older controllers still pass `error.message` in their 5xx payloads;
// this final response boundary makes those failures consistently safe while
// preserving deliberate validation messages for 4xx responses.
app.use((_req, res, next) => {
  const sendJson = res.json.bind(res);
  res.json = (payload) => {
    if (res.statusCode >= 500) {
      const insuranceFailures = {
        INSURANCE_ACTIVATION_FAILED: 'Your insurance details were saved, but insurance activation failed. Please contact support with your shipment tracking number.',
        INSURANCE_DETAILS_SAVE_FAILED: 'Your insurance details could not be saved or verified. Please try again or contact support with your shipment tracking number.',
      };
      if (Object.hasOwn(insuranceFailures, payload?.code || '')) {
        return sendJson({success: false, code: payload.code, detailsSaved: payload.detailsSaved === true, message: insuranceFailures[payload.code]});
      }
      return sendJson({
        success: false,
        message: 'Something went wrong. Please try again.',
      });
    }
    return sendJson(payload);
  };
  next();
});
const httpServer = createServer(app);
app.disable('x-powered-by');
app.set('trust proxy', 1);

const allowedOrigins = new Set([
  process.env.FRONTEND_URL,
  process.env.ADMIN_URL,
  process.env.WEBAPP_URL,
  process.env.API_PUBLIC_URL,
  process.env.BACKEND_URL,
  process.env.RENDER_EXTERNAL_URL,
  'https://neringa.onrender.com',
  'https://sendwithbago.com',
  'https://www.sendwithbago.com',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
].filter(Boolean));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const io = new Server(httpServer, {
  cors: {
    // null origin = mobile apps / Postman (no browser Origin header)
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.has(origin)) return cb(null, true);
      return cb(new Error(`Socket CORS: origin ${origin} not allowed`), false);
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
  pingTimeout: 60000,
  pingInterval: 25000,
});

// Initialize Resend (optional)
export let resend = null;
if (process.env.RESEND_API_KEY) {
  resend = new Resend(process.env.RESEND_API_KEY);
} else {
  console.warn('⚠️ RESEND_API_KEY not set - Email features disabled');
}

// Run all SQL migration files on startup — each in its own try/catch so one
// failure doesn't block the rest.
async function ensureWalletTransactionEnumValues() {
  const enumExists = await pgQuery(`
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'wallet_transaction_type'
      AND n.nspname = 'public'
    LIMIT 1
  `);
  if (enumExists.rowCount === 0) return;

  for (const value of ['earning', 'admin_settlement', 'escrow_hold', 'withdrawal']) {
    await pgQuery(`ALTER TYPE public.wallet_transaction_type ADD VALUE IF NOT EXISTS '${value}'`);
  }
}

// Some production databases still use the legacy request_status enum. The
// inspection migration adds a CHECK constraint containing the new workflow
// values, but PostgreSQL rejects those literals unless the enum is extended
// first. Run each ALTER as its own query so every value is committed and safe
// to use by the migration that follows.
async function ensureRequestStatusEnumValues() {
  const enumExists = await pgQuery(`
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'request_status'
      AND n.nspname = 'public'
    LIMIT 1
  `);
  if (enumExists.rowCount === 0) return;

  const inspectionStatuses = [
    'accepted_awaiting_inspection',
    'inspection_in_progress',
    'inspection_completed',
    'rejected_at_inspection_under_review',
    'approved_for_trip',
    'refund_approved',
    'partial_refund_approved',
    'refund_declined',
    'package_received',
    'delivery_started',
    'arrived_at_hub',
  ];
  for (const value of inspectionStatuses) {
    await pgQuery(`ALTER TYPE public.request_status ADD VALUE IF NOT EXISTS '${value}'`);
  }
}

// These columns are used by the request list and recent-order queries. Keep
// this repair separate from the larger inspection migration: if a later
// constraint or index in that migration fails, PostgreSQL can roll the whole
// migration back and leave production unable to list any requests.
async function ensureShipmentInspectionColumns() {
  const requiredColumns = [
    'inspection_data',
    'inspection_started_at',
    'inspection_completed_at',
    'inspection_rejected_at',
  ];

  await pgQuery(`
    ALTER TABLE public.shipment_requests
      ADD COLUMN IF NOT EXISTS inspection_data JSONB NOT NULL DEFAULT '{}'::jsonb,
      ADD COLUMN IF NOT EXISTS inspection_started_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS inspection_completed_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS inspection_rejected_at TIMESTAMPTZ
  `);

  const result = await pgQuery(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'shipment_requests'
      AND column_name = ANY($1::text[])
  `, [requiredColumns]);
  const present = new Set(result.rows.map(row => row.column_name));
  const missing = requiredColumns.filter(column => !present.has(column));
  if (missing.length > 0) {
    throw new Error(`shipment_requests is missing required columns: ${missing.join(', ')}`);
  }
  console.log('✅ Required shipment inspection columns ready');
}

async function runMigrations() {
  const migrationsDir = path.join(__dirname, 'migrations');
  try {
    await ensureWalletTransactionEnumValues();
  } catch (err) {
    console.error('❌ Could not prepare wallet transaction enum values:', err.message);
  }
  try {
    await ensureRequestStatusEnumValues();
  } catch (err) {
    console.error('❌ Could not prepare request status enum values:', err.message);
  }
  let files;
  try {
    files = (await readdir(migrationsDir)).filter(f => f.endsWith('.sql')).sort();
  } catch (err) {
    console.error('❌ Could not read migrations dir:', err.message);
    return;
  }
  const failures = [];
  for (const file of files) {
    try {
      const sql = await readFile(path.join(migrationsDir, file), 'utf8');
      await pgQuery(sql);
      console.log(`✅ Migration applied: ${file}`);
    } catch (err) {
      console.error(`❌ Migration failed (${file}):`, err.message);
      failures.push(file);
    }
  }
  // Reliability tables are mandatory: do not serve traffic with a broken
  // alert queue. Older migration failures remain visible to operators.
  await pgQuery('SELECT id FROM public.operational_incidents LIMIT 0');
  await pgQuery('SELECT id,body_html FROM public.reward_email_outbox LIMIT 0');
  await pgQuery('SELECT first_kyc_approved_at FROM public.profiles LIMIT 0');
  await pgQuery('SELECT welcome_budget_total,referral_budget_total,welcome_max_users,eligible_kyc_from FROM public.reward_campaigns LIMIT 0');
  await pgQuery('SELECT id FROM public.shipment_reviews LIMIT 0');
  await pgQuery('SELECT request_id FROM public.trip_reviews LIMIT 0');
  for (const file of failures) await reportIncident({source: 'migration', code: file,
    summary: 'A database migration failed during startup.', action: 'Review the migration and database logs, repair it safely, then verify schema readiness.'});
}

// Ensure the support_tickets table exists — runs each statement independently
// so it works even if the migration file runner fails.
async function ensureSupportTable() {
  const statements = [
    `CREATE TABLE IF NOT EXISTS public.support_tickets (
       id            UUID DEFAULT gen_random_uuid() PRIMARY KEY,
       user_id       UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
       subject       TEXT NOT NULL,
       description   TEXT NOT NULL,
       category      TEXT NOT NULL DEFAULT 'OTHER'
                       CHECK (category IN ('SHIPMENT','PAYMENT','ACCOUNT','OTHER')),
       status        TEXT NOT NULL DEFAULT 'OPEN'
                       CHECK (status IN ('OPEN','IN_PROGRESS','RESOLVED','CLOSED')),
       priority      TEXT NOT NULL DEFAULT 'MEDIUM'
                       CHECK (priority IN ('LOW','MEDIUM','HIGH','URGENT')),
       assigned_to   TEXT,
       messages      JSONB NOT NULL DEFAULT '[]',
       last_agent_at TIMESTAMPTZ,
       last_user_at  TIMESTAMPTZ,
       created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
     )`,
    `CREATE INDEX IF NOT EXISTS support_tickets_user_idx    ON public.support_tickets(user_id)`,
    `CREATE INDEX IF NOT EXISTS support_tickets_status_idx  ON public.support_tickets(status)`,
    `CREATE INDEX IF NOT EXISTS support_tickets_created_idx ON public.support_tickets(created_at DESC)`,
  ];
  for (const sql of statements) {
    try {
      await pgQuery(sql);
    } catch (err) {
      // Log but never crash startup
      console.error('ensureSupportTable:', err.message);
    }
  }
  console.log('✅ support_tickets table ready');
}

// Apple Pay domain verification — must be before all middleware and auth
app.get('/.well-known/apple-developer-merchantid-domain-association', async (_req, res) => {
  try {
    const filePath = path.join(__dirname, '.well-known', 'apple-developer-merchantid-domain-association');
    const data = await readFile(filePath);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.end(data);
  } catch (e) {
    console.error('Apple Pay domain association file missing:', e.message);
    res.status(404).send('Not found');
  }
});

// ✅ Middleware setup
app.use(cors(apiCorsOptions(allowedOrigins)));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Permissions-Policy',
    'geolocation=(), camera=(self "https://app.dojah.io" "https://*.dojah.io" "https://sdk-live.prembly.com" "https://*.prembly.com"), microphone=(self "https://app.dojah.io" "https://*.dojah.io" "https://sdk-live.prembly.com" "https://*.prembly.com")',
  );
  next();
});

cloudinary.v2.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const storage = multer.memoryStorage();
const allowedUploadMimeTypes = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
  'application/pdf',
]);
const upload = multer({
  storage,
  limits: {
    fileSize: Number(process.env.MAX_UPLOAD_BYTES || 10 * 1024 * 1024),
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    if (allowedUploadMimeTypes.has(file.mimetype)) return cb(null, true);
    return cb(new Error('Unsupported file type.'));
  },
});

app.use(express.json({
  limit: process.env.JSON_BODY_LIMIT || '2mb',
  strict: true,
  verify: (req, _res, buf) => {
    const rawBodyRoutes = new Set([
      '/api/webhooks/stripe',
      '/api/payouts/connect/webhook',
      '/api/bago/kyc/dojah/webhook',
      '/api/bago/kyc/prembly/webhook',
    ]);
    if (rawBodyRoutes.has(req.originalUrl.split('?')[0].replace(/\/$/, ''))) {
      req.rawBody = buf;
    }
  },
}));
app.use(express.urlencoded({ limit: process.env.FORM_BODY_LIMIT || '1mb', extended: true, parameterLimit: 100 }));
app.use(cookieParser());
app.use(csrfGuard(allowedOrigins));

// Parse errors happen before route handlers; return a controlled response.
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, next) => {
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Request payload is too large.' });
  }
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ success: false, message: 'Malformed JSON payload.' });
  }
  return next(err);
});

function disabledPaymentProvider(_provider) {
  // Keep the provider name out of the user-facing message — this is what
  // reaches the checkout/withdraw UI on error, and users should only ever
  // see Bago branding, never internal provider names.
  return (_req, res) => res.status(410).json({
    success: false,
    message: 'This payment method is temporarily unavailable. Please update the app to continue.',
  });
}

const MAX_STRING_LENGTH = 5000;
// Fields carrying pre-rendered rich content (e.g. promo/newsletter email HTML) are
// legitimately much larger than a normal input — cap them higher instead of exempting them.
const RICH_CONTENT_KEYS = new Set(['html', 'body']);
const MAX_RICH_CONTENT_LENGTH = 200000;
const MAX_ARRAY_LENGTH = 100;
const MAX_OBJECT_KEYS = 100;
const MAX_DEPTH = 8;
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const isPlainObject = (value) => Object.prototype.toString.call(value) === '[object Object]';

const sanitizeScalar = (value, key) => {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  // Allow base64 data URLs (images, PDFs) — these are legitimately large
  if (trimmed.startsWith('data:') && trimmed.includes(';base64,')) return trimmed;
  const maxLength = RICH_CONTENT_KEYS.has(key) ? MAX_RICH_CONTENT_LENGTH : MAX_STRING_LENGTH;
  if (trimmed.length > maxLength) {
    const error = new Error('Payload contains a field that is too large.');
    error.statusCode = 413;
    throw error;
  }
  return trimmed;
};

const sanitizeInput = (value, depth = 0, key = undefined) => {
  if (depth > MAX_DEPTH) {
    const error = new Error('Payload nesting is too deep.');
    error.statusCode = 413;
    throw error;
  }

  if (value == null) return value;
  if (typeof value === 'string') return sanitizeScalar(value, key);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_LENGTH) {
      const error = new Error('Payload array is too large.');
      error.statusCode = 413;
      throw error;
    }
    return value.map((item) => sanitizeInput(item, depth + 1, key));
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_OBJECT_KEYS) {
      const error = new Error('Payload object is too large.');
      error.statusCode = 413;
      throw error;
    }
    const output = {};
    for (const k of keys) {
      if (DANGEROUS_KEYS.has(k)) {
        const error = new Error('Unsafe payload key detected.');
        error.statusCode = 400;
        throw error;
      }
      output[k] = sanitizeInput(value[k], depth + 1, k);
    }
    return output;
  }
  return value;
};

// ✅ Security: Sanitize and validate user input globally
app.use((req, res, next) => {
  try {
    // Only validate JSON body for methods that typically have one
    const bodyMethods = ['POST', 'PUT', 'PATCH'];
    const hasJsonHeader = req.headers['content-type']?.toLowerCase().includes('application/json');
    
    if (bodyMethods.includes(req.method) && hasJsonHeader) {
      if (req.body === undefined || req.body === null || typeof req.body !== 'object') {
        return res.status(400).json({ success: false, message: 'Malformed JSON payload.' });
      }
    }

    const hasBody = req.body && typeof req.body === 'object';
    const hasParams = req.params && typeof req.params === 'object';

    if (hasBody) req.body = sanitizeInput(req.body);
    // Note: req.query is a read-only getter in some Express versions; sanitise keys in-place instead
    if (req.query && typeof req.query === 'object') {
      const sanitized = sanitizeInput(req.query);
      Object.keys(sanitized).forEach(k => { req.query[k] = sanitized[k]; });
    }
    if (hasParams) req.params = sanitizeInput(req.params);

    const authHeader = req.headers.authorization;
    if (authHeader && typeof authHeader === 'string' && authHeader.length > 4096) {
      return res.status(400).json({ success: false, message: 'Authorization header is too large.' });
    }

    next();
  } catch (error) {
    const statusCode = error.statusCode || 400;
    return res.status(statusCode).json({ success: false, message: error.message || 'Invalid request payload.' });
  }
});

// ✅ Rate limiting
const globalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 500, // Increased for mobile app usage (multiple API calls per screen)
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests. Please try again in 15 minutes.' },
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${String(req.body?.email || req.body?.userName || req.body?.username || '').toLowerCase()}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many attempts. Please try again in 15 minutes.' },
  skipSuccessfulRequests: true,
});

const sensitiveLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5,
  keyGenerator: (req) => {
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const tokenHash = auth ? crypto.createHash('sha256').update(auth).digest('hex').slice(0, 24) : '';
    return tokenHash || ipKeyGenerator(req.ip);
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many attempts on a sensitive operation. Please try again in 1 hour.' },
});

const checkoutLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 80,
  keyGenerator: (req) => {
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const tokenHash = auth ? crypto.createHash('sha256').update(auth).digest('hex').slice(0, 24) : '';
    return tokenHash || ipKeyGenerator(req.ip);
  },
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many checkout attempts. Please wait a moment and try again.' },
});

// Apply global limiter to all routes
app.use(globalLimiter);

// Apply strict limiter to all auth routes
const authRoutes = [
  '/api/bago/signin',
  '/api/bago/signup',
  '/api/bago/signup/check-email',
  '/api/bago/google-auth',
  '/api/bago/apple-auth',
  '/api/bago/revoke-all-sessions',
  '/api/bago/forgot-password',
  '/api/bago/verify-otp',
  '/api/bago/reset-password',
  '/api/bago/verify-signup-otp',
  '/api/bago/resend-otp',
  '/api/bago/refresh-token',
  '/api/bago/logout',
  '/api/bago/user/request-email-change',
  '/api/bago/user/verify-email-change',
  '/api/bago/user/request-phone-change',
  '/api/bago/user/verify-phone-change',
  '/api/bago/phone/send-otp',
  '/api/bago/phone/verify',
  '/api/bago/withdrawal/request-otp',
  '/api/payouts/flutterwave/verify-bank-otp',
  '/api/Adminbaggo/AdminLogin',
  '/api/Adminbaggo/AdminSignup',
  '/api/Adminbaggo/credentials/request-change',
  '/api/Adminbaggo/credentials/verify-change',
];
authRoutes.forEach(route => app.use(route, authLimiter));

// Stricter limits on sensitive financial operations (not KYC — users need to retry)
[
  '/api/bago/withdrawal/request-otp',
  '/api/payments/flutterwave/initialize',
  '/api/payouts/flutterwave/connect',
  '/api/payouts/flutterwave/verify-bank-otp',
  '/api/payouts/flutterwave/withdraw',
  '/api/payouts/connect/dashboard-link',
  '/api/payouts/change-method/request-otp',
  '/api/payouts/change-method/verify-otp',
  '/api/payouts/withdraw',
  '/api/escrow/capture',
  '/api/escrow/cancel',
  '/api/refunds/issue',
  '/send-otp',
].forEach(route => app.use(route, sensitiveLimiter));

[
  '/api/payments/create-intent',
  '/api/payments/bizum-checkout',
  '/api/payments/cards/setup-intent',
  '/api/payments/cards/set-default',
].forEach(route => app.use(route, checkoutLimiter));

const publicSchemaLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req) => ipKeyGenerator(req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, code: 'RATE_LIMITED', message: 'Too many requests. Please slow down and try again.' },
});

const ensureJsonObject = (req, res, next) => {
  if (!['POST', 'PUT', 'PATCH'].includes(req.method)) return next();
  if (!req.is('application/json')) return next();
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ success: false, message: 'Expected a JSON object payload.' });
  }
  return next();
};

const validateBody = ({
  allowed = [],
  required = [],
  strings = [],
  stringOrNumbers = [],
  booleans = [],
  numbers = [],
  objects = [],
  arrays = [],
  enums = {},
  max = {},
}) => (req, res, next) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return next();

  const allowedSet = new Set(allowed);
  const unexpected = Object.keys(req.body).filter((key) => !allowedSet.has(key));
  if (unexpected.length) {
    return res.status(400).json({
      success: false,
      message: `Unexpected field(s): ${unexpected.join(', ')}`,
    });
  }

  for (const field of required) {
    const value = req.body[field];
    if (value === undefined || value === null || value === '') {
      return res.status(400).json({ success: false, message: `${field} is required.` });
    }
  }

  for (const field of strings) {
    const value = req.body[field];
    if (value !== undefined && value !== null && typeof value !== 'string') {
      return res.status(400).json({ success: false, message: `${field} must be a string.` });
    }
    if (typeof value === 'string' && value.length > (max[field] || 500)) {
      return res.status(400).json({ success: false, message: `${field} is too long.` });
    }
  }

  for (const field of stringOrNumbers) {
    const value = req.body[field];
    if (value !== undefined && value !== null && typeof value !== 'string' && typeof value !== 'number') {
      return res.status(400).json({ success: false, message: `${field} must be a string or number.` });
    }
    if (typeof value === 'string' && value.length > (max[field] || 100)) {
      return res.status(400).json({ success: false, message: `${field} is too long.` });
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return res.status(400).json({ success: false, message: `${field} must be a finite number.` });
    }
  }

  for (const field of booleans) {
    const value = req.body[field];
    if (value !== undefined && typeof value !== 'boolean') {
      return res.status(400).json({ success: false, message: `${field} must be true or false.` });
    }
  }

  for (const field of numbers) {
    const value = req.body[field];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
      return res.status(400).json({ success: false, message: `${field} must be a finite number.` });
    }
  }

  for (const field of objects) {
    const value = req.body[field];
    if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
      return res.status(400).json({ success: false, message: `${field} must be an object.` });
    }
  }

  for (const field of arrays) {
    const value = req.body[field];
    if (value !== undefined && !Array.isArray(value)) {
      return res.status(400).json({ success: false, message: `${field} must be an array.` });
    }
    if (Array.isArray(value) && value.length > (max[field] || 100)) {
      return res.status(400).json({ success: false, message: `${field} has too many items.` });
    }
  }

  for (const [field, values] of Object.entries(enums)) {
    const value = req.body[field];
    if (value !== undefined && !values.includes(value)) {
      return res.status(400).json({ success: false, message: `${field} is invalid.` });
    }
  }

  return next();
};

// Schema-based validation for public/high-risk JSON endpoints. This rejects
// unexpected fields early while keeping existing multipart/upload flows intact.
const schema = (path, options) => app.use(path, publicSchemaLimiter, ensureJsonObject, validateBody(options));
schema('/api/bago/signin', {
  allowed: ['email', 'password'],
  required: ['email', 'password'],
  strings: ['email', 'password'],
  max: { email: 254, password: 256 },
});
schema('/api/bago/signup', {
  allowed: ['email', 'password', 'confirmPassword', 'firstName', 'lastName', 'fullName', 'phone', 'country', 'currency', 'operationalCurrency', 'referralCode', 'promoCode', 'role', 'dateOfBirth', 'accountType', 'companyName', 'tradingName', 'businessRegistrationNumber', 'businessType', 'businessAddress', 'businessTaxId', 'representativeRole'],
  required: ['email', 'password'],
  strings: ['email', 'password', 'confirmPassword', 'firstName', 'lastName', 'fullName', 'phone', 'country', 'currency', 'operationalCurrency', 'referralCode', 'promoCode', 'role', 'dateOfBirth', 'accountType', 'companyName', 'tradingName', 'businessRegistrationNumber', 'businessType', 'businessAddress', 'businessTaxId', 'representativeRole'],
  enums: { accountType: ['individual', 'company'] },
  max: { email: 254, password: 256, confirmPassword: 256, firstName: 80, lastName: 80, fullName: 160, phone: 40, country: 80, currency: 3, operationalCurrency: 3, referralCode: 32, promoCode: 32, role: 24, dateOfBirth: 40, accountType: 20, companyName: 180, tradingName: 180, businessRegistrationNumber: 100, businessType: 100, businessAddress: 500, businessTaxId: 100, representativeRole: 100 },
});
schema('/api/bago/signup/check-email', {
  allowed: ['email'],
  required: ['email'],
  strings: ['email'],
  max: { email: 254 },
});
schema('/api/bago/google-auth', {
  allowed: ['accessToken', 'idToken', 'platform', 'referralCode', 'promoCode', 'country'],
  strings: ['accessToken', 'idToken', 'platform', 'referralCode', 'promoCode', 'country'],
  max: { accessToken: 4096, idToken: 4096, platform: 20, referralCode: 32, promoCode: 32, country: 80 },
});
schema('/api/bago/apple-auth', {
  allowed: ['identityToken', 'email', 'firstName', 'lastName', 'country'],
  required: ['identityToken'],
  strings: ['identityToken', 'email', 'firstName', 'lastName', 'country'],
  max: { identityToken: 4096, email: 254, firstName: 80, lastName: 80, country: 80 },
});
schema('/api/bago/verify-signup-otp', {
  allowed: ['signupToken', 'otp'],
  required: ['signupToken', 'otp'],
  strings: ['signupToken', 'otp'],
  max: { signupToken: 4096, otp: 12 },
});
schema('/api/bago/forgot-password', {
  allowed: ['email'],
  required: ['email'],
  strings: ['email'],
  max: { email: 254 },
});
schema('/api/bago/verify-otp', {
  allowed: ['email', 'otp'],
  required: ['email', 'otp'],
  strings: ['email', 'otp'],
  max: { email: 254, otp: 12 },
});
schema('/api/bago/reset-password', {
  allowed: ['email', 'password', 'newPassword', 'confirmPassword'],
  required: ['email', 'newPassword'],
  strings: ['email', 'password', 'newPassword', 'confirmPassword'],
  max: { email: 254, password: 256, newPassword: 256, confirmPassword: 256 },
});
schema('/api/bago/resend-otp', {
  allowed: ['email'],
  required: ['email'],
  strings: ['email'],
  max: { email: 254 },
});
schema('/api/bago/refresh-token', {
  allowed: ['refreshToken'],
  strings: ['refreshToken'],
  max: { refreshToken: 4096 },
});
schema('/api/Adminbaggo/AdminLogin', {
  allowed: ['email', 'userName', 'username', 'password'],
  required: ['password'],
  strings: ['email', 'userName', 'username', 'password'],
  max: { email: 254, userName: 120, username: 120, password: 256 },
});
schema('/api/Adminbaggo/AdminSignup', {
  allowed: ['email', 'userName', 'username', 'password', 'fullName'],
  required: ['password'],
  strings: ['email', 'userName', 'username', 'password', 'fullName'],
  max: { email: 254, userName: 120, username: 120, password: 256, fullName: 160 },
});
schema('/api/routes/calculate-price', {
  allowed: ['routeId', 'weightKg', 'userCountryCode'],
  required: ['routeId', 'weightKg'],
  strings: ['routeId', 'userCountryCode'],
  stringOrNumbers: ['weightKg'],
  max: { routeId: 80, weightKg: 20, userCountryCode: 3 },
});
schema('/api/packages/calculate-price', {
  allowed: ['fromCity', 'fromCountryCode', 'toCity', 'toCountryCode', 'weightKg'],
  required: ['fromCity', 'fromCountryCode', 'toCity', 'toCountryCode'],
  strings: ['fromCity', 'fromCountryCode', 'toCity', 'toCountryCode'],
  stringOrNumbers: ['weightKg'],
  max: { fromCity: 120, fromCountryCode: 3, toCity: 120, toCountryCode: 3, weightKg: 20 },
});
schema('/api/routes/trip-pricing', {
  allowed: ['fromCity', 'fromCountryCode', 'toCity', 'toCountryCode', 'weightKg'],
  required: ['fromCity', 'fromCountryCode', 'toCity', 'toCountryCode'],
  strings: ['fromCity', 'fromCountryCode', 'toCity', 'toCountryCode'],
  stringOrNumbers: ['weightKg'],
  max: { fromCity: 120, fromCountryCode: 3, toCity: 120, toCountryCode: 3, weightKg: 20 },
});
schema('/api/items/validate', {
  allowed: ['description', 'category', 'value'],
  required: ['description', 'category'],
  strings: ['description', 'category'],
  stringOrNumbers: ['value'],
  max: { description: 1000, category: 80, value: 30 },
});
schema('/api/currency/quote', {
  allowed: ['weight', 'travelerPricePerKg', 'travelerCurrency', 'senderCurrency'],
  required: ['weight', 'travelerPricePerKg', 'travelerCurrency', 'senderCurrency'],
  strings: ['travelerCurrency', 'senderCurrency'],
  stringOrNumbers: ['weight', 'travelerPricePerKg'],
  max: { weight: 20, travelerPricePerKg: 20, travelerCurrency: 3, senderCurrency: 3 },
});
schema('/api/checkout/shipment-preview', {
  allowed: ['tripId', 'weight', 'senderCurrency', 'declaredValue', 'insurance'],
  required: ['tripId', 'weight', 'senderCurrency'],
  strings: ['tripId', 'senderCurrency'],
  stringOrNumbers: ['weight', 'declaredValue'],
  booleans: ['insurance'],
  max: { tripId: 80, weight: 20, senderCurrency: 3, declaredValue: 30 },
});
schema('/api/payments/flutterwave/initialize', {
  allowed: ['amount', 'currency', 'packageId', 'tripId', 'requestId', 'additionalKg', 'platform', 'metadata'],
  required: ['amount'],
  strings: ['currency', 'packageId', 'tripId', 'requestId', 'platform'],
  stringOrNumbers: ['amount', 'additionalKg'],
  objects: ['metadata'],
  max: { amount: 20, currency: 3, packageId: 80, tripId: 80, requestId: 80, platform: 20 },
});
schema('/api/payouts/flutterwave/connect', {
  allowed: ['accountNumber', 'bankCode', 'bankName', 'accountHolderName', 'iban', 'swiftBic', 'currency', 'country', 'addressLine1', 'addressLine2', 'city', 'state', 'postalCode', 'addressCountry'],
  strings: ['accountNumber', 'bankCode', 'bankName', 'accountHolderName', 'iban', 'swiftBic', 'currency', 'country', 'addressLine1', 'addressLine2', 'city', 'state', 'postalCode', 'addressCountry'],
  max: { accountNumber: 40, bankCode: 32, bankName: 120, accountHolderName: 120, iban: 42, swiftBic: 11, currency: 3, country: 2, addressLine1: 160, addressLine2: 160, city: 100, state: 100, postalCode: 24, addressCountry: 2 },
});
schema('/api/payouts/flutterwave/verify-bank-otp', {
  allowed: ['otp'],
  strings: ['otp'],
  max: { otp: 12 },
});
schema('/api/payouts/flutterwave/withdraw', {
  allowed: ['amount', 'currency', 'otp'],
  required: ['amount'],
  stringOrNumbers: ['amount'],
  strings: ['currency', 'otp'],
  max: { amount: 20, currency: 3, otp: 12 },
});
schema('/api/payments/create-intent', {
  allowed: ['amount', 'currency', 'countryCode', 'shipmentId', 'deliveryId', 'paymentMethodId', 'paymentMethodType', 'packageId', 'tripId', 'travelerId', 'termsAccepted', 'insurance', 'requestId', 'additionalKg'],
  required: ['amount', 'currency'],
  strings: ['requestId', 'currency', 'countryCode', 'shipmentId', 'deliveryId', 'paymentMethodId', 'paymentMethodType', 'packageId', 'tripId', 'travelerId'],
  booleans: ['termsAccepted', 'insurance'],
  stringOrNumbers: ['amount', 'additionalKg'],
  max: { amount: 20, currency: 3, countryCode: 2, shipmentId: 80, deliveryId: 80, paymentMethodId: 120, paymentMethodType: 20, packageId: 80, tripId: 80, travelerId: 80 },
});
schema('/api/payments/bizum-checkout', {
  allowed: ['amount', 'currency', 'packageId', 'tripId', 'travelerId', 'termsAccepted'],
  required: ['amount', 'currency', 'packageId', 'tripId', 'travelerId'],
  strings: ['currency', 'packageId', 'tripId', 'travelerId'],
  booleans: ['termsAccepted'],
  stringOrNumbers: ['amount'],
  max: { amount: 20, currency: 3, packageId: 80, tripId: 80, travelerId: 80 },
});
schema('/api/payments/cards/setup-intent', {
  allowed: [],
});
schema('/api/payments/cards/set-default', {
  allowed: ['paymentMethodId'],
  required: ['paymentMethodId'],
  strings: ['paymentMethodId'],
  max: { paymentMethodId: 120 },
});
schema('/api/escrow/capture', {
  allowed: ['shipmentId', 'deliveryId'],
  strings: ['shipmentId', 'deliveryId'],
  max: { shipmentId: 80, deliveryId: 80 },
});
schema('/api/escrow/cancel', {
  allowed: ['shipmentId', 'deliveryId'],
  strings: ['shipmentId', 'deliveryId'],
  max: { shipmentId: 80, deliveryId: 80 },
});
schema('/api/refunds/issue', {
  allowed: ['shipmentId', 'deliveryId', 'type', 'reason', 'partialAmount'],
  strings: ['shipmentId', 'deliveryId', 'type', 'reason'],
  stringOrNumbers: ['partialAmount'],
  enums: { type: ['full', 'partial'], reason: ['delivery_failed', 'cancelled', 'dispute', 'other', 'requested_by_customer'] },
  max: { shipmentId: 80, deliveryId: 80, type: 20, reason: 40, partialAmount: 20 },
});
schema('/api/payouts/change-method/verify-otp', {
  allowed: ['otp'],
  required: ['otp'],
  strings: ['otp'],
  max: { otp: 12 },
});
schema('/api/payouts/withdraw', {
  allowed: ['amount', 'currency', 'otp'],
  required: ['amount', 'currency'],
  strings: ['currency', 'otp'],
  stringOrNumbers: ['amount'],
  max: { amount: 20, currency: 3, otp: 12 },
});
schema('/api/bago/withdrawal/request-otp', {
  allowed: [],
});
schema('/api/bago/register-token', {
  allowed: ['token', 'deviceToken', 'pushToken'],
  strings: ['token', 'deviceToken', 'pushToken'],
  max: { token: 512, deviceToken: 512, pushToken: 512 },
});
schema('/api/payment/initialize', {
  allowed: ['amount', 'email', 'currency', 'mobile_money'],
  required: ['amount', 'email'],
  strings: ['email', 'currency'],
  stringOrNumbers: ['amount'],
  objects: ['mobile_money'],
  max: { email: 254, currency: 3 },
});
schema('/api/bago/kyc/admin-approve', {
  allowed: ['userId'],
  required: ['userId'],
  strings: ['userId'],
  max: { userId: 80 },
});
schema('/api/bago/kyc/update-status', {
  allowed: ['userId', 'status'],
  required: ['userId', 'status'],
  strings: ['userId', 'status'],
  enums: { status: ['approved', 'pending', 'declined'] },
  max: { userId: 80, status: 20 },
});
schema('/api/bago/delete-account', {
  allowed: ['reason', 'improvement'],
  strings: ['reason', 'improvement'],
  max: { reason: 500, improvement: 1000 },
});
schema('/api/bago/user/currency', {
  allowed: ['currency'],
  required: ['currency'],
  strings: ['currency'],
  max: { currency: 3 },
});
schema('/api/shipment/assess', {
  allowed: ['tripId', 'item', 'senderCountry'],
  required: ['tripId', 'item'],
  strings: ['tripId', 'senderCountry'],
  objects: ['item'],
  max: { tripId: 80, senderCountry: 3 },
});
schema('/api/shipment/quick-check', {
  allowed: ['trips', 'item'],
  required: ['trips', 'item'],
  arrays: ['trips'],
  objects: ['item'],
  max: { trips: 100 },
});

// ✅ Make io accessible to routers
app.set('io', io);

// ✅ Initialize Socket.IO message controller
messageController(io);

// ✅ Main Routes
// Bago 2.0 (feature-flagged; mounted first so the v2 paths resolve here)
app.use('/api/bago/v2', bago2Router);
app.use('/api/Adminbaggo/v2', bago2AdminRouter);
app.use('/api/bago', userRouter);
app.use('/api/Adminbaggo', AdminRouter);
app.use('/api/chat-moderation', chatModerationRouter);
app.use("/api/prices", priceRoutes);

// ✅ Route Pricing API (Public endpoints for mobile app)
import {
  searchRoutes,
  calculatePrice,
  getPricingForTrip,
  isAfricanCountry,
  getPaymentGatewayForCountry,
  getCurrencyForCountry,
} from './controllers/routeController.js';

// ✅ Insurance Controller
import {
  calculateInsurance,
  getInsuranceSettings,
  updateInsuranceSettings,
} from './controllers/InsuranceController.js';

// ✅ Item Validation Controller
import {
  validateItemForShipping,
  getCategoryRulesAPI,
  getCategories,
} from './controllers/ItemValidationController.js';

// ✅ Currency Conversion Controller
import {
  convertAmount,
  getRate,
  getAllExchangeRates,
  getSupportedCurrencies,
  previewConversion,
  getPaymentQuote,
  previewShipmentCheckout,
} from './controllers/CurrencyController.js';

import { startCurrencyRateSync } from './cron/currencyCron.js';

import { isAuthenticated } from './Auth/UserAuthentication.js';
import { adminAuthenticated } from './Auth/AdminAuthentication.js';
import { requireKycVerification, requireBookingKyc } from './middleware/kycMiddleware.js';
import { requireVerifiedContact } from './middleware/securityGuards.js';
import { requireWithdrawalOtp } from './controllers/WithdrawalOtpController.js';
import { requireBusinessPermission } from './middleware/businessAuthorization.js';


// ✅ IP Geolocation Service
import { getLocationFromIP, getClientIP } from './services/ipGeolocation.js';

// Public route search and pricing endpoints
app.get('/api/routes/search', searchRoutes);
app.post('/api/routes/calculate-price', calculatePrice);
app.post('/api/packages/calculate-price', getPricingForTrip); // Compatibility for mobile app
app.post('/api/routes/trip-pricing', getPricingForTrip);

// Get payment gateway for user's country
app.get('/api/payment/gateway/:countryCode', (req, res) => {
  const { countryCode } = req.params;
  const gateway = getPaymentGatewayForCountry(countryCode);
  const isAfrican = isAfricanCountry(countryCode);
  const currency = getCurrencyForCountry(countryCode);

  res.json({
    success: true,
    countryCode: countryCode.toUpperCase(),
    paymentGateway: gateway,
    isAfricanCountry: isAfrican,
    currency,
  });
});

// ✅ Insurance endpoints
app.get('/api/insurance/calculate', calculateInsurance);
// moved to AdminRouter

// ✅ Item validation endpoints
app.post('/api/items/validate', validateItemForShipping);
app.get('/api/items/categories', getCategories);
app.get('/api/items/category-rules/:category', getCategoryRulesAPI);

// ✅ Currency conversion endpoints
app.get('/api/currency/convert', convertAmount);
app.get('/api/currency/rate', getRate);
app.get('/api/currency/rates', getAllExchangeRates);
app.get('/api/currency/supported', getSupportedCurrencies);
app.post('/api/currency/preview', previewConversion);
app.post('/api/currency/quote', getPaymentQuote);
// Pricing contains no account-private data. Keeping this public lets search
// results use the exact same live FX and fee calculation as checkout.
app.post('/api/checkout/shipment-preview', previewShipmentCheckout);
app.post('/api/checkout/additional-weight-preview', isAuthenticated, previewAdditionalWeight);

// ✅ Flutterwave — sole active payment/payout provider. Endpoint paths match
// what the mobile (api_constants.dart) and web (PaymentCheckout.jsx/Earnings.jsx/
// Settings.jsx) clients already call.
app.post('/api/payments/flutterwave/initialize', isAuthenticated, requireBookingKyc, initializeFlutterwavePayment);
app.get('/api/payments/flutterwave/verify/:txId', isAuthenticated, verifyFlutterwavePayment);
app.post('/api/webhooks/flutterwave', flutterwaveWebhook); // No auth - verified by verif-hash header
app.get('/api/payouts/flutterwave/banks', isAuthenticated, getFlutterwaveBanks);
app.get('/api/payouts/flutterwave/resolve', isAuthenticated, resolveFlutterwaveAccount);
app.post('/api/payouts/flutterwave/connect', isAuthenticated, requireKycVerification, connectFlutterwaveBeneficiary);
app.post('/api/payouts/flutterwave/verify-bank-otp', isAuthenticated, verifyFlutterwaveBankOtp);
app.post('/api/payouts/flutterwave/withdraw', isAuthenticated, requireKycVerification, requireVerifiedContact, requireBusinessPermission('accounts.withdraw'), requireWithdrawalOtp, withdrawFundsFlutterwave);

// Stripe checkout/Connect is intentionally disabled while Bago runs Flutterwave-only.
app.get('/api/payouts/status', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/payouts/connect/onboard', isAuthenticated, requireKycVerification, disabledPaymentProvider('Stripe'));
app.post('/api/payouts/connect/account-session', isAuthenticated, requireKycVerification, disabledPaymentProvider('Stripe'));
app.get('/api/payouts/connect/return', disabledPaymentProvider('Stripe'));
app.get('/api/payouts/connect/refresh', disabledPaymentProvider('Stripe'));
app.post('/api/payouts/connect/dashboard-link', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/payouts/change-method/request-otp', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/payouts/change-method/verify-otp', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/payouts/withdraw', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/payments/customer/create', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/payments/cards/setup-intent', isAuthenticated, disabledPaymentProvider('Stripe'));
app.get('/api/payments/cards', isAuthenticated, (_req, res) => res.json({
  success: true,
  cards: [],
  message: 'Cards used during checkout are stored securely by the payment provider when available.',
}));
app.post('/api/payments/cards/set-default', isAuthenticated, disabledPaymentProvider('Stripe'));
app.delete('/api/payments/cards/:paymentMethodId', isAuthenticated, disabledPaymentProvider('Stripe'));
app.get('/api/payments/methods', disabledPaymentProvider('Stripe'));
app.post('/api/payments/create-intent', isAuthenticated, requireBookingKyc, (req, res) => (
  isStripeCheckoutEnabled() ? createStripePaymentIntent(req, res) : disabledPaymentProvider('Stripe')(req, res)
));
// Bizum (Stripe Checkout) for Spanish residents paying in EUR.
app.get('/api/payments/bizum-eligibility', isAuthenticated, getBizumEligibility);
app.post('/api/payments/bizum-checkout', isAuthenticated, requireBookingKyc, (req, res) => (
  isBizumCheckoutEnabled() ? createBizumCheckoutSession(req, res) : disabledPaymentProvider('Stripe')(req, res)
));
app.get('/api/payments/bizum-checkout/:sessionId', isAuthenticated, (req, res) => (
  isStripeCheckoutEnabled() ? getBizumCheckoutSession(req, res) : disabledPaymentProvider('Stripe')(req, res)
));
// Web checkout for non-African currencies: Stripe-hosted page (cards, wallets, Bizum).
app.post('/api/payments/stripe-checkout', isAuthenticated, requireBookingKyc, (req, res) => (
  isStripeCheckoutEnabled() ? createStripeWebCheckoutSession(req, res) : disabledPaymentProvider('Stripe')(req, res)
));
app.get('/api/payments/stripe-checkout/:sessionId', isAuthenticated, (req, res) => (
  isStripeCheckoutEnabled() ? getBizumCheckoutSession(req, res) : disabledPaymentProvider('Stripe')(req, res)
));
app.get('/api/payments/bizum-return', bizumReturnPage('success'));
app.get('/api/payments/bizum-cancel', bizumReturnPage('cancelled'));
app.post('/api/escrow/capture', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/escrow/cancel', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/refunds/issue', isAuthenticated, disabledPaymentProvider('Stripe'));
app.get('/api/refunds/status/:shipmentId', isAuthenticated, disabledPaymentProvider('Stripe'));
app.post('/api/payouts/connect/webhook', disabledPaymentProvider('Stripe'));
app.post('/api/webhooks/stripe', (req, res) => isStripeCheckoutEnabled()
  ? stripeConnectWebhook(req, res) : disabledPaymentProvider('Stripe')(req, res));

// ✅ Shared config
app.get('/api/config/stripe', getStripeCheckoutConfig);

app.get('/api/config/pricing-config', async (_req, res) => {
  try {
    const { getFullPricingConfig } = await import('./services/pricingService.js');
    const config = await getFullPricingConfig();
    const platform = 1 + (Number(config.platformCommissionPercent || 0) / 100);
    const processingAndFx =
      1 +
      (Number(config.processingFeePercent || 0) / 100) +
      (Number(config.fxBufferPercent || 0) / 100);
    const surchargeMultiplier = platform * processingAndFx;
    res.json({ success: true, surchargeMultiplier: parseFloat(surchargeMultiplier.toFixed(4)) });
  } catch {
    res.json({ success: true, surchargeMultiplier: 1.2075 });
  }
});

// ✅ App config — returns public widget keys for authenticated clients.
// Keys are served at runtime so they are never bundled into frontend code.
app.get('/api/config/app', isAuthenticated, async (req, res) => {
  const userId = req.user?.id;
  if (userId) {
    try {
      const clientFootprint = {
        ...(req.headers['x-device-fingerprint'] && {
          deviceFingerprint: String(req.headers['x-device-fingerprint']).trim(),
        }),
        ...(req.headers['x-platform'] && {
          platform: String(req.headers['x-platform']).replace(/"/g, '').trim().toLowerCase(),
        }),
        source: 'bago_flutter_config',
        ip: req.ip || req.headers['x-forwarded-for']?.split(',')?.[0]?.trim() || req.socket?.remoteAddress || '',
        userAgent: String(req.headers['user-agent'] || '').slice(0, 300),
        recordedAt: new Date().toISOString(),
      };
      await trackPremblyInlineStart(userId, {
        source: 'app_config',
        rawPayload: { userRef: userId, route: '/api/config/app', clientFootprint },
      });
      await pgQuery(
        `UPDATE public.profiles
         SET kyc_provider = CASE WHEN kyc_provider IS NULL OR kyc_provider = '' THEN 'prembly' ELSE kyc_provider END,
             kyc_verified_data = CASE
               WHEN kyc_status IN ('approved','blocked_duplicate') THEN kyc_verified_data
               ELSE COALESCE(kyc_verified_data, '{}'::jsonb) || jsonb_build_object(
                 'provider', 'prembly',
                 'userRef', $2::text,
                 'userId', $2::text,
                 'clientFootprint', $3::jsonb,
                 'startedAt', COALESCE(kyc_verified_data->>'startedAt', timezone('utc', now())::text)
               )
             END,
             updated_at = NOW()
         WHERE id = $1`,
        [userId, userId, clientFootprint],
      );
    } catch (err) {
      console.warn('Prembly config preflight store failed:', err?.message || err);
    }
  }

  res.json({
    success: true,
    cuoralKey:         process.env.CUORAL_PUBLIC_KEY    || '',
    premblyWidgetKey:  process.env.PREMBLY_WIDGET_KEY   || '',
    premblyWidgetId:   process.env.PREMBLY_WIDGET_ID    || process.env.PREMBLY_CONFIG_ID || '',
  });
});

// ✅ IP-based location and currency detection
app.get('/api/location/detect', async (req, res) => {
  try {
    const ip = getClientIP(req);
    const location = await getLocationFromIP(ip);

    res.json({
      success: true,
      ip,
      location,
      recommendedGateway: 'flutterwave'
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});


app.get('/ready', async (_req, res) => {
  try {
    await pgQuery({ text: 'SELECT id FROM public.operational_incidents LIMIT 0', query_timeout: 3000 });
    res.json({ status: 'ready' });
  } catch {
    res.status(503).json({ status: 'unavailable' });
  }
});

// ✅ Health check route
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString(), version: '1.0.1' });
});


app.get('/', async (req, res) => {
  res.json({ success: true, message: "Bago API is running", version: "1.0.0" });
});

app.use('/email-assets', express.static(path.join(__dirname, 'public/email-assets'), {maxAge:'7d',index:false}));
app.use(express.static(path.join(__dirname, '../BAGO_WEBAPP/public'), {
  index: false,
  maxAge: '1d',
}));

// ✅ Error handling middleware
app.use((err, req, res, next) => {
  console.error(err.stack);
  const message = err.message || 'Something went wrong!';
  res.status(500).json({ message });
});

const PORT = process.env.PORT || 3000;
async function startApplication() {
  // Do not accept traffic until the schema required by request-list queries is
  // present. A failed repair now produces one clear startup error instead of
  // returning 500s and making shipments appear to be missing.
  await ensureShipmentInspectionColumns();
  await runMigrations();
  await ensureSupportTable();

  if (!process.env.RESEND_API_KEY || !process.env.OPERATIONS_ALERT_EMAILS) {
    await reportIncident({source: 'configuration', code: 'operations_email_setup',
      summary: 'Operations email or database-outage fallback recipients are not fully configured.',
      action: 'Configure RESEND_API_KEY, a verified RESEND_FROM sender, and OPERATIONS_ALERT_EMAILS in the hosting environment. Then retry failed alert emails from Operations incidents.'});
  }
  startOperationalMonitoring();
  startEscrowAutoRelease();
  startFastPayoutRelease();
  startBago2Jobs();
  startCurrencyRateSync();
  startBirthdayGreetings();
  startBusinessGracePeriodCron();
  startInsuranceRetry();
  startPaidBookingRecovery();
  startPremblySessionReconciler();

  // One-off safety net: release bookings stuck at inspection by the old
  // "sender photos required" rule. Idempotent, never blocks startup.
  repairStuckInspections()
    .then((rows) => { if (rows.length) console.log(`✅ Released ${rows.length} booking(s) stuck at inspection:`, rows.map((r) => r.tracking_number || r.id).join(', ')); })
    .catch((e) => console.error('repairStuckInspections failed:', e.message));

  httpServer.listen(PORT, () => {
    console.log(`Server is running on port ${PORT}`);

  // APNs credential check — logs clearly if push notifications will be broken
    const apnsOk = process.env.APNS_TEAM_ID && process.env.APNS_KEY_ID &&
      process.env.APNS_BUNDLE_ID &&
      (process.env.APNS_PRIVATE_KEY || process.env.APNS_PRIVATE_KEY_PATH);
    if (apnsOk) {
      console.log('✅ APNs credentials present — iOS push notifications enabled');
    } else {
      const missing = [
        !process.env.APNS_TEAM_ID && 'APNS_TEAM_ID',
        !process.env.APNS_KEY_ID && 'APNS_KEY_ID',
        !process.env.APNS_BUNDLE_ID && 'APNS_BUNDLE_ID',
        !(process.env.APNS_PRIVATE_KEY || process.env.APNS_PRIVATE_KEY_PATH) && 'APNS_PRIVATE_KEY',
      ].filter(Boolean).join(', ');
      console.error(`❌ APNs credentials MISSING (${missing}) — iOS push notifications will not work. Add these to Render environment variables.`);
    }

  // Keep-alive ping — prevents Render free tier from sleeping (every 13 min)
    const selfUrl = process.env.BASE_URL || 'https://neringa.onrender.com';
    setInterval(() => {
      fetch(`${selfUrl}/api/health`).catch(() => {});
    }, 13 * 60 * 1000).unref(); // unref: won't block clean process shutdown

  // KYC is Dojah/manual only.
  });
}

startApplication().catch((err) => {
  console.error('❌ FATAL: Database startup preparation failed:', err);
  process.exitCode = 1;
});





app.get('/api/health', (_, res) => res.json({ ok: true }));

// IP-based currency detection — no auth required, called on app startup
app.get('/api/detect-currency', async (req, res) => {
  try {
    const { default: geoip } = await import('geoip-lite');
    const ip =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.socket.remoteAddress ||
      '';
    const geo = geoip.lookup(ip);
    const countryCode = geo?.country || '';
    const currencyInfo = countryCode ? getCurrencyForCountry(countryCode) : null;
    const currency = (typeof currencyInfo === 'string' ? currencyInfo : currencyInfo?.currency) || 'USD';
    res.json({ currency, countryCode, ip });
  } catch {
    res.json({ currency: 'USD', countryCode: '', ip: '' });
  }
});

// ✅ Register Token
app.post('/api/bago/register-token', isAuthenticated, async (req, res) => {
  const { token, deviceToken, pushToken } = req.body;
  const userId = req.user?.id || req.user?._id;
  const resolvedToken = token || deviceToken || pushToken;

  if (!resolvedToken) {
    return res.status(400).json({ error: 'token required' });
  }

  try {
    const { addPushToken } = await import('./lib/postgres/profiles.js');
    await addPushToken(userId, resolvedToken);
    console.log(`✅ Push token registered for user ${userId} (len=${resolvedToken.length})`);
    res.json({ success: true, message: 'Token registered successfully' });
  } catch (err) {
    console.error('Register token error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ✅ Push notification diagnostic endpoint
app.get('/api/bago/push-debug/:userId', isAuthenticated, async (req, res) => {
  try {
    const { userId } = req.params;
    const row = await queryOne(
      `SELECT id, email, push_tokens, communication_prefs FROM public.profiles WHERE id = $1`,
      [userId]
    );
    
    if (!row) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const tokens = row.push_tokens || [];
    const tokenInfo = tokens.map(t => ({
      length: t?.length || 0,
      prefix: t?.substring(0, 20) + '...',
      isExpo: /^ExponentPushToken/.test(t || ''),
      isApns: /^[0-9a-fA-F]{64}$/.test((t || '').trim()),
      isFcm: (t || '').length > 50 && !/^ExponentPushToken/.test(t || '') && !/^[0-9a-fA-F]{64}$/.test((t || '').trim()),
    }));

    res.json({
      success: true,
      userId: row.id,
      email: row.email,
      tokenCount: tokens.length,
      tokens: tokenInfo,
      communicationPrefs: row.communication_prefs,
    });
  } catch (err) {
    console.error('Push debug error:', err);
    res.status(500).json({ success: false, message: err.message });
  }
});

// Notifications are now handled in AdminRouter via NotificationController


// sendPushNotification is imported from pushNotificationService at the top of this file






// -----------------------------
// 2️⃣  CREATE RECIPIENT
// -----------------------------
app.post("/create-recipient", async (_req, res) => {
  return res.status(410).json({
    success: false,
    message: "This legacy payout endpoint is disabled. Use /api/payouts/flutterwave/connect.",
  });
});



app.post("/send-otp", isAuthenticated, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;

    const user = await queryOne(`SELECT id, email, first_name FROM public.profiles WHERE id = $1`, [userId]);

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found" });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);

    await queryOne(
      `UPDATE public.profiles SET otp_code = $2, otp_expires_at = $3, updated_at = NOW() WHERE id = $1 RETURNING id`,
      [userId, otp, expiresAt]
    );

    if (!resend || !resend.emails?.send) {
      return res.status(500).json({ success: false, message: "Email service not configured" });
    }
    const html = `
  <!doctype html>
  <html>
  <head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Bago — Withdrawal OTP</title>
  </head>
  <body style="margin:0; padding:0; background-color:#f3f4f6;">
  <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="min-width:100%; background-color:#f3f4f6; padding:32px 0;">
    <tr>
      <td align="center">
        <table role="presentation" cellpadding="0" cellspacing="0" width="600" style="max-width:600px; width:100%; background:#ffffff; border-radius:12px; box-shadow:0 8px 30px rgba(0,0,0,0.06); overflow:hidden;">

          <!-- Header -->
          <tr>
            <td bgcolor="#5240E8" style="padding:24px 28px; text-align:center; background:linear-gradient(90deg,#5240E8 0%, #6B5CFF 100%);">
              <a href="${process.env.FRONTEND_URL || '#'}" target="_blank" style="text-decoration:none; display:inline-block;">
                <img src="https://res.cloudinary.com/dmito8es3/image/upload/v1761919738/Bago_New_2_gh1gmn.png" alt="Bago" width="140" style="display:block; border:0;"/>
              </a>
            </td>
          </tr>

          <!-- Body -->
          <tr>
            <td style="padding:32px;">
              <h1 style="margin:0 0 12px; font-family:Arial, sans-serif; font-size:20px; color:#111827;">Confirm Your Withdrawal</h1>
              <p style="margin:0 0 18px; font-family:Arial, sans-serif; font-size:14px; color:#6b7280; line-height:1.5;">
                Hi <strong style="color:#111827;">${user.first_name || "User"}</strong>,
                to proceed with your withdrawal request from your Bago wallet, please use the One-Time Password (OTP) below.
                This code will expire in <strong>5 minutes</strong>.
              </p>

              <!-- OTP block -->
              <div style="margin:22px 0; text-align:center;">
                <div style="display:inline-block; padding:18px 28px; border-radius:10px; background:#f8fafc; border:1px solid #e6e9ef;">
                  <div style="font-family: 'Courier New', Courier, monospace; font-size:32px; letter-spacing:6px; color:#111827; font-weight:700;">
                    ${otp}
                  </div>
                  <div style="margin-top:8px; font-size:12px; color:#6b7280;">One-time passcode (OTP)</div>
                </div>
              </div>

              <p style="margin:22px 0 0; font-family:Arial, sans-serif; font-size:13px; color:#6b7280; line-height:1.5;">
                Enter this OTP in the app to confirm your withdrawal. If you did not initiate this request, please ignore this message.
              </p>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:24px 24px 20px; background:#fbfbfe; text-align:center; font-family:Arial, sans-serif; font-size:12px; color:#9ca3af;">
              <div style="max-width:520px; margin:0 auto;">
                <p style="margin:0 0 12px; font-family:Arial, sans-serif; font-size:11px; color:#9ca3af;">Get the Bago app</p>
                <table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:0 auto;">
                  <tr>
                    <td style="padding-right:6px; vertical-align:middle;">
                      <a href="https://apps.apple.com/ng/app/bago/id6758903056" target="_blank" style="display:inline-block; text-decoration:none;">
                        <img src="https://sendwithbago.com/app-store.svg" alt="Download on the App Store" width="120" height="40" style="display:block; border:0;"/>
                      </a>
                    </td>
                    <td style="padding-left:6px; vertical-align:middle;">
                      <a href="https://play.google.com/store/apps/details?id=com.deracali.boltexponativewind&amp;hl=es_US" target="_blank" style="display:inline-block; text-decoration:none;">
                        <img src="https://sendwithbago.com/google-play.svg" alt="Get it on Google Play" width="135" height="40" style="display:block; border:0;"/>
                      </a>
                    </td>
                  </tr>
                </table>
                <div style="margin-top:16px; margin-bottom:6px;">Need help? Visit our <a href="${process.env.FRONTEND_URL || 'https://sendwithbago.com'}" style="color:#5240E8; text-decoration:none;">Help Center</a>.</div>
                <div style="margin-top:8px;">© ${new Date().getFullYear()} Bago. All rights reserved.</div>
                <div style="margin-top:8px;"><a href="#" style="color:#9ca3af; text-decoration:underline;">Unsubscribe</a></div>
              </div>
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
  </body>
  </html>
  `;


    await resend.emails.send({
      from: "Bago <no-reply@sendwithbago.com>",
      to: user.email,
      subject: "Your Withdrawal OTP Code",
      html
    });


    res.json({ success: true, message: "OTP sent to email" });
  } catch (err) {
    console.error("❌ send-otp error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
});





app.post("/verify-otp", async (_req, res) => {
  return res.status(410).json({
    success: false,
    message: "This legacy withdrawal endpoint is disabled. Use /api/payouts/flutterwave/withdraw.",
  });
});





// -----------------------------
// 3️⃣  INITIATE TRANSFER (PAYOUT)
// -----------------------------
app.post("/transfer", async (_req, res) => {
  return res.status(410).json({
    success: false,
    message: "This legacy transfer endpoint is disabled. Use authenticated payout APIs.",
  });
});

// -----------------------------
// 4️⃣  FINALIZE TRANSFER (if OTP enabled)
// -----------------------------
app.post("/transfer/finalize", async (_req, res) => {
  return res.status(410).json({
    success: false,
    message: "This legacy transfer finalize endpoint is disabled.",
  });
});

// Admin: Manually approve KYC (for testing)
app.post("/api/bago/kyc/admin-approve", adminAuthenticated, async (req, res) => {
  try {
    const { userId } = req.body;

    const updated = await queryOne(
      `UPDATE public.profiles SET kyc_status = 'approved', kyc_verified_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING id`,
      [userId]
    );
    if (!updated) return res.status(404).json({ success: false, message: "User not found" });

    res.json({ success: true, message: "KYC approved successfully" });
  } catch (err) {
    console.error("❌ Admin KYC approve error:", err.message);
    res.status(500).json({ success: false, message: "Failed to approve KYC", error: err.message });
  }
});

// Update KYC status manually (for webhook simulation)
app.post("/api/bago/kyc/update-status", adminAuthenticated, async (req, res) => {
  try {
    const { userId, status } = req.body;

    if (!userId) {
      return res.status(401).json({ success: false, message: "User not authenticated" });
    }

    if (!['approved', 'pending', 'declined'].includes(status)) {
      return res.status(400).json({ success: false, message: "Invalid status" });
    }

    const updated = await queryOne(
      `UPDATE public.profiles
       SET kyc_status = $2,
           kyc_verified_at = CASE WHEN $2 = 'approved' THEN NOW() ELSE kyc_verified_at END,
           updated_at = NOW()
       WHERE id = $1 RETURNING id`,
      [userId, status]
    );
    if (!updated) return res.status(404).json({ success: false, message: "User not found" });

    res.json({ success: true, message: "KYC status updated", kycStatus: status });
  } catch (err) {
    console.error("❌ KYC status update error:", err.message);
    res.status(500).json({ success: false, message: "Failed to update KYC status", error: err.message });
  }
});

// ======================================
// 🗑️ DELETE ACCOUNT
// ======================================
app.post("/api/bago/delete-account", isAuthenticated, async (req, res) => {
  try {
    const userId = req.user._id;
    const { reason, improvement } = req.body;

    // Store feedback before deletion
    console.log(`📝 Account deletion feedback from user ${userId}:`);
    console.log(`   Reason: ${reason}`);
    console.log(`   Improvement: ${improvement || 'N/A'}`);

    // Delete user's related data then the profile
    await pgQuery(`DELETE FROM public.trips WHERE user_id = $1`, [userId]);
    await pgQuery(`DELETE FROM public.shipment_requests WHERE sender_id = $1 OR traveler_id = $1`, [userId]);
    await pgQuery(`DELETE FROM public.conversations WHERE sender_id = $1 OR traveler_id = $1`, [userId]);
    await pgQuery(`DELETE FROM public.notifications WHERE user_id = $1`, [userId]);
    await pgQuery(`DELETE FROM public.profiles WHERE id = $1`, [userId]);

    console.log(`✅ User ${userId} account deleted successfully`);
    res.json({ success: true, message: "Account deleted successfully" });
  } catch (err) {
    console.error("❌ Delete account error:", err.message);
    res.status(500).json({ success: false, message: "Failed to delete account", error: err.message });
  }
});

// ======================================
// 💱 CURRENCY CONVERSION API
// ======================================

// Cache for exchange rates (to avoid too many API calls)
let exchangeRatesCache = {
  rates: {},
  lastUpdated: null,
};

// Fetch exchange rates from a free API
async function fetchExchangeRates() {
  try {
    // Use ExchangeRate-API (free tier)
    const response = await fetch('https://api.exchangerate-api.com/v4/latest/USD');
    const data = await response.json();

    if (data && data.rates) {
      exchangeRatesCache = {
        rates: data.rates,
        lastUpdated: new Date(),
      };
      console.log('✅ Exchange rates updated');
      return data.rates;
    }
    return exchangeRatesCache.rates;
  } catch (err) {
    console.error('❌ Failed to fetch exchange rates:', err.message);
    return exchangeRatesCache.rates;
  }
}

// Get exchange rates (with caching - refresh every hour)
async function getExchangeRates() {
  const oneHour = 60 * 60 * 1000;
  if (!exchangeRatesCache.lastUpdated ||
    (new Date() - exchangeRatesCache.lastUpdated) > oneHour) {
    return await fetchExchangeRates();
  }
  return exchangeRatesCache.rates;
}

// Convert currency endpoint
app.get("/api/currency/convert", async (req, res) => {
  try {
    const { amount, from, to } = req.query;

    if (!amount || !from || !to) {
      return res.status(400).json({ success: false, message: "Missing amount, from, or to currency" });
    }

    const rates = await getExchangeRates();

    if (!rates[from] || !rates[to]) {
      return res.status(400).json({ success: false, message: "Invalid currency code" });
    }

    // Convert to USD first, then to target currency
    const amountInUSD = parseFloat(amount) / rates[from];
    const convertedAmount = amountInUSD * rates[to];

    res.json({
      success: true,
      amount: parseFloat(amount),
      from,
      to,
      rate: rates[to] / rates[from],
      convertedAmount: Math.round(convertedAmount * 100) / 100,
    });
  } catch (err) {
    console.error("❌ Currency conversion error:", err.message);
    res.status(500).json({ success: false, message: "Failed to convert currency", error: err.message });
  }
});

// Get all available rates
app.get("/api/currency/rates", async (req, res) => {
  try {
    const rates = await getExchangeRates();
    res.json({
      success: true,
      base: 'USD',
      rates,
      lastUpdated: exchangeRatesCache.lastUpdated,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: "Failed to get rates", error: err.message });
  }
});

// Update user's preferred currency - PROTECTED ROUTE
// Public: active promotional banners for the app
app.get("/api/bago/banners", async (req, res) => {
  const { getActiveBanners } = await import('./controllers/AdminControllers/BannerController.js');
  return getActiveBanners(req, res);
});

app.post("/api/bago/user/currency", isAuthenticated, async (req, res) => {
  try {
    const { currency } = req.body;
    const user = req.user;

    if (!currency) {
      return res.status(400).json({ success: false, message: "Currency required" });
    }

    await pgQuery(
      `UPDATE public.profiles SET preferred_currency = $2, updated_at = NOW() WHERE id = $1`,
      [user.id, currency]
    );

    res.json({ success: true, message: "Currency updated", currency });
  } catch (err) {
    res.status(500).json({ success: false, message: "Failed to update currency", error: err.message });
  }
});


// ============================================
// SHIPMENT ASSESSMENT & CUSTOMS COMPLIANCE API
// ============================================

/**
 * Assess shipment compatibility and generate risk scores
 * POST /api/shipment/assess
 */
app.post("/api/shipment/assess", isAuthenticated, async (req, res) => {
  try {
    const { tripId, item, senderCountry } = req.body;

    if (!tripId || !item) {
      return res.status(400).json({
        success: false,
        message: "tripId and item details are required"
      });
    }

    // Get trip data from Postgres
    const tripRow = await queryOne(
      `SELECT t.*, p.first_name, p.last_name, p.rating, p.completed_trips, p.cancellations
       FROM public.trips t
       LEFT JOIN public.profiles p ON p.id = t.user_id
       WHERE t.id = $1`,
      [tripId]
    );

    if (!tripRow) {
      return res.status(404).json({ success: false, message: "Trip not found" });
    }

    const tripData = {
      _id: tripRow.id, id: tripRow.id,
      from: tripRow.from_location, fromCountry: tripRow.from_country,
      to: tripRow.to_location, toCountry: tripRow.to_country,
      availableKg: parseFloat(tripRow.available_kg) || 0,
      travelMeans: tripRow.travel_means,
      departureDate: tripRow.departure_date,
      arrivalDate: tripRow.arrival_date,
    };
    const traveler = {
      _id: tripRow.user_id, id: tripRow.user_id,
      firstName: tripRow.first_name, lastName: tripRow.last_name,
      name: `${tripRow.first_name || ''} ${tripRow.last_name || ''}`.trim(),
      rating: parseFloat(tripRow.rating) || 0,
      completedTrips: parseInt(tripRow.completed_trips) || 0,
      cancellations: parseInt(tripRow.cancellations) || 0,
    };

    // Perform assessment
    const assessment = await assessShipment({
      trip: tripData,
      item,
      traveler,
      senderCountry: senderCountry || 'GB'
    });

    // Store assessment in database for later PDF retrieval
    const assessmentDoc = {
      ...assessment,
      senderUserId: req.user._id,
      createdAt: new Date()
    };

    // Store assessment in a simple way (just log it — no Mongo needed for this feature)
    console.log(`📦 Shipment assessment for user ${req.user.id}:`, assessmentDoc.declarationData?.shipmentId);

    res.json({
      success: true,
      assessment
    });

  } catch (err) {
    console.error("❌ Shipment assessment error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to assess shipment",
      error: err.message
    });
  }
});

/**
 * Quick compatibility check for filtering trips
 * POST /api/shipment/quick-check
 */
app.post("/api/shipment/quick-check", async (req, res) => {
  try {
    const { trips, item } = req.body;

    if (!trips || !item) {
      return res.status(400).json({
        success: false,
        message: "trips array and item details required"
      });
    }

    const compatibleTrips = filterCompatibleTrips(trips, item);

    res.json({
      success: true,
      totalTrips: trips.length,
      compatibleCount: compatibleTrips.length,
      compatibleTrips
    });

  } catch (err) {
    console.error("❌ Quick check error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to check compatibility",
      error: err.message
    });
  }
});

/**
 * Get compatibility for a specific trip-item combination
 * GET /api/shipment/compatibility/:tripId
 */
app.get("/api/shipment/compatibility/:tripId", async (req, res) => {
  try {
    const { tripId } = req.params;
    const { weight, category, type, value, quantity } = req.query;

    if (!weight || !category) {
      return res.status(400).json({
        success: false,
        message: "weight and category query params required"
      });
    }

    // Get trip from Postgres
    const pgTrip = await queryOne(
      `SELECT id, from_location, from_country, to_location, to_country, available_kg, travel_means, departure_date, arrival_date FROM public.trips WHERE id = $1`,
      [tripId]
    );

    if (!pgTrip) {
      return res.status(404).json({ success: false, message: "Trip not found" });
    }

    const trip = {
      _id: pgTrip.id, id: pgTrip.id,
      from: pgTrip.from_location, fromCountry: pgTrip.from_country,
      to: pgTrip.to_location, toCountry: pgTrip.to_country,
      availableKg: parseFloat(pgTrip.available_kg) || 0,
      travelMeans: pgTrip.travel_means,
    };
    const item = {
      weight: parseFloat(weight),
      category,
      type: type || category,
      value: parseFloat(value) || 0,
      quantity: parseInt(quantity) || 1
    };

    const result = quickCompatibilityCheck(trip, item);

    res.json({
      success: true,
      tripId,
      ...result,
      tripDetails: {
        from: trip.from,
        to: trip.to,
        availableKg: trip.availableKg,
        travelMeans: trip.travelMeans
      }
    });

  } catch (err) {
    console.error("❌ Compatibility check error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to check compatibility",
      error: err.message
    });
  }
});

/**
 * Generate and download customs declaration PDF
 * GET /api/shipment/customs-pdf/:assessmentId
 */
app.get("/api/shipment/customs-pdf/:assessmentId", isAuthenticated, async (req, res) => {
  try {
    // Assessment history is not persisted server-side — client should pass data directly
    return res.status(404).json({
      success: false,
      message: "Assessment not found. Please use /api/shipment/generate-pdf with declarationData directly."
    });

  } catch (err) {
    console.error("❌ PDF generation error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to generate PDF",
      error: err.message
    });
  }
});

/**
 * Generate customs PDF from assessment data (direct)
 * POST /api/shipment/generate-pdf
 */
app.post("/api/shipment/generate-pdf", isAuthenticated, async (req, res) => {
  try {
    const { declarationData } = req.body;

    if (!declarationData) {
      return res.status(400).json({
        success: false,
        message: "declarationData is required"
      });
    }

    // Generate PDF
    const pdfBuffer = await generateCustomsDeclarationPDF(declarationData);

    // Convert to base64 for mobile download
    const pdfBase64 = pdfBuffer.toString('base64');

    res.json({
      success: true,
      pdf: pdfBase64,
      filename: `customs-declaration-${declarationData.shipmentId}.pdf`,
      contentType: 'application/pdf'
    });

  } catch (err) {
    console.error("❌ PDF generation error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to generate PDF",
      error: err.message
    });
  }
});

/**
 * Get country-specific customs rules
 * GET /api/customs/rules/:countryCode
 */
app.get("/api/customs/rules/:countryCode", async (req, res) => {
  try {
    const { countryCode } = req.params;

    // Import customs rules
    const { COUNTRY_RULES, TRANSPORT_RESTRICTIONS, HS_CODES } = await import('./data/customsRules.js');

    const rules = COUNTRY_RULES[countryCode.toUpperCase()] || COUNTRY_RULES.DEFAULT;

    res.json({
      success: true,
      countryCode: countryCode.toUpperCase(),
      rules,
      transportRestrictions: TRANSPORT_RESTRICTIONS,
      availableHSCodes: Object.keys(HS_CODES)
    });

  } catch (err) {
    console.error("❌ Customs rules error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to get customs rules",
      error: err.message
    });
  }
});

/**
 * Get HS codes for item categories
 * GET /api/customs/hs-codes
 */
app.get("/api/customs/hs-codes", async (req, res) => {
  try {
    const { HS_CODES } = await import('./data/customsRules.js');

    res.json({
      success: true,
      hsCodes: HS_CODES
    });

  } catch (err) {
    console.error("❌ HS codes error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to get HS codes",
      error: err.message
    });
  }
});

/**
 * Search trips with compatibility filter
 * POST /api/trips/search-compatible
 */
app.post("/api/trips/search-compatible", async (req, res) => {
  try {
    const { fromCountry, fromCity, toCountry, toCity, item } = req.body;

    if (!item || !item.weight || !item.category) {
      return res.status(400).json({
        success: false,
        message: "item with weight and category is required"
      });
    }

    // Get trips from Postgres with optional route filters
    const params = [];
    // Demo/showcase accounts must never be bookable by a real sender.
    let where = `WHERE t.status IN ('active','verified') AND coalesce(p.is_demo_account, false) = false`;
    if (fromCountry) { params.push(`%${fromCountry}%`); where += ` AND t.from_country ILIKE $${params.length}`; }
    if (toCountry)   { params.push(`%${toCountry}%`);   where += ` AND t.to_country ILIKE $${params.length}`; }
    if (fromCity)    { params.push(`%${fromCity}%`);    where += ` AND t.from_location ILIKE $${params.length}`; }
    if (toCity)      { params.push(`%${toCity}%`);      where += ` AND t.to_location ILIKE $${params.length}`; }

    const pgTripsResult = await pgQuery(
      `SELECT t.id, t.from_location, t.from_country, t.to_location, t.to_country,
              t.available_kg, t.travel_means, t.departure_date, t.arrival_date,
              p.id as traveler_id, p.first_name, p.last_name, p.rating, p.completed_trips, p.cancellations, p.kyc_status, p.image_url
       FROM public.trips t
       LEFT JOIN public.profiles p ON p.id = t.user_id
       ${where} ORDER BY t.departure_date ASC LIMIT 200`,
      params
    );

    let allTrips = [];

    for (const row of pgTripsResult.rows) {
      const trip = {
        _id: row.id, id: row.id,
        from: row.from_location, fromCountry: row.from_country,
        to: row.to_location, toCountry: row.to_country,
        availableKg: parseFloat(row.available_kg) || 0,
        travelMeans: row.travel_means,
      };

      const compatibility = quickCompatibilityCheck(trip, item);

      if (compatibility.compatible) {
        allTrips.push({
          ...trip,
          departureDate: row.departure_date,
          arrivalDate: row.arrival_date,
          travelerId: row.traveler_id,
          travelerName: `${row.first_name || ''} ${row.last_name || ''}`.trim(),
          travelerRating: parseFloat(row.rating) || 0,
          travelerCompletedTrips: parseInt(row.completed_trips) || 0,
          travelerKycStatus: row.kyc_status,
          travelerImage: row.image_url,
          compatibility: 'Yes',
          compatibilityReason: compatibility.reason,
        });
      }
    }

    // Sort by departure date
    allTrips.sort((a, b) => new Date(a.departureDate || a.date) - new Date(b.departureDate || b.date));

    res.json({
      success: true,
      totalCompatibleTrips: allTrips.length,
      trips: allTrips.slice(0, 50) // Limit to 50 results
    });

  } catch (err) {
    console.error("❌ Search compatible trips error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to search trips",
      error: err.message
    });
  }
});

/**
 * Public trip detail lookup — powers shareable trip links (e.g. from the
 * "trip approved" email) so anyone with the link can view a live trip
 * without logging in. Only ever exposes trips that are actually live, and
 * only public-safe fields (no contact info, no internal ids beyond the
 * trip's own).
 * GET /api/trips/public/:id
 */
app.get("/api/trips/public/:id", async (req, res) => {
  try {
    const { id } = req.params;

    const tripRow = await queryOne(
      `SELECT t.id, t.user_id, t.from_location, t.from_country, t.to_location, t.to_country,
              t.departure_date, t.arrival_date, t.available_kg, t.price_per_kg,
              t.currency, t.travel_means, t.status,
              p.first_name, p.account_type, p.company_name, p.trading_name,
              p.rating, p.completed_trips, p.image_url
       FROM public.trips t
       LEFT JOIN public.profiles p ON p.id = t.user_id
       WHERE t.id = $1 AND coalesce(p.is_demo_account, false) = false`,
      [id]
    );

    if (!tripRow || !['active', 'verified'].includes(tripRow.status)) {
      return res.status(404).json({ success: false, message: "Trip not found or no longer available" });
    }

    res.json({
      success: true,
      trip: {
        _id: tripRow.id,
        id: tripRow.id,
        userId: tripRow.user_id,
        travelerId: tripRow.user_id,
        fromLocation: tripRow.from_location,
        fromCountry: tripRow.from_country,
        toLocation: tripRow.to_location,
        toCountry: tripRow.to_country,
        departureDate: tripRow.departure_date,
        arrivalDate: tripRow.arrival_date,
        availableKg: parseFloat(tripRow.available_kg) || 0,
        pricePerKg: parseFloat(tripRow.price_per_kg) || 0,
        currency: tripRow.currency || 'USD',
        travelMeans: tripRow.travel_means,
        traveler: {
          _id: tripRow.user_id,
          id: tripRow.user_id,
          accountType: tripRow.account_type,
          companyName: tripRow.company_name,
          tradingName: tripRow.trading_name,
          firstName: tripRow.account_type === 'company'
            ? (tripRow.trading_name?.trim() || tripRow.company_name?.trim() || 'Bago Business')
            : (tripRow.first_name || '').trim().split(/\s+/)[0],
          name: tripRow.account_type === 'company'
            ? (tripRow.trading_name?.trim() || tripRow.company_name?.trim() || 'Bago Business')
            : (tripRow.first_name || '').trim().split(/\s+/)[0],
          rating: parseFloat(tripRow.rating) || 0,
          completedTrips: parseInt(tripRow.completed_trips) || 0,
          image: tripRow.image_url,
        },
      },
    });
  } catch (err) {
    console.error("❌ Public trip lookup error:", err.message);
    res.status(500).json({ success: false, message: "Failed to load trip" });
  }
});

/**
 * Get shipment assessment history
 * GET /api/shipment/history
 */
app.get("/api/shipment/history", isAuthenticated, async (req, res) => {
  // Shipment assessments are computed on-the-fly and not persisted in Postgres
  res.json({ success: true, count: 0, assessments: [] });
});

/**
 * Generate and download shipping label PDF
 * GET /api/shipping/label/:requestId
 */
app.get("/api/shipping/label/:requestId", isAuthenticated, async (req, res) => {
  try {
    const { requestId } = req.params;

    const request = await queryOne(
      `SELECT sr.id, sr.sender_id, sr.traveler_id, sr.tracking_number, sr.status,
              sr.amount, sr.currency, sr.insurance, sr.insurance_cost,
              sr.estimated_departure, sr.estimated_arrival,
              s.first_name as sender_first_name, s.last_name as sender_last_name,
              s.phone as sender_phone,
              t.first_name as traveler_first_name, t.last_name as traveler_last_name,
              pkg.package_weight, pkg.description as package_description,
              pkg.category as package_category, pkg.declared_value as package_declared_value,
              tr.travel_means, tr.departure_date, tr.arrival_date
       FROM public.shipment_requests sr
       LEFT JOIN public.profiles s ON s.id = sr.sender_id
       LEFT JOIN public.profiles t ON t.id = sr.traveler_id
       LEFT JOIN public.packages pkg ON pkg.id = sr.package_id
       LEFT JOIN public.trips tr ON tr.id = sr.trip_id
       WHERE sr.id = $1`,
      [requestId]
    );

    if (!request) {
      return res.status(404).json({ success: false, message: "Request not found" });
    }

    const userId = req.user.id;
    if (request.sender_id !== userId && request.traveler_id !== userId) {
      return res.status(403).json({ success: false, message: "Unauthorized" });
    }

    const shippingData = {
      sender: {
        name: request.sender_first_name ? `${request.sender_first_name} ${request.sender_last_name || ''}`.trim() : 'Sender',
        phone: request.sender_phone || ''
      },
      traveler: {
        name: request.traveler_first_name ? `${request.traveler_first_name} ${request.traveler_last_name || ''}`.trim() : 'Traveler'
      },
      package: {
        weight: request.package_weight,
        description: request.package_description,
        category: request.package_category,
        declaredValue: request.package_declared_value,
      },
      trackingNumber: request.tracking_number || 'BGO-PENDING',
      status: request.status || 'pending',
      estimatedDeparture: request.estimated_departure || request.departure_date,
      estimatedArrival: request.estimated_arrival || request.arrival_date,
      insurance: request.insurance || false,
      insuranceCost: request.insurance_cost || 0,
      amount: request.amount || 0,
      currency: request.currency || 'USD',
      trip: {
        travelMeans: request.travel_means || 'N/A'
      }
    };

    // Generate PDF
    const pdfBuffer = await generateShippingLabelPDF(shippingData);

    // Set headers for PDF download
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="BAGO_Label_${shippingData.trackingNumber}.pdf"`);
    res.setHeader('Content-Length', pdfBuffer.length);

    res.send(pdfBuffer);

  } catch (err) {
    console.error("❌ Shipping label generation error:", err.message);
    res.status(500).json({
      success: false,
      message: "Failed to generate shipping label",
      error: err.message
    });
  }
});


// ────────────────────────────────────────────────────────────────────────────
// Push notification diagnostic (temporary — remove after testing)
// ────────────────────────────────────────────────────────────────────────────
app.get('/api/bago/push-diag/tokens', adminAuthenticated, async (req, res) => {
  try {
    const result = await pgQuery(
      `SELECT id, email, first_name, last_name, array_length(push_tokens, 1) as token_count, push_tokens
       FROM public.profiles
       WHERE push_tokens IS NOT NULL AND array_length(push_tokens, 1) > 0
       ORDER BY updated_at DESC LIMIT 20`
    );
    const users = (result.rows || []).map(r => ({
      id: r.id,
      email: r.email,
      name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
      tokenCount: r.token_count || 0,
      tokens: (r.push_tokens || []).map(t => ({
        len: (t || '').length,
        prefix: (t || '').substring(0, 25) + '...',
        type: /^ExponentPushToken/.test(t) ? 'expo'
            : /^[0-9a-fA-F]{64}$/.test((t || '').trim()) ? 'apns'
            : (t || '').length > 50 ? 'fcm' : 'unknown',
      })),
    }));
    res.json({ success: true, usersWithTokens: users.length, users });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/bago/push-diag/config', adminAuthenticated, async (_req, res) => {
  res.json({
    success: true,
    expectedIOSBundleId: 'com.deracali.boltexponativewind',
    providers: getPushProviderStatus(),
  });
});

app.post('/api/bago/push-diag/test', adminAuthenticated, async (req, res) => {
  try {
    let { userId, email, title, body } = req.body;

    // Allow lookup by email
    if (!userId && email) {
      const user = await queryOne(`SELECT id, push_tokens FROM public.profiles WHERE lower(email) = lower($1)`, [email]);
      if (!user) return res.status(404).json({ error: 'User not found' });
      userId = user.id;
      if (!user.push_tokens?.length) {
        return res.status(200).json({ success: false, userId, tokens: 0, message: 'User has no push tokens stored — token registration may be failing' });
      }
    }

    if (!userId) return res.status(400).json({ error: 'userId or email required' });

    const { sendPushNotification: sendPush } = await import('./services/pushNotificationService.js');
    const results = await sendPush(userId, title || 'Bago Test 🔔', body || 'Push notifications are working!');
    res.json({ success: true, userId, results });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ✅ Explicit 404 handler — MUST be the last route (catches unmatched /api requests)
app.use((req, res, next) => {
  if (req.originalUrl.startsWith('/api')) {
    return res.status(404).json({
      success: false,
      message: 'Route not found',
    });
  }
  next();
});

// Global Express error handler — catches any error thrown inside a route handler
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  console.error('Unhandled route error:', err);
  const status = err.statusCode || err.status || 500;
  res.status(status).json({ success: false, message: err.message || 'An unexpected error occurred.' });
});

// Continuing after an unknown fatal error risks inconsistent process state.
let terminating = false;
function terminateAfterFatal(code) {
  if (terminating) return;
  terminating = true;
  console.error(JSON.stringify({ event: 'fatal_process_error', code }));
  const timer = setTimeout(() => process.exit(1), 5000);
  timer.unref();
  void reportIncident({ source: 'process', code, severity: 'critical',
    summary: 'The API process encountered an unrecoverable error and is restarting.',
    action: 'Inspect server logs and platform restart history; check any in-flight payment outcomes before retrying.' }).finally(() => {
      httpServer.close(() => process.exit(1));
    });
}
process.on('unhandledRejection', () => terminateAfterFatal('unhandled_rejection'));
process.on('uncaughtException', () => terminateAfterFatal('uncaught_exception'));

function gracefulShutdown() {
  const timer = setTimeout(() => process.exit(1), 10000);
  timer.unref();
  httpServer.close(() => process.exit(0));
  io.disconnectSockets(true);
  httpServer.closeIdleConnections?.();
}
process.once('SIGTERM', gracefulShutdown);
process.once('SIGINT', gracefulShutdown);
