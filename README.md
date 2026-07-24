# CRM Lead Proxy

Built by [Antera Software](https://anterasoftware.com)

This package lets you embed a lead capture form on any website and securely post submissions to your CRM — without ever exposing your API token in the browser. Pick the proxy that matches your server stack, drop in your credentials, and you're done.

## What's included

```
crm-proxy-package/
    shared/lead-form.html         the embeddable form (works with any proxy)
    nodejs/                       Express proxy (Node 16+)
    php/                          single-file proxy (PHP 7.4+)
    python/                       Flask proxy (Python 3.8+)
    cloudflare-worker/            serverless option, no hosting needed
```

## Picking a proxy

Use Node.js or Python if you have a VPS or dedicated server. Use the PHP file if you're on shared hosting — just upload it and you're done. Use the Cloudflare Worker if you have no server at all; the free tier covers 100k requests per day.

---

## Setup

### Node.js

```bash
cd nodejs
npm install
cp .env.example .env
```

Open `.env` and fill in `CRM_TOKEN`, `CRM_DOMAIN` and `RECAPTCHA_SECRET`, then:

```bash
node server.js
```

The proxy runs behind your website's web server (e.g. Nginx or Apache), so your form talks to it through a normal URL with no port — see the `PROXY_URL` below.

If you prefer not to use `.env`, copy `config.example.js` to `config.js` and fill in the values directly:

```bash
cp config.example.js config.js
```

`config.js` is already listed in `.gitignore`, so your secrets never get committed.

For production, run it under PM2 so it stays up:

```bash
npm install -g pm2
pm2 start server.js --name crm-proxy
```

Then in `shared/lead-form.html` update this line:

```javascript
const PROXY_URL = 'https://yourdomain.com/proxy/submit-lead';
```

### PHP

Requires PHP 7.4+ with cURL (enabled by default on virtually all hosts).

Open `php/submit.php` and fill in `CRM_TOKEN`, `CRM_DOMAIN` and `RECAPTCHA_SECRET` at the top of the file. Upload it to your server — something like `https://yourdomain.com/proxy/submit.php` works fine.

Then in `shared/lead-form.html`:

```javascript
const PROXY_URL = 'https://yourdomain.com/proxy/submit.php';
```

If your host supports server environment variables you can set the values there instead of editing the file directly.

### Python

```bash
cd python
python -m venv venv
source venv/bin/activate       # on Windows: venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env
```

Fill in `CRM_TOKEN`, `CRM_DOMAIN` and `RECAPTCHA_SECRET` in `.env`, then:

```bash
python app.py
```

For production use Gunicorn behind your web server:

```bash
gunicorn app:app --workers 2
```

Then in `shared/lead-form.html`:

```javascript
const PROXY_URL = 'https://yourdomain.com/proxy/submit-lead';
```

### Cloudflare Worker

You'll need Node.js installed for the Wrangler CLI, plus a free Cloudflare account.

```bash
npm install -g wrangler
wrangler login

cd cloudflare-worker
cp wrangler.toml.example wrangler.toml
```

Open `wrangler.toml` and update the `name` field. Then set your secrets via the CLI — never paste them into the toml file:

```bash
wrangler secret put CRM_TOKEN
wrangler secret put CRM_DOMAIN
wrangler secret put RECAPTCHA_SECRET
wrangler deploy
```

Wrangler will print your Worker URL after deploying. Copy it and update `shared/lead-form.html`:

```javascript
const PROXY_URL = 'https://crm-lead-proxy.YOUR-SUBDOMAIN.workers.dev/submit-lead';
```

---

## reCAPTCHA v3

reCAPTCHA v3 is required — the form will not submit without it. Unlike v2 there is no checkbox; it runs invisibly in the background and returns a score from 0.0 (likely a bot) to 1.0 (likely human). Submissions scoring below the threshold are rejected before anything is sent to the CRM.

**Step 1 — Get your keys** at https://www.google.com/recaptcha/admin. Click "+", choose reCAPTCHA v3, and add your domain. Also add `localhost` if you're testing locally.

**Step 2 — Set the site key in the form** (`shared/lead-form.html`):
```javascript
const RECAPTCHA_SITE_KEY = 'your_v3_site_key_here';
```

**Step 3 — Set the secret key in your proxy:**

| Proxy | Where to set |
|---|---|
| Node.js | `RECAPTCHA_SECRET` in `.env` or `recaptchaSecret` in `config.js` |
| PHP | `RECAPTCHA_SECRET` env var or `$RECAPTCHA_SECRET` at top of `submit.php` |
| Python | `RECAPTCHA_SECRET` in `.env` |
| Cloudflare | `wrangler secret put RECAPTCHA_SECRET` |

**Adjusting the score threshold** — the default is 0.5. If you're getting too many false positives (real users blocked) lower it to 0.3. If bots are getting through, raise it to 0.7. Set `RECAPTCHA_THRESHOLD` in your proxy's env file or config.

---

## Storing your token

The recommended approach is environment variables — set `CRM_TOKEN` in your `.env` file or your server's environment and none of your credentials ever touch the codebase. If that feels like overkill for a simple setup, editing the config file directly is fine too, as long as that file stays out of git.

For Node.js that's `config.js`, for PHP it's the top of `submit.php`. The repo already ships a `.gitignore` that excludes `config.js`, `.env` and `wrangler.toml`, so your secrets stay out of git — but double-check `git status` before your first commit just to be safe.

---

## Other config worth knowing

**CORS** — by default all origins are allowed. To lock it down to your client's domain, set `ALLOWED_ORIGINS=https://myclientsite.com` in your env or config. This stops other sites from using your proxy endpoint.

**CRM record IDs** — each proxy has fields for `salesRepId`, `accountId`, and `userId`. These are blank by default. Look for the comment `Fixed CRM record IDs` in whichever file you're using and fill them in to match your CRM account.

**Rate limiting** — all proxies limit to 5 submissions per IP per hour out of the box. Adjust `RATE_LIMIT` and `RATE_WINDOW` in the proxy file if you need different thresholds.

---

## File uploads

The form has an optional file attachment field that accepts images (JPG, PNG, GIF, WEBP) and PDFs up to 2MB. Validation runs in two places — the browser rejects bad files immediately before submission, and the proxy re-validates server-side before forwarding anything to the CRM.

When a file is attached, the proxy does two sequential calls to your CRM API: first creates the lead and gets back the lead ID from `data.id`, then posts the file to the attachment endpoint. If the lead is created successfully but the file upload fails, the proxy returns HTTP 207 with `{ ok: true, warning: "..." }` so the form still shows success to the user (the lead isn't lost).

The assumed attachment endpoint is:

```
POST /protected/api/v1/leads/{id}/attachments
Content-Type: multipart/form-data
field name: file
```

If your endpoint uses a different URL pattern or field name, search for `attachments` in the proxy file and update accordingly.

---

## Troubleshooting

If submissions aren't going through, the most common causes are: the CRM token has expired or was copied incorrectly, the CRM domain was set with `https://` included (it shouldn't be), the reCAPTCHA secret key is for v2 instead of v3, the `ALLOWED_ORIGINS` setting doesn't match the domain the form is served from, or the server can't make outbound HTTPS requests (some hosts block this by default).

---

*© Antera Software — https://anterasoftware.com*
