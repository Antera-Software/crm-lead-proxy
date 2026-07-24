<?php
// ============================================================
// CRM Lead Proxy — PHP
// ============================================================
// SETUP:
//   1. Upload this file to your web server
//   2. Fill in CRM_TOKEN, CRM_DOMAIN, RECAPTCHA_SECRET below
//      OR set them as server environment variables
//   3. Point your HTML form's PROXY_URL to this file
// ============================================================

// ── Config ────────────────────────────────────────────────
$CRM_TOKEN  = getenv('CRM_TOKEN')  ?: 'PASTE_YOUR_CRM_TOKEN_HERE';
$CRM_DOMAIN = getenv('CRM_DOMAIN') ?: 'YOUR_CRM_DOMAIN_HERE';

$ALLOWED_ORIGINS = getenv('ALLOWED_ORIGINS') ?: '*';

$SALES_REP_ID   = getenv('SALES_REP_ID')   ?: '';
$SALES_REP_NAME = getenv('SALES_REP_NAME') ?: '';
$ACCOUNT_ID     = getenv('ACCOUNT_ID')     ?: '';
$USER_ID        = getenv('USER_ID')        ?: '';

// reCAPTCHA v3 — required
// Get keys at https://www.google.com/recaptcha/admin (choose v3)
$RECAPTCHA_SECRET = getenv('RECAPTCHA_SECRET') ?: 'PASTE_YOUR_V3_SECRET_KEY_HERE';
// Score threshold: 0.0 = bot, 1.0 = human. Reject below this value.
// Recommended: 0.5 | Strict: 0.7 | Lenient: 0.3
$RECAPTCHA_THRESHOLD = (float)(getenv('RECAPTCHA_THRESHOLD') ?: '0.5');

// Rate limiting
$RATE_LIMIT  = 5;
$RATE_WINDOW = 3600; // seconds

// File upload config
$ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf'];
$MAX_FILE_SIZE      = 2 * 1024 * 1024; // 2MB

// ── CORS headers ──────────────────────────────────────────
header('Content-Type: application/json');
header('Access-Control-Allow-Origin: ' . $ALLOWED_ORIGINS);
header('Access-Control-Allow-Methods: POST, OPTIONS');
header('Access-Control-Allow-Headers: Content-Type');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') { http_response_code(204); exit; }
if ($_SERVER['REQUEST_METHOD'] !== 'POST')    { http_response_code(405); echo json_encode(['ok' => false, 'message' => 'Method not allowed']); exit; }

// ── Rate limiting ─────────────────────────────────────────
session_start();
$now = time();
if (!isset($_SESSION['crm_rate'])) $_SESSION['crm_rate'] = ['count' => 0, 'start' => $now];
if ($now - $_SESSION['crm_rate']['start'] > $RATE_WINDOW) $_SESSION['crm_rate'] = ['count' => 0, 'start' => $now];
$_SESSION['crm_rate']['count']++;
if ($_SESSION['crm_rate']['count'] > $RATE_LIMIT) {
    http_response_code(429);
    echo json_encode(['ok' => false, 'message' => 'Too many requests. Try again later.']);
    exit;
}

// ── Parse input ───────────────────────────────────────────
function sanitize($val) {
    return htmlspecialchars(strip_tags(trim($val ?? '')));
}

$firstName   = sanitize($_POST['firstName']   ?? '');
$lastName    = sanitize($_POST['lastName']    ?? '');
$email       = filter_var($_POST['email'] ?? '', FILTER_VALIDATE_EMAIL);
$companyName = sanitize($_POST['companyName'] ?? '');

if (!$firstName || !$lastName || !$email || !$companyName) {
    http_response_code(400);
    echo json_encode(['ok' => false, 'message' => 'firstName, lastName, email and companyName are required.']);
    exit;
}

// ── reCAPTCHA v3 validation ───────────────────────────────
$rcToken = sanitize($_POST['_recaptchaToken'] ?? '');
if (!$rcToken) {
    http_response_code(400);
    echo json_encode(['ok' => false, 'message' => 'reCAPTCHA token missing.']);
    exit;
}

$rcResponse = file_get_contents(
    'https://www.google.com/recaptcha/api/siteverify?secret='
    . urlencode($RECAPTCHA_SECRET) . '&response=' . urlencode($rcToken)
);
$rcData = json_decode($rcResponse, true);

if (!$rcData || !$rcData['success']) {
    http_response_code(400);
    echo json_encode(['ok' => false, 'message' => 'reCAPTCHA verification failed.']);
    exit;
}

// v3-specific: check score against threshold
$score = (float)($rcData['score'] ?? 0);
if ($score < $RECAPTCHA_THRESHOLD) {
    error_log("reCAPTCHA low score [{$email}]: {$score} (threshold: {$RECAPTCHA_THRESHOLD})");
    http_response_code(400);
    echo json_encode(['ok' => false, 'message' => 'Submission blocked. Please try again.']);
    exit;
}
error_log("reCAPTCHA passed [{$email}] score: {$score}");

// ── File validation ───────────────────────────────────────
$hasFile = isset($_FILES['attachment']) && $_FILES['attachment']['error'] !== UPLOAD_ERR_NO_FILE;

if ($hasFile) {
    $file = $_FILES['attachment'];
    if ($file['error'] !== UPLOAD_ERR_OK) {
        $uploadErrors = [
            UPLOAD_ERR_INI_SIZE   => 'File exceeds server upload limit.',
            UPLOAD_ERR_FORM_SIZE  => 'File is too large.',
            UPLOAD_ERR_PARTIAL    => 'File was only partially uploaded.',
            UPLOAD_ERR_NO_TMP_DIR => 'Missing temp folder on server.',
            UPLOAD_ERR_CANT_WRITE => 'Failed to write file to disk.',
        ];
        http_response_code(400);
        echo json_encode(['ok' => false, 'message' => $uploadErrors[$file['error']] ?? 'File upload error.']);
        exit;
    }
    if ($file['size'] > $MAX_FILE_SIZE) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'message' => 'File is too large. Maximum size is 2MB.']);
        exit;
    }
    $finfo    = new finfo(FILEINFO_MIME_TYPE);
    $mimeType = $finfo->file($file['tmp_name']);
    if (!in_array($mimeType, $ALLOWED_MIME_TYPES)) {
        http_response_code(400);
        echo json_encode(['ok' => false, 'message' => 'Only JPG, PNG, GIF, WEBP or PDF files are allowed.']);
        exit;
    }
}

// ── Build CRM payload ─────────────────────────────────────
$payload = [
    'firstName' => $firstName, 'lastName' => $lastName,
    'title'     => sanitize($_POST['title'] ?? ''),
    'department'=> sanitize($_POST['department'] ?? ''),
    'email'     => $email,
    'description'=> sanitize($_POST['description'] ?? ''),
    'phoneMobile'=> sanitize($_POST['phoneMobile'] ?? ''),
    'phone'     => sanitize($_POST['phone'] ?? ''),
    'fax'       => sanitize($_POST['fax'] ?? ''),
    'website'   => filter_var($_POST['website'] ?? '', FILTER_VALIDATE_URL) ?: '',
    'leadSource'=> 'Web Form', 'status' => 'New',
    'salesRep'  => ['id' => $SALES_REP_ID, 'name' => $SALES_REP_NAME],
    'account'   => ['id' => $ACCOUNT_ID,   'name' => $companyName],
    'user'      => ['id' => $USER_ID],
    'billing'   => ['street' => sanitize($_POST['billingStreet'] ?? ''), 'city' => sanitize($_POST['billingCity'] ?? ''), 'state' => sanitize($_POST['billingState'] ?? ''), 'postalCode' => sanitize($_POST['billingZip'] ?? ''), 'country' => sanitize($_POST['billingCountry'] ?? 'US')],
    'shipping'  => ['street' => sanitize($_POST['shippingStreet'] ?? ''), 'city' => sanitize($_POST['shippingCity'] ?? ''), 'state' => sanitize($_POST['shippingState'] ?? ''), 'postalCode' => sanitize($_POST['shippingZip'] ?? ''), 'country' => sanitize($_POST['shippingCountry'] ?? 'US')],
];

$authToken = base64_encode($CRM_TOKEN . ':');
$jsonBody  = json_encode($payload);

// ── Step 1: Create lead ───────────────────────────────────
$ch = curl_init("https://{$CRM_DOMAIN}/protected/api/v1/leads");
curl_setopt_array($ch, [
    CURLOPT_RETURNTRANSFER => true, CURLOPT_POST => true,
    CURLOPT_POSTFIELDS => $jsonBody, CURLOPT_TIMEOUT => 15,
    CURLOPT_HTTPHEADER => ['Content-Type: application/json', 'Content-Length: ' . strlen($jsonBody), 'Authorization: Basic ' . $authToken],
]);
$response   = curl_exec($ch);
$httpStatus = curl_getinfo($ch, CURLINFO_HTTP_CODE);
$curlError  = curl_error($ch);
curl_close($ch);

if ($curlError) {
    error_log("CRM cURL error [{$email}]: {$curlError}");
    http_response_code(502);
    echo json_encode(['ok' => false, 'message' => 'Could not reach CRM.']);
    exit;
}
if ($httpStatus < 200 || $httpStatus >= 300) {
    error_log("CRM error [{$email}] HTTP {$httpStatus}: {$response}");
    http_response_code(502);
    echo json_encode(['ok' => false, 'message' => 'CRM submission failed.', 'detail' => $httpStatus]);
    exit;
}

$responseData = json_decode($response, true);
$leadId       = $responseData['data']['id'] ?? null;
error_log("Lead created [{$email}] id: {$leadId}");

// ── Step 2: Upload attachment if provided ─────────────────
if ($hasFile && $leadId) {
    $file         = $_FILES['attachment'];
    $boundary     = '----CRMFormBoundary' . uniqid();
    $fileContents = file_get_contents($file['tmp_name']);
    $fileName     = basename($file['name']);
    $mimeType     = (new finfo(FILEINFO_MIME_TYPE))->file($file['tmp_name']);

    $body  = "--{$boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{$fileName}\"\r\nContent-Type: {$mimeType}\r\n\r\n{$fileContents}\r\n--{$boundary}--\r\n";

    $ch = curl_init("https://{$CRM_DOMAIN}/protected/api/v1/leads/{$leadId}/attachments");
    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true, CURLOPT_POST => true,
        CURLOPT_POSTFIELDS => $body, CURLOPT_TIMEOUT => 20,
        CURLOPT_HTTPHEADER => ['Content-Type: multipart/form-data; boundary=' . $boundary, 'Content-Length: ' . strlen($body), 'Authorization: Basic ' . $authToken],
    ]);
    $uploadResponse = curl_exec($ch);
    $uploadStatus   = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    $uploadError    = curl_error($ch);
    curl_close($ch);

    if ($uploadError || $uploadStatus < 200 || $uploadStatus >= 300) {
        error_log("Attachment upload failed for lead {$leadId}: " . ($uploadError ?: $uploadResponse));
        echo json_encode(['ok' => true, 'warning' => 'Lead created but attachment upload failed.']);
        exit;
    }
    error_log("Attachment uploaded for lead {$leadId}");
}

echo json_encode(['ok' => true]);
