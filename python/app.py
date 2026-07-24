# ============================================================
# CRM Lead Proxy — Python / Flask
# ============================================================
# SETUP:
#   1. pip install -r requirements.txt
#   2. cp .env.example .env  →  fill in CRM_TOKEN, CRM_DOMAIN,
#      RECAPTCHA_SECRET
#   3. python app.py  |  production: gunicorn app:app
# ============================================================

import os, base64, time, logging
from flask import Flask, request, jsonify
from flask_cors import CORS
import requests
from dotenv import load_dotenv

load_dotenv()

app = Flask(__name__)
logging.basicConfig(level=logging.INFO)

# ── Config ─────────────────────────────────────────────────
config = {
    'token':               os.getenv('CRM_TOKEN',           'PASTE_YOUR_CRM_TOKEN_HERE'),
    'domain':              os.getenv('CRM_DOMAIN',          'YOUR_CRM_DOMAIN_HERE'),
    'allowed_origins':     os.getenv('ALLOWED_ORIGINS',     '*'),
    'sales_rep_id':        os.getenv('SALES_REP_ID',        ''),
    'sales_rep_name':      os.getenv('SALES_REP_NAME',      ''),
    'account_id':          os.getenv('ACCOUNT_ID',          ''),
    'user_id':             os.getenv('USER_ID',             ''),
    # reCAPTCHA v3 — required
    # Get keys at https://www.google.com/recaptcha/admin (choose v3)
    'recaptcha_secret':    os.getenv('RECAPTCHA_SECRET',    'PASTE_YOUR_V3_SECRET_KEY_HERE'),
    # Score threshold: 0.0=bot, 1.0=human. Reject below this value.
    # Recommended: 0.5 | Strict: 0.7 | Lenient: 0.3
    'recaptcha_threshold': float(os.getenv('RECAPTCHA_THRESHOLD', '0.5')),
}

ALLOWED_MIME_TYPES = {'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'}
MAX_FILE_SIZE      = 2 * 1024 * 1024  # 2MB

if config['token'] == 'PASTE_YOUR_CRM_TOKEN_HERE' or config['domain'] == 'YOUR_CRM_DOMAIN_HERE':
    app.logger.warning('⚠️  CRM_TOKEN or CRM_DOMAIN not configured.')
if config['recaptcha_secret'] == 'PASTE_YOUR_V3_SECRET_KEY_HERE':
    app.logger.warning('⚠️  RECAPTCHA_SECRET not configured. All submissions will be rejected.')

# ── CORS ───────────────────────────────────────────────────
origins = config['allowed_origins'].split(',') if config['allowed_origins'] != '*' else '*'
CORS(app, resources={r'/submit-lead': {'origins': origins}}, methods=['POST', 'OPTIONS'])

# ── Rate limiting ──────────────────────────────────────────
RATE_LIMIT  = 5
RATE_WINDOW = 3600
_rate_map   = {}

def is_rate_limited(ip):
    now   = time.time()
    entry = _rate_map.get(ip, {'count': 0, 'start': now})
    if now - entry['start'] > RATE_WINDOW:
        _rate_map[ip] = {'count': 1, 'start': now}
        return False
    entry['count'] += 1
    _rate_map[ip] = entry
    return entry['count'] > RATE_LIMIT

# ── Build CRM payload ──────────────────────────────────────
def build_payload(form):
    def s(key): return str(form.get(key, '') or '').strip()
    return {
        'firstName': s('firstName'), 'lastName': s('lastName'),
        'title': s('title'),         'department': s('department'),
        'email': s('email'),         'description': s('description'),
        'phoneMobile': s('phoneMobile'), 'phone': s('phone'),
        'fax': s('fax'),             'website': s('website'),
        'leadSource': 'Web Form',    'status': 'New',
        'salesRep': {'id': config['sales_rep_id'],  'name': config['sales_rep_name']},
        'account':  {'id': config['account_id'],    'name': s('companyName')},
        'user':     {'id': config['user_id']},
        'billing':  {'street': s('billingStreet'), 'city': s('billingCity'), 'state': s('billingState'), 'postalCode': s('billingZip'), 'country': s('billingCountry') or 'US'},
        'shipping': {'street': s('shippingStreet'), 'city': s('shippingCity'), 'state': s('shippingState'), 'postalCode': s('shippingZip'), 'country': s('shippingCountry') or 'US'},
    }

# ── Route ──────────────────────────────────────────────────
@app.route('/submit-lead', methods=['POST'])
def submit_lead():
    ip = request.headers.get('X-Forwarded-For', request.remote_addr)
    if is_rate_limited(ip):
        return jsonify({'ok': False, 'message': 'Too many requests. Try again later.'}), 429

    form = request.form
    if not form.get('firstName') or not form.get('lastName') or not form.get('email') or not form.get('companyName'):
        return jsonify({'ok': False, 'message': 'firstName, lastName, email and companyName are required.'}), 400

    # ── reCAPTCHA v3 validation ────────────────────────────
    rc_token = form.get('_recaptchaToken', '')
    if not rc_token:
        return jsonify({'ok': False, 'message': 'reCAPTCHA token missing.'}), 400
    try:
        rc_res  = requests.post(
            'https://www.google.com/recaptcha/api/siteverify',
            data={'secret': config['recaptcha_secret'], 'response': rc_token},
            timeout=5,
        )
        rc_data = rc_res.json()
        if not rc_data.get('success'):
            return jsonify({'ok': False, 'message': 'reCAPTCHA verification failed.'}), 400
        score = float(rc_data.get('score', 0))
        if score < config['recaptcha_threshold']:
            app.logger.warning(f"reCAPTCHA low score [{form.get('email')}]: {score} (threshold: {config['recaptcha_threshold']})")
            return jsonify({'ok': False, 'message': 'Submission blocked. Please try again.'}), 400
        app.logger.info(f"reCAPTCHA passed [{form.get('email')}] score: {score}")
    except requests.exceptions.RequestException:
        return jsonify({'ok': False, 'message': 'reCAPTCHA check failed. Please try again.'}), 502

    # ── File validation ────────────────────────────────────
    uploaded_file = request.files.get('attachment')
    if uploaded_file and uploaded_file.filename:
        if uploaded_file.mimetype not in ALLOWED_MIME_TYPES:
            return jsonify({'ok': False, 'message': 'Only JPG, PNG, GIF, WEBP or PDF files are allowed.'}), 400
        file_bytes = uploaded_file.read()
        if len(file_bytes) > MAX_FILE_SIZE:
            return jsonify({'ok': False, 'message': 'File is too large. Maximum size is 2MB.'}), 400
        uploaded_file.seek(0)
    else:
        uploaded_file = None

    email   = form.get('email', '')
    auth    = base64.b64encode(f"{config['token']}:".encode()).decode()
    headers = {'Authorization': f'Basic {auth}'}

    # ── Step 1: Create lead ────────────────────────────────
    try:
        crm_res = requests.post(
            f"https://{config['domain']}/protected/api/v1/leads",
            json=build_payload(form),
            headers={**headers, 'Content-Type': 'application/json'},
            timeout=10,
        )
        crm_res.raise_for_status()
        lead_id = crm_res.json().get('data', {}).get('id')
        app.logger.info(f'✅  Lead created [{email}] — id: {lead_id}')
    except requests.exceptions.HTTPError as e:
        return jsonify({'ok': False, 'message': 'CRM submission failed.', 'detail': e.response.status_code}), 502
    except requests.exceptions.RequestException:
        return jsonify({'ok': False, 'message': 'Could not reach CRM.'}), 502

    # ── Step 2: Upload attachment ──────────────────────────
    if uploaded_file and lead_id:
        try:
            upload_res = requests.post(
                f"https://{config['domain']}/protected/api/v1/leads/{lead_id}/attachments",
                files={'file': (uploaded_file.filename, uploaded_file.stream, uploaded_file.mimetype)},
                headers=headers, timeout=15,
            )
            upload_res.raise_for_status()
            app.logger.info(f'📎  Attachment uploaded for lead {lead_id}')
        except requests.exceptions.RequestException as e:
            app.logger.error(f'⚠️  Attachment upload failed for lead {lead_id}: {e}')
            return jsonify({'ok': True, 'warning': 'Lead created but attachment upload failed.'}), 207

    return jsonify({'ok': True})


if __name__ == '__main__':
    # For local runs. In production use Gunicorn behind your web server.
    app.run(debug=False)
