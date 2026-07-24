// ============================================================
// config.example.js — Node.js proxy configuration TEMPLATE
// ============================================================
// COPY this file to config.js, then fill in your values:
//     cp config.example.js config.js
// config.js is git-ignored so your token never gets committed.
//
// You can use config.js OR set environment variables in .env
// Environment variables always take priority over this file.
// ============================================================

module.exports = {
  // Your CRM API token (Basic Auth username, no password needed)
  token: 'PASTE_YOUR_CRM_TOKEN_HERE',

  // Your CRM domain — without https://
  // e.g. 'mycompany.anterasoftware.com'
  domain: 'YOUR_CRM_DOMAIN_HERE',

  // reCAPTCHA v3 Secret Key (server-side key — never expose this)
  // Get your keys at https://www.google.com/recaptcha/admin
  recaptchaSecret: 'PASTE_YOUR_V3_SECRET_KEY_HERE',

  // Score threshold: 0.0 = bot, 1.0 = human. Reject below this value.
  // Recommended: 0.5 | Strict: 0.7 | Lenient: 0.3
  recaptchaThreshold: 0.5,

  // Comma-separated allowed origins, or '*' for all
  // e.g. 'https://myclientsite.com,https://www.myclientsite.com'
  allowedOrigins: '*',

  // Fixed CRM record IDs — update to match your account
  salesRepId:   '',
  salesRepName: '',
  accountId:    '',
  accountName:  '',
  userId:       '',
};
