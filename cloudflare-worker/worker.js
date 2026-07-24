// ============================================================
// CRM Lead Proxy — Cloudflare Worker
// ============================================================
// SETUP:
//   1. npm install -g wrangler && wrangler login
//   2. cp wrangler.toml.example wrangler.toml  (update name field)
//   3. wrangler secret put CRM_TOKEN
//      wrangler secret put CRM_DOMAIN
//      wrangler secret put RECAPTCHA_SECRET
//   4. wrangler deploy
// ============================================================

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'
]);
const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB

export default {
  async fetch(request, env) {

    const ALLOWED_ORIGIN = env.ALLOWED_ORIGINS || '*';
    const corsHeaders = {
      'Access-Control-Allow-Origin':  ALLOWED_ORIGIN,
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders });
    if (request.method !== 'POST')    return json({ ok: false, message: 'Method not allowed' }, 405, corsHeaders);

    // ── Rate limiting (requires KV namespace bound as RATE_LIMIT_KV) ─
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (env.RATE_LIMIT_KV) {
      const key   = `rl:${ip}`;
      const entry = JSON.parse(await env.RATE_LIMIT_KV.get(key) || '{"count":0,"start":0}');
      const now   = Date.now();
      if (now - entry.start > 3_600_000) { entry.count = 0; entry.start = now; }
      entry.count++;
      await env.RATE_LIMIT_KV.put(key, JSON.stringify(entry), { expirationTtl: 3600 });
      if (entry.count > 5) return json({ ok: false, message: 'Too many requests. Try again later.' }, 429, corsHeaders);
    }

    // ── Parse multipart form ───────────────────────────────
    let formData;
    try {
      formData = await request.formData();
    } catch {
      return json({ ok: false, message: 'Invalid form data.' }, 400, corsHeaders);
    }

    const get = (key) => (formData.get(key) || '').toString().trim();
    const firstName   = get('firstName');
    const lastName    = get('lastName');
    const email       = get('email');
    const companyName = get('companyName');

    if (!firstName || !lastName || !email || !companyName) {
      return json({ ok: false, message: 'firstName, lastName, email and companyName are required.' }, 400, corsHeaders);
    }

    // ── reCAPTCHA v3 validation ────────────────────────────
    // Score threshold: 0.0=bot, 1.0=human. Reject below this value.
    // Recommended: 0.5 | Strict: 0.7 | Lenient: 0.3
    const RECAPTCHA_THRESHOLD = parseFloat(env.RECAPTCHA_THRESHOLD || '0.5');

    const rcToken = get('_recaptchaToken');
    if (!rcToken) {
      return json({ ok: false, message: 'reCAPTCHA token missing.' }, 400, corsHeaders);
    }

    const rcRes  = await fetch('https://www.google.com/recaptcha/api/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `secret=${encodeURIComponent(env.RECAPTCHA_SECRET)}&response=${encodeURIComponent(rcToken)}`,
    });
    const rcData = await rcRes.json();

    if (!rcData.success) {
      return json({ ok: false, message: 'reCAPTCHA verification failed.' }, 400, corsHeaders);
    }
    const score = rcData.score ?? 0;
    if (score < RECAPTCHA_THRESHOLD) {
      console.log(`reCAPTCHA low score [${email}]: ${score} (threshold: ${RECAPTCHA_THRESHOLD})`);
      return json({ ok: false, message: 'Submission blocked. Please try again.' }, 400, corsHeaders);
    }
    console.log(`reCAPTCHA passed [${email}] score: ${score}`);

    // ── File validation ────────────────────────────────────
    const fileEntry = formData.get('attachment');
    let fileBlob = null, fileName = null;
    if (fileEntry instanceof File && fileEntry.size > 0) {
      if (!ALLOWED_MIME_TYPES.has(fileEntry.type)) {
        return json({ ok: false, message: 'Only JPG, PNG, GIF, WEBP or PDF files are allowed.' }, 400, corsHeaders);
      }
      if (fileEntry.size > MAX_FILE_SIZE) {
        return json({ ok: false, message: 'File is too large. Maximum size is 2MB.' }, 400, corsHeaders);
      }
      fileBlob = fileEntry;
      fileName = fileEntry.name;
    }

    const authHeader = `Basic ${btoa(`${env.CRM_TOKEN}:`)}`;

    // ── Step 1: Create lead ────────────────────────────────
    const payload = {
      firstName, lastName,
      title: get('title'),         department: get('department'),
      email,                       description: get('description'),
      phoneMobile: get('phoneMobile'), phone: get('phone'),
      fax: get('fax'),             website: get('website'),
      leadSource: 'Web Form',      status: 'New',
      salesRep: { id: env.SALES_REP_ID || '', name: env.SALES_REP_NAME || '' },
      account:  { id: env.ACCOUNT_ID   || '', name: companyName },
      user:     { id: env.USER_ID      || '' },
      billing:  { street: get('billingStreet'), city: get('billingCity'), state: get('billingState'), postalCode: get('billingZip'), country: get('billingCountry') || 'US' },
      shipping: { street: get('shippingStreet'), city: get('shippingCity'), state: get('shippingState'), postalCode: get('shippingZip'), country: get('shippingCountry') || 'US' },
    };

    const crmRes = await fetch(`https://${env.CRM_DOMAIN}/protected/api/v1/leads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': authHeader },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10000),
    });

    if (!crmRes.ok) {
      const detail = await crmRes.text().catch(() => '');
      console.error(`Lead creation failed [${email}] HTTP ${crmRes.status}: ${detail}`);
      return json({ ok: false, message: 'CRM submission failed.', detail: crmRes.status }, 502, corsHeaders);
    }

    const crmData = await crmRes.json();
    const leadId  = crmData?.data?.id;
    console.log(`Lead created [${email}] — id: ${leadId}`);

    // ── Step 2: Upload attachment ──────────────────────────
    if (fileBlob && leadId) {
      const fd = new FormData();
      fd.append('file', fileBlob, fileName);
      const uploadRes = await fetch(
        `https://${env.CRM_DOMAIN}/protected/api/v1/leads/${leadId}/attachments`,
        { method: 'POST', headers: { 'Authorization': authHeader }, body: fd, signal: AbortSignal.timeout(15000) }
      );
      if (!uploadRes.ok) {
        console.error(`Attachment upload failed for lead ${leadId}: HTTP ${uploadRes.status}`);
        return json({ ok: true, warning: 'Lead created but attachment upload failed.' }, 207, corsHeaders);
      }
      console.log(`Attachment uploaded for lead ${leadId}`);
    }

    return json({ ok: true }, 200, corsHeaders);
  }
};

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
  });
}
