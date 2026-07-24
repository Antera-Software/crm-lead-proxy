// ============================================================
// CRM Lead Proxy — Node.js / Express
// ============================================================
// SETUP:
//   1. npm install
//   2. cp .env.example .env  →  fill in CRM_TOKEN, CRM_DOMAIN,
//      RECAPTCHA_SECRET
//      OR edit config.js directly (keep out of git!)
//   3. node server.js
// ============================================================

const express  = require('express');
const cors     = require('cors');
const axios    = require('axios');
const multer   = require('multer');
const FormData = require('form-data');
require('dotenv').config();

const app = express();

// ── Config ────────────────────────────────────────────────
let config = {};
try { config = require('./config.js'); } catch {}

const CRM_TOKEN        = process.env.CRM_TOKEN        || config.token        || '';
const CRM_DOMAIN       = process.env.CRM_DOMAIN       || config.domain       || '';
const RECAPTCHA_SECRET = process.env.RECAPTCHA_SECRET || config.recaptchaSecret || '';
// Score threshold: 0.0 = bot, 1.0 = human. Reject below this value.
// Recommended: 0.5 | Strict: 0.7 | Lenient: 0.3
const RECAPTCHA_THRESHOLD = parseFloat(process.env.RECAPTCHA_THRESHOLD || config.recaptchaThreshold || '0.5');
const ALLOWED_ORIGINS     = (process.env.ALLOWED_ORIGINS || config.allowedOrigins || '*').split(',');

const ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'];
const MAX_FILE_SIZE      = 2 * 1024 * 1024; // 2MB

if (!CRM_TOKEN || !CRM_DOMAIN) {
  console.error('❌  Missing CRM_TOKEN or CRM_DOMAIN. Set them in .env or config.js');
  process.exit(1);
}
if (!RECAPTCHA_SECRET) {
  console.error('❌  Missing RECAPTCHA_SECRET. reCAPTCHA v3 is required.');
  process.exit(1);
}

// ── CORS ──────────────────────────────────────────────────
app.use(cors({
  origin: ALLOWED_ORIGINS.includes('*') ? '*' : ALLOWED_ORIGINS,
  methods: ['POST', 'OPTIONS'],
}));

// ── Multer: parse multipart/form-data ─────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    ALLOWED_MIME_TYPES.includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error('Only JPG, PNG, GIF, WEBP or PDF files are allowed.'));
  },
});

// ── Rate limiting (simple in-memory, per IP) ──────────────
const rateMap   = new Map();
const RATE_LIMIT  = 5;
const RATE_WINDOW = 60 * 60 * 1000; // 1 hour

function isRateLimited(ip) {
  const now   = Date.now();
  const entry = rateMap.get(ip) || { count: 0, start: now };
  if (now - entry.start > RATE_WINDOW) { rateMap.set(ip, { count: 1, start: now }); return false; }
  entry.count++;
  rateMap.set(ip, entry);
  return entry.count > RATE_LIMIT;
}

// ── Helper: build CRM lead payload ────────────────────────
function buildPayload(body) {
  return {
    firstName: body.firstName || '', lastName: body.lastName || '',
    title: body.title || '',         department: body.department || '',
    email: body.email || '',         description: body.description || '',
    phoneMobile: body.phoneMobile || '', phone: body.phone || '',
    fax: body.fax || '',             website: body.website || '',
    leadSource: 'Web Form',          status: 'New',
    salesRep: { id: config.salesRepId || process.env.SALES_REP_ID || '', name: config.salesRepName || process.env.SALES_REP_NAME || '' },
    account:  { id: config.accountId  || process.env.ACCOUNT_ID  || '', name: body.companyName || '' },
    user:     { id: config.userId     || process.env.USER_ID     || '' },
    billing:  { street: body.billingStreet || '', city: body.billingCity || '', state: body.billingState || '', postalCode: body.billingZip || '', country: body.billingCountry || 'US' },
    shipping: { street: body.shippingStreet || '', city: body.shippingCity || '', state: body.shippingState || '', postalCode: body.shippingZip || '', country: body.shippingCountry || 'US' },
  };
}

// ── Route ─────────────────────────────────────────────────
app.post('/submit-lead', upload.single('attachment'), async (req, res) => {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;

  if (isRateLimited(ip)) {
    return res.status(429).json({ ok: false, message: 'Too many requests. Try again later.' });
  }

  const { firstName, lastName, email, companyName } = req.body;
  if (!firstName || !lastName || !email || !companyName) {
    return res.status(400).json({ ok: false, message: 'firstName, lastName, email and companyName are required.' });
  }

  // ── reCAPTCHA v3 validation ────────────────────────────
  const rcToken = req.body._recaptchaToken;
  if (!rcToken) {
    return res.status(400).json({ ok: false, message: 'reCAPTCHA token missing.' });
  }
  try {
    const verify = await axios.post(
      'https://www.google.com/recaptcha/api/siteverify',
      null,
      { params: { secret: RECAPTCHA_SECRET, response: rcToken } }
    );
    const { success, score, action } = verify.data;
    if (!success) {
      return res.status(400).json({ ok: false, message: 'reCAPTCHA verification failed.' });
    }
    if (score < RECAPTCHA_THRESHOLD) {
      console.warn(`⚠️  reCAPTCHA low score [${email}]: ${score} (threshold: ${RECAPTCHA_THRESHOLD})`);
      return res.status(400).json({ ok: false, message: 'Submission blocked. Please try again.' });
    }
    console.log(`✅  reCAPTCHA passed [${email}] score: ${score} action: ${action}`);
  } catch {
    return res.status(502).json({ ok: false, message: 'reCAPTCHA check failed. Please try again.' });
  }

  const authHeader = 'Basic ' + Buffer.from(CRM_TOKEN + ':').toString('base64');

  // ── Step 1: Create lead ────────────────────────────────
  let leadId;
  try {
    const crmRes = await axios.post(
      `https://${CRM_DOMAIN}/protected/api/v1/leads`,
      buildPayload(req.body),
      { headers: { 'Content-Type': 'application/json', 'Authorization': authHeader }, timeout: 10000 }
    );
    leadId = crmRes.data?.data?.id;
    console.log(`✅  Lead created [${email}] — id: ${leadId}`);
  } catch (err) {
    console.error(`❌  Lead creation failed [${email}]:`, err.response?.data || err.message);
    return res.status(502).json({ ok: false, message: 'CRM submission failed.', detail: err.response?.status || 500 });
  }

  // ── Step 2: Upload attachment if provided ─────────────
  if (req.file && leadId) {
    try {
      const fd = new FormData();
      fd.append('file', req.file.buffer, { filename: req.file.originalname, contentType: req.file.mimetype });
      await axios.post(
        `https://${CRM_DOMAIN}/protected/api/v1/leads/${leadId}/attachments`,
        fd,
        { headers: { ...fd.getHeaders(), 'Authorization': authHeader }, timeout: 15000 }
      );
      console.log(`📎  Attachment uploaded for lead ${leadId}`);
    } catch (err) {
      console.error(`⚠️  Attachment upload failed for lead ${leadId}:`, err.response?.data || err.message);
      return res.status(207).json({ ok: true, warning: 'Lead created but attachment upload failed.' });
    }
  }

  res.json({ ok: true });
});

// Multer error handler
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(400).json({ ok: false, message: 'File is too large. Maximum size is 2MB.' });
  if (err.message) return res.status(400).json({ ok: false, message: err.message });
  next(err);
});

// Binds to the PORT provided by your host/process manager; falls back to 3000 for local runs.
app.listen(process.env.PORT || 3000, () => console.log('🚀  CRM Proxy is running'));
