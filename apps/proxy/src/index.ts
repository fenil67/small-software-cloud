import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { loadConfig } from './config';
import { SessionStore } from './session';
import { AccessCache } from './access';
import { log as proxyLog, logError } from './logger';

// ── Config ────────────────────────────────────────────────────────────────────

const config = loadConfig();
const sessions = new SessionStore(config.SESSION_TTL_SECONDS);
const access = new AccessCache(
  config.ACCESS_CACHE_SECONDS,
  config.API_URL,
  config.PROXY_TOKEN,
);

// ── Hop-by-hop headers ────────────────────────────────────────────────────────

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Returns the set of header names that must NOT be forwarded end-to-end.
 * Includes the static hop-by-hop set plus any extra names listed in the
 * Connection header value (HTTP/1.1 §14.10).
 */
function hopByHopSet(headers: http.IncomingHttpHeaders): Set<string> {
  const result = new Set(HOP_BY_HOP);
  const conn = headers.connection;
  if (conn) {
    const val = Array.isArray(conn) ? conn.join(',') : conn;
    for (const name of val.split(',')) {
      const trimmed = name.trim().toLowerCase();
      if (trimmed) result.add(trimmed);
    }
  }
  return result;
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function parseCookies(header: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!header) return map;
  for (const pair of header.split(';')) {
    const idx = pair.indexOf('=');
    if (idx < 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key) map.set(key, val);
  }
  return map;
}

/** Serialise a cookie Map back to a Cookie header value. */
function serializeCookies(map: Map<string, string>): string {
  return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

/**
 * Validate a return-path from the query string.
 * Accepts only paths that start with exactly one "/", have no backslashes,
 * no control chars, and are under 2048 chars. Anything else becomes "/".
 */
function safeReturnPath(raw: string | null): string {
  if (!raw || raw.length > 2048) return '/';
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return '/';
  }
  if (!decoded.startsWith('/')) return '/';
  if (decoded.startsWith('//') || decoded.startsWith('/\\')) return '/';
  if (decoded.includes('\\')) return '/';
  for (let i = 0; i < decoded.length; i++) {
    if (decoded.charCodeAt(i) < 32) return '/';
  }
  return raw; // return original URL-encoded value for Location header
}

/** Extract the pathname portion (before ?) from a raw URL string. */
function getPathname(rawUrl: string): string {
  const q = rawUrl.indexOf('?');
  return q >= 0 ? rawUrl.slice(0, q) : rawUrl;
}

/** Extract query string from a raw URL string (without leading ?). */
function getSearch(rawUrl: string): string {
  const q = rawUrl.indexOf('?');
  return q >= 0 ? rawUrl.slice(q) : '';
}

/** Make an outbound JSON POST to the SSC API (exchange endpoint). */
function apiPost(
  urlStr: string,
  token: string,
  body: object,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const lib = url.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const req = lib.request(
      {
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? '443' : '80'),
        path: url.pathname + url.search,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c: Buffer) => { data += c.toString(); });
        res.on('end', () => {
          let parsed: unknown;
          try { parsed = JSON.parse(data); } catch { parsed = null; }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('exchange timeout')));
    req.write(payload);
    req.end();
  });
}

/** Expire the session cookie immediately. */
const EXPIRED_COOKIE =
  `__ssc_session=; Path=/; HttpOnly; Secure; SameSite=Lax; ` +
  `Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;

/** Expire the CSRF state cookie immediately. */
const EXPIRED_STATE_COOKIE =
  `__ssc_state=; Path=/__ssc/; HttpOnly; Secure; SameSite=Lax; ` +
  `Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;

/** Expire the verify CSRF cookie immediately. */
const EXPIRED_VERIFY_CSRF_COOKIE =
  `__ssc_verify_csrf=; Path=/__ssc/; HttpOnly; Secure; SameSite=Strict; ` +
  `Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;

/** Generate a cryptographically random nonce for use in CSP headers. */
export function generateNonce(): string {
  return randomBytes(16).toString('base64');
}

function proxyHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'X-SSC-Proxy': '1', ...extra };
}

/**
 * Send an HTML response.
 * When a nonce is provided the response includes security headers and a
 * Content-Security-Policy that only allows styles/scripts with that nonce.
 * The bare-HTML error pages (no <style>/<script>) do NOT need a nonce.
 */
function sendHtml(
  res: http.ServerResponse,
  status: number,
  body: string,
  extra: Record<string, string | string[]> = {},
  nonce?: string,
): void {
  const baseHeaders: Record<string, string> = {
    'Content-Type': 'text/html; charset=utf-8',
  };
  if (nonce) {
    baseHeaders['X-Frame-Options'] = 'DENY';
    baseHeaders['X-Content-Type-Options'] = 'nosniff';
    baseHeaders['Referrer-Policy'] = 'no-referrer';
    baseHeaders['Content-Security-Policy'] =
      `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none';`;
  }
  const headers = proxyHeaders(baseHeaders);
  res.writeHead(status, { ...headers, ...extra });
  res.end(body);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: object,
  extra: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  const headers = proxyHeaders({
    'Content-Type': 'application/json',
    ...extra,
  });
  res.writeHead(status, headers);
  res.end(payload);
}

function send302(
  res: http.ServerResponse,
  location: string,
  extra: Record<string, string | string[]> = {},
): void {
  res.writeHead(302, { ...proxyHeaders({ Location: location }), ...extra });
  res.end();
}

// ── HTML utilities ────────────────────────────────────────────────────────────

function escHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function maskEmail(email: string): string {
  const at = email.indexOf('@');
  if (at < 0) return email;
  const local = email.slice(0, at);
  const domain = email.slice(at);
  if (local.length <= 1) return email;
  return local[0] + '***' + domain;
}

/** Read the request body as a UTF-8 string (URL-encoded forms are small). */
function readBodyAsText(req: http.IncomingMessage, maxBytes = 65536): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Render the login page (GET /__ssc/login). */
function renderLoginPage(
  returnVal: string,
  stateVal: string,
  opts?: { noticeMsg?: string; email?: string },
  nonce?: string,
): string {
  const eReturn = escHtml(returnVal);
  const eState = escHtml(stateVal);
  // Build the Utir SSO URL — same params as the old handleUnauth redirect
  const utirUrl =
    `${config.LOGIN_URL}?app=${encodeURIComponent(config.APP_ID)}` +
    `&return=${encodeURIComponent(returnVal)}&state=${encodeURIComponent(stateVal)}`;
  const eUtirUrl = escHtml(utirUrl);
  const eEmail = opts?.email ? escHtml(opts.email) : '';
  const nonceAttr = nonce ? ` nonce="${escHtml(nonce)}"` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Sign in to access this app</title>
  <style${nonceAttr}>
    body{margin:0;padding:40px 16px;background:#f5f5f5;font-family:system-ui,-apple-system,sans-serif;color:#111}
    .card{max-width:400px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:32px}
    h1{font-size:18px;font-weight:600;margin:0 0 16px}
    .btn{display:block;width:100%;padding:10px 16px;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;text-align:center;text-decoration:none;box-sizing:border-box;line-height:1.5}
    .btn-primary{background:#0d0d0d;color:#fff}
    .btn-outline{background:#fff;color:#0d0d0d;border:1px solid #d4d4d4;margin-top:8px}
    .sep{text-align:center;color:#aaa;font-size:13px;margin:16px 0}
    input[type=email]{width:100%;padding:9px 12px;border:1px solid #d4d4d4;border-radius:8px;font-size:14px;box-sizing:border-box;margin-bottom:8px;outline:none}
    input[type=email]:focus{border-color:#0d0d0d}
    .msg-notice{margin:0 0 20px;padding:10px 12px;background:#f9f9f9;border:1px solid #e0e0e0;border-radius:8px;font-size:13px;color:#555}
  </style>
</head>
<body>
<div class="card">
  <h1>Sign in to access this app</h1>
  ${opts?.noticeMsg ? `<div class="msg-notice">${escHtml(opts.noticeMsg)}</div>` : ''}
  <a href="${eUtirUrl}" class="btn btn-primary">Sign in with Utir account</a>
  <div class="sep">or</div>
  <form method="POST" action="/__ssc/login">
    <input type="hidden" name="return" value="${eReturn}">
    <input type="hidden" name="state" value="${eState}">
    <input type="email" name="email" placeholder="your@email.com" required autocomplete="email"${eEmail ? ` value="${eEmail}"` : ''}>
    <button type="submit" class="btn btn-outline">Get a sign-in code</button>
  </form>
</div>
</body>
</html>`;
}

/** Render the verify page (shown after a code is sent). */
function renderVerifyPage(
  email: string,
  returnVal: string,
  csrfToken: string,
  opts?: { errorMsg?: string; successMsg?: string; countdownSecs?: number },
  nonce?: string,
): string {
  const eEmail = escHtml(email);
  const eReturn = escHtml(returnVal);
  const eCsrf = escHtml(csrfToken);
  const nonceAttr = nonce ? ` nonce="${escHtml(nonce)}"` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Enter your sign-in code</title>
  <style${nonceAttr}>
    body{margin:0;padding:40px 16px;background:#f5f5f5;font-family:system-ui,-apple-system,sans-serif;color:#111}
    .card{max-width:400px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:32px}
    h1{font-size:18px;font-weight:600;margin:0 0 8px}
    p{font-size:14px;color:#555;margin:0 0 20px}
    .btn{display:block;width:100%;padding:10px 16px;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;text-align:center;box-sizing:border-box}
    .btn-primary{background:#0d0d0d;color:#fff}
    .btn-outline{background:#fff;color:#0d0d0d;border:1px solid #d4d4d4;margin-top:8px}
    input[type=text]{width:100%;padding:9px 12px;border:1px solid #d4d4d4;border-radius:8px;font-size:24px;font-weight:600;letter-spacing:0.2em;text-align:center;box-sizing:border-box;margin-bottom:8px;outline:none;font-family:ui-monospace,monospace}
    input[type=text]:focus{border-color:#0d0d0d}
    .msg-error{margin:12px 0 4px;padding:10px 12px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;font-size:13px;color:#991b1b}
    .msg-success{margin:12px 0 4px;padding:10px 12px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;font-size:13px;color:#166534}
    .msg-hint{font-size:13px;margin:8px 0 0;color:#555}
    .msg-hint a{color:#0d0d0d}
    .resend-form{margin-top:16px}
    .resend-hint-hidden{display:none}
  </style>
</head>
<body>
<div class="card">
  <h1>Check your email</h1>
  <p>If <strong>${eEmail}</strong> has been invited to <strong>${escHtml(config.APP_DISPLAY_NAME || 'this app')}</strong>, we've sent a 6-digit code. No email after a minute? You may not be invited yet — ask the app's owner to share it with you.</p>
  <form method="POST" action="/__ssc/verify">
    <input type="hidden" name="return" value="${eReturn}">
    <input type="hidden" name="email" value="${eEmail}">
    <input type="hidden" name="csrf" value="${eCsrf}">
    <input type="text" name="code" inputmode="numeric" maxlength="6" placeholder="000000" autocomplete="one-time-code">
    <button type="submit" class="btn btn-primary">Sign in</button>
  </form>
  ${opts?.successMsg ? `<div class="msg-success">${escHtml(opts.successMsg)}</div>` : ''}
  ${opts?.errorMsg ? `<div class="msg-error">${escHtml(opts.errorMsg)}</div>` : ''}
  <form method="POST" action="/__ssc/resend" class="resend-form">
    <input type="hidden" name="email" value="${eEmail}">
    <input type="hidden" name="return" value="${eReturn}">
    <input type="hidden" name="csrf" value="${eCsrf}">
    <button type="submit" id="resend-btn" class="btn btn-outline">Send a new code</button>
  </form>
  <p id="resend-hint" class="msg-hint resend-hint-hidden">Wait <span id="resend-countdown">30</span>s before requesting another code.</p>
  ${(opts?.countdownSecs ?? 0) > 0 ? `<script${nonceAttr}>
(function(){
  var secs=${opts!.countdownSecs!};
  var btn=document.getElementById('resend-btn');
  var hint=document.getElementById('resend-hint');
  var cd=document.getElementById('resend-countdown');
  if(!btn||!hint||!cd)return;
  btn.disabled=true;
  hint.style.display='';
  cd.textContent=String(secs);
  var t=setInterval(function(){
    secs--;
    if(secs<=0){clearInterval(t);btn.disabled=false;hint.style.display='none';}
    else{cd.textContent=String(secs);}
  },1000);
})();
</script>` : ''}
</div>
</body>
</html>`;
}

/** Render an error page with a try-again link. */
function renderErrorPage(message: string, returnVal: string, nonce?: string): string {
  const eMessage = escHtml(message);
  const eReturn = escHtml(returnVal);
  const nonceAttr = nonce ? ` nonce="${escHtml(nonce)}"` : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Error</title>
  <style${nonceAttr}>
    body{margin:0;padding:40px 16px;background:#f5f5f5;font-family:system-ui,-apple-system,sans-serif;color:#111}
    .card{max-width:400px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:32px}
    h1{font-size:18px;font-weight:600;margin:0 0 12px}
    p{font-size:14px;color:#555;margin:0 0 20px}
    a{color:#0d0d0d;font-size:14px}
  </style>
</head>
<body>
<div class="card">
  <h1>Sign-in error</h1>
  <p>${eMessage}</p>
  <a href="/__ssc/login?return=${encodeURIComponent(eReturn)}">Try again</a>
</div>
</body>
</html>`;
}

// ── Unauthenticated response ──────────────────────────────────────────────────

function handleUnauth(req: http.IncomingMessage, res: http.ServerResponse): void {
  const method = req.method ?? 'GET';
  const accept = req.headers.accept ?? '';

  // Non-GET/HEAD or non-HTML accept → 401 JSON
  if (method !== 'GET' && method !== 'HEAD') {
    sendJson(res, 401, { error: 'unauthenticated' });
    return;
  }
  if (!accept.includes('text/html') && accept !== '') {
    sendJson(res, 401, { error: 'unauthenticated' });
    return;
  }

  // Generate CSRF state: 16 random bytes as base64url
  const state = randomBytes(16)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');

  const rawPath = (req.url ?? '/');
  const returnParam = encodeURIComponent(rawPath);
  const loginUrl = `/__ssc/login?return=${returnParam}&state=${encodeURIComponent(state)}`;

  // 1800s = 30 minutes — enough time to complete the login flow
  const stateCookie =
    `__ssc_state=${state}; Path=/__ssc/; HttpOnly; Secure; SameSite=Lax; Max-Age=1800`;

  send302(res, loginUrl, { 'Set-Cookie': stateCookie });
}

// ── Reserved path handlers ────────────────────────────────────────────────────

function handleHealth(res: http.ServerResponse): void {
  res.writeHead(200, proxyHeaders({ 'Content-Type': 'text/plain' }));
  res.end('ok');
}

/**
 * GET /__ssc/app-health
 *
 * Internal health check: probes whether the customer app on localhost:APP_PORT
 * is responding to HTTP (any status code = started, connection refused = not started).
 *
 * Authentication: requires the same SSC_PROXY_TOKEN bearer credential used by
 * the API for all proxy-to-API and API-to-proxy calls.  Without the correct
 * credential the endpoint returns 404 (doesn't reveal it exists).
 *
 * Returns: 200 {"app":"up"} | 503 {"app":"down"}
 * Never forwards the request to the app. No app body or headers are returned.
 */
function handleAppHealth(req: http.IncomingMessage, res: http.ServerResponse): void {
  // Validate credential: Authorization: Bearer <SSC_PROXY_TOKEN>
  const auth = req.headers['authorization'] ?? '';
  const prefix = 'Bearer ';
  const provided = auth.startsWith(prefix) ? auth.slice(prefix.length) : '';

  let tokenMatch = false;
  try {
    const a = Buffer.from(provided);
    const b = Buffer.from(config.PROXY_TOKEN);
    tokenMatch = a.length === b.length && timingSafeEqual(a, b);
  } catch {
    tokenMatch = false;
  }

  // 404 — doesn't reveal the endpoint exists to unauthenticated callers
  if (!tokenMatch) {
    sendHtml(res, 404, '<h1>404 Not Found</h1>');
    return;
  }

  // Probe localhost:APP_PORT — any HTTP response means the app is up.
  let responded = false;
  const respond = (status: number, body: { app: 'up' | 'down' }): void => {
    if (responded) return;
    responded = true;
    sendJson(res, status, body);
  };

  const probeReq = http.request(
    { hostname: '127.0.0.1', port: config.APP_PORT, path: '/', method: 'HEAD' },
    (probeRes) => {
      probeRes.resume(); // drain and discard app body
      respond(200, { app: 'up' });
    },
  );

  probeReq.setTimeout(2000, () => {
    probeReq.destroy();
    respond(503, { app: 'down' });
  });

  probeReq.on('error', () => {
    respond(503, { app: 'down' });
  });

  probeReq.end();
}

async function handleCallback(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const rawUrl = req.url ?? '/';
  const qs = getSearch(rawUrl);
  const params = new URLSearchParams(qs.startsWith('?') ? qs.slice(1) : qs);
  const code = params.get('code');
  const returnPath = safeReturnPath(params.get('return'));
  const stateParam = params.get('state') ?? '';

  // Always expire the state cookie, whatever the outcome
  const expireState = EXPIRED_STATE_COOKIE;

  /** Re-render the login page with a fresh state token (expires old, issues new). */
  const reloginPage = (noticeMsg: string): void => {
    const freshState = randomBytes(16)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');
    const freshStateCookie =
      `__ssc_state=${freshState}; Path=/__ssc/; HttpOnly; Secure; SameSite=Lax; Max-Age=1800`;
    const nonce = generateNonce();
    sendHtml(res, 200, renderLoginPage(returnPath, freshState, { noticeMsg }, nonce), {
      'Set-Cookie': [expireState, freshStateCookie],
    }, nonce);
  };

  if (!code) {
    reloginPage('That page expired. Please sign in again.');
    return;
  }

  // Verify CSRF state: must match __ssc_state cookie
  const cookies = parseCookies(req.headers.cookie);
  const stateCookie = cookies.get('__ssc_state') ?? '';

  if (!stateParam || !stateCookie) {
    reloginPage('That page expired. Please sign in again.');
    return;
  }

  // Constant-time comparison (pad to equal length)
  const a = Buffer.from(stateParam);
  const b = Buffer.from(stateCookie);
  const maxLen = Math.max(a.length, b.length);
  const aPadded = Buffer.concat([a, Buffer.alloc(maxLen - a.length)]);
  const bPadded = Buffer.concat([b, Buffer.alloc(maxLen - b.length)]);
  const stateOk = a.length === b.length && timingSafeEqual(aPadded, bPadded);

  if (!stateOk) {
    reloginPage('That page expired. Please sign in again.');
    return;
  }

  try {
    const result = await apiPost(
      `${config.API_URL}/v1/proxy/exchange`,
      config.PROXY_TOKEN,
      { code, state: stateParam },
    );

    if (result.status !== 200) {
      const nonce = generateNonce();
      sendHtml(res, 200, renderErrorPage('Could not complete sign-in. Please try again.', returnPath, nonce), {
        'Set-Cookie': expireState,
      }, nonce);
      return;
    }

    const body = result.body as { user_id?: string; email?: string };
    if (!body.user_id || !body.email) {
      const nonce = generateNonce();
      sendHtml(res, 200, renderErrorPage('Could not complete sign-in. Please try again.', returnPath, nonce), {
        'Set-Cookie': expireState,
      }, nonce);
      return;
    }

    const sessionId = sessions.create(body.user_id, body.email);
    const sessionCookie =
      `__ssc_session=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Lax; ` +
      `Max-Age=${config.SESSION_TTL_SECONDS}`;

    // Set both cookies: expire state, set session
    send302(res, returnPath, { 'Set-Cookie': [expireState, sessionCookie] });
  } catch {
    const nonce = generateNonce();
    sendHtml(res, 200, renderErrorPage('Could not complete sign-in. Please try again.', returnPath, nonce), {
      'Set-Cookie': expireState,
    }, nonce);
  }
}

function handleLogout(req: http.IncomingMessage, res: http.ServerResponse): void {
  const cookies = parseCookies(req.headers.cookie);
  const sid = cookies.get('__ssc_session');
  if (sid) {
    sessions.delete(sid);
    closeConnections('signed out', (c) => c.sid === sid);
  }
  send302(res, '/', { 'Set-Cookie': EXPIRED_COOKIE });
}

/** Extract the best available client IP for rate limiting.
 * Uses Fly-Client-IP (set by Fly's infrastructure, cannot be spoofed by visitors),
 * falling back to socket.remoteAddress. Never trusts x-forwarded-for.
 */
function getClientIp(req: http.IncomingMessage): string {
  const flyIp = req.headers['fly-client-ip'];
  if (flyIp) return Array.isArray(flyIp) ? flyIp[0] : flyIp;
  return req.socket.remoteAddress ?? '';
}

/** GET /__ssc/login — renders login page with Utir SSO link + email form. */
function handleLoginGet(req: http.IncomingMessage, res: http.ServerResponse): void {
  const rawUrl = req.url ?? '/';
  const qs = getSearch(rawUrl);
  const params = new URLSearchParams(qs.startsWith('?') ? qs.slice(1) : qs);
  const returnVal = safeReturnPath(params.get('return')) || '/';
  const stateVal = params.get('state') ?? '';

  const nonce = generateNonce();
  sendHtml(res, 200, renderLoginPage(returnVal, stateVal, undefined, nonce), {}, nonce);
}

/** POST /__ssc/login — validates CSRF state, calls API to request OTP, renders verify form. */
async function handleLoginPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  let bodyText = '';
  try {
    bodyText = await readBodyAsText(req);
  } catch {
    sendHtml(res, 400, '<h1>400 Bad Request</h1>');
    return;
  }

  const params = new URLSearchParams(bodyText);
  const email = (params.get('email') ?? '').toLowerCase().trim();
  const stateParam = params.get('state') ?? '';
  const returnVal = safeReturnPath(params.get('return')) || '/';

  // Verify CSRF state: __ssc_state cookie must match the hidden form field.
  const cookies = parseCookies(req.headers.cookie);
  const stateCookie = cookies.get('__ssc_state') ?? '';
  const stateOk = (() => {
    if (!stateParam || !stateCookie) return false;
    const a = Buffer.from(stateParam);
    const b = Buffer.from(stateCookie);
    const maxLen = Math.max(a.length, b.length);
    const aPadded = Buffer.concat([a, Buffer.alloc(maxLen - a.length)]);
    const bPadded = Buffer.concat([b, Buffer.alloc(maxLen - b.length)]);
    return a.length === b.length && timingSafeEqual(aPadded, bPadded);
  })();
  if (!stateOk) {
    // State cookie expired or missing (tab open > 30 min, old session, page reload).
    // Re-render login with fresh state so the user can retry without seeing a bare 401.
    // Pre-fill email from submitted form; never send a code on a mismatched request.
    const freshState = randomBytes(16)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');
    const freshStateCookie =
      `__ssc_state=${freshState}; Path=/__ssc/; HttpOnly; Secure; SameSite=Lax; Max-Age=1800`;
    const nonce = generateNonce();
    sendHtml(res, 200, renderLoginPage(returnVal, freshState, {
      noticeMsg: 'That page expired. Please enter your email again.',
      email,
    }, nonce), { 'Set-Cookie': freshStateCookie }, nonce);
    return;
  }

  if (!email || email.length > 254 || !/^[\x21-\x7E]+$/.test(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const nonce = generateNonce();
    sendHtml(res, 400, renderErrorPage('Use a plain email address (letters, numbers and standard symbols only).', returnVal, nonce), {}, nonce);
    return;
  }

  try {
    const clientIp = getClientIp(req);
    const result = await apiPost(
      `${config.API_URL}/v1/proxy/email-codes/request`,
      config.PROXY_TOKEN,
      { email, client_ip: clientIp },
    );

    if (result.status === 403) {
      // User enumeration prevention: show the same verify page regardless of access list status.
      // No code was sent, but the UI is identical to the success path.
      const deniedCsrf = randomBytes(16)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');
      const deniedCsrfCookie =
        `__ssc_verify_csrf=${deniedCsrf}; Path=/__ssc/; HttpOnly; Secure; SameSite=Strict; Max-Age=900`;
      resendCooldownMap.set(email, Date.now());
      const nonce = generateNonce();
      sendHtml(res, 200, renderVerifyPage(email, returnVal, deniedCsrf, { countdownSecs: 30 }, nonce), {
        'Set-Cookie': deniedCsrfCookie,
      }, nonce);
      return;
    }

    if (result.status === 429) {
      const nonce = generateNonce();
      sendHtml(res, 200, renderErrorPage(
        'Too many sign-in attempts. Please try again later.',
        returnVal,
        nonce,
      ), {}, nonce);
      return;
    }

    if (result.status !== 200) {
      const nonce = generateNonce();
      sendHtml(res, 200, renderErrorPage(
        'Could not send a sign-in code. Please try again.',
        returnVal,
        nonce,
      ), {}, nonce);
      return;
    }

    // Generate verify CSRF token
    const csrfToken = randomBytes(16)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');

    const verifyCsrfCookie =
      `__ssc_verify_csrf=${csrfToken}; Path=/__ssc/; HttpOnly; Secure; SameSite=Strict; Max-Age=900`;

    resendCooldownMap.set(email, Date.now());
    const nonce = generateNonce();
    sendHtml(res, 200, renderVerifyPage(email, returnVal, csrfToken, { countdownSecs: 30 }, nonce), {
      'Set-Cookie': verifyCsrfCookie,
    }, nonce);
  } catch {
    const nonce = generateNonce();
    sendHtml(res, 200, renderErrorPage(
      'Could not send a sign-in code. Please try again.',
      returnVal,
      nonce,
    ), {}, nonce);
  }
}

// 30 days in seconds for email-verified session TTL
const EMAIL_SESSION_TTL_SECONDS = 30 * 24 * 3600;

/** Per-email last-sent timestamp (ms) for resend rate limiting. */
const resendCooldownMap = new Map<string, number>();
const RESEND_COOLDOWN_MS = 30_000;

/** POST /__ssc/verify — validates verify CSRF, calls API to verify OTP, creates session. */
async function handleVerifyPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  let bodyText = '';
  try {
    bodyText = await readBodyAsText(req);
  } catch {
    sendHtml(res, 400, '<h1>400 Bad Request</h1>');
    return;
  }

  const params = new URLSearchParams(bodyText);
  const email = (params.get('email') ?? '').toLowerCase().trim();
  const code = (params.get('code') ?? '').trim();
  const csrfBody = params.get('csrf') ?? '';
  const returnVal = safeReturnPath(params.get('return')) || '/';

  // Verify CSRF: __ssc_verify_csrf cookie must match form field
  const cookies = parseCookies(req.headers.cookie);
  const csrfCookie = cookies.get('__ssc_verify_csrf') ?? '';
  if (!csrfBody || !csrfCookie) {
    const nonce = generateNonce();
    sendHtml(res, 200, renderErrorPage('Your session expired. Please request a new code.', returnVal, nonce), {
      'Set-Cookie': EXPIRED_VERIFY_CSRF_COOKIE,
    }, nonce);
    return;
  }
  const ca = Buffer.from(csrfBody);
  const cb = Buffer.from(csrfCookie);
  const cLen = Math.max(ca.length, cb.length);
  const caPad = Buffer.concat([ca, Buffer.alloc(cLen - ca.length)]);
  const cbPad = Buffer.concat([cb, Buffer.alloc(cLen - cb.length)]);
  const csrfOk = ca.length === cb.length && timingSafeEqual(caPad, cbPad);
  if (!csrfOk) {
    const nonce = generateNonce();
    sendHtml(res, 200, renderErrorPage('Your session expired. Please request a new code.', returnVal, nonce), {
      'Set-Cookie': EXPIRED_VERIFY_CSRF_COOKIE,
    }, nonce);
    return;
  }

  if (!email || email.length > 254 || !/^[\x21-\x7E]+$/.test(email) || !code) {
    const nonce = generateNonce();
    sendHtml(res, 400, renderErrorPage('Email and code are required.', returnVal, nonce), {
      'Set-Cookie': EXPIRED_VERIFY_CSRF_COOKIE,
    }, nonce);
    return;
  }

  try {
    const clientIp = getClientIp(req);
    const result = await apiPost(
      `${config.API_URL}/v1/proxy/email-codes/verify`,
      config.PROXY_TOKEN,
      { email, code, client_ip: clientIp },
    );

    if (result.status === 429) {
      const nonce = generateNonce();
      sendHtml(res, 200, renderErrorPage(
        'Too many attempts. Request a new code.',
        returnVal,
        nonce,
      ), { 'Set-Cookie': EXPIRED_VERIFY_CSRF_COOKIE }, nonce);
      return;
    }

    if (result.status !== 200) {
      // Regenerate verify CSRF so user can try again with fresh token
      const newCsrf = randomBytes(16)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=/g, '');
      const newCsrfCookie =
        `__ssc_verify_csrf=${newCsrf}; Path=/__ssc/; HttpOnly; Secure; SameSite=Strict; Max-Age=900`;

      const apiBody = result.body as { error?: string; attempts_remaining?: number };
      let errorMsg: string;
      if (apiBody.error === 'code_not_found') {
        errorMsg = 'This code was replaced or has expired. Use the newest code we sent.';
      } else if (apiBody.error === 'expired') {
        errorMsg = 'This code has expired.';
      } else {
        // invalid_code — show attempts remaining when available
        const rem = typeof apiBody.attempts_remaining === 'number' ? apiBody.attempts_remaining : null;
        errorMsg = rem !== null
          ? `Wrong code — ${rem} attempt${rem === 1 ? '' : 's'} remaining.`
          : 'Wrong code, try again.';
      }

      const nonce = generateNonce();
      sendHtml(res, 200, renderVerifyPage(email, returnVal, newCsrf, { errorMsg }, nonce), {
        'Set-Cookie': newCsrfCookie,
      }, nonce);
      return;
    }

    // Success — create session for this email (no userId)
    const sessionId = sessions.create(null, email, EMAIL_SESSION_TTL_SECONDS);
    const sessionCookie =
      `__ssc_session=${sessionId}; Path=/; HttpOnly; Secure; SameSite=Lax; ` +
      `Max-Age=${EMAIL_SESSION_TTL_SECONDS}`;

    send302(res, returnVal, {
      'Set-Cookie': [EXPIRED_VERIFY_CSRF_COOKIE, sessionCookie],
    });
  } catch {
    const nonce = generateNonce();
    sendHtml(res, 200, renderErrorPage(
      'Could not verify your code. Please try again.',
      returnVal,
      nonce,
    ), { 'Set-Cookie': EXPIRED_VERIFY_CSRF_COOKIE }, nonce);
  }
}

/** POST /__ssc/resend — reissues an OTP code for the same email, with 30s cooldown. */
async function handleResendPost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  let bodyText = '';
  try {
    bodyText = await readBodyAsText(req);
  } catch {
    sendHtml(res, 400, '<h1>400 Bad Request</h1>');
    return;
  }

  const params = new URLSearchParams(bodyText);
  const email = (params.get('email') ?? '').toLowerCase().trim();
  const csrfBody = params.get('csrf') ?? '';
  const returnVal = safeReturnPath(params.get('return')) || '/';

  // Verify CSRF: __ssc_verify_csrf cookie must match form field
  const cookies = parseCookies(req.headers.cookie);
  const csrfCookie = cookies.get('__ssc_verify_csrf') ?? '';
  if (!csrfBody || !csrfCookie) {
    const nonce = generateNonce();
    sendHtml(res, 200, renderErrorPage('Your session expired. Please request a new code.', returnVal, nonce), {
      'Set-Cookie': EXPIRED_VERIFY_CSRF_COOKIE,
    }, nonce);
    return;
  }
  const ca = Buffer.from(csrfBody);
  const cb = Buffer.from(csrfCookie);
  const cLen = Math.max(ca.length, cb.length);
  const caPad = Buffer.concat([ca, Buffer.alloc(cLen - ca.length)]);
  const cbPad = Buffer.concat([cb, Buffer.alloc(cLen - cb.length)]);
  const csrfOk = ca.length === cb.length && timingSafeEqual(caPad, cbPad);
  if (!csrfOk) {
    const nonce = generateNonce();
    sendHtml(res, 200, renderErrorPage('Your session expired. Please request a new code.', returnVal, nonce), {
      'Set-Cookie': EXPIRED_VERIFY_CSRF_COOKIE,
    }, nonce);
    return;
  }

  if (!email || email.length > 254 || !/^[\x21-\x7E]+$/.test(email)) {
    const nonce = generateNonce();
    sendHtml(res, 400, renderErrorPage('Email is required.', returnVal, nonce), {
      'Set-Cookie': EXPIRED_VERIFY_CSRF_COOKIE,
    }, nonce);
    return;
  }

  // Server-side 30s cooldown (works without JavaScript)
  const lastSent = resendCooldownMap.get(email) ?? 0;
  const msSinceLast = Date.now() - lastSent;
  if (msSinceLast < RESEND_COOLDOWN_MS) {
    // Too soon — re-render verify page with wait message, keep existing CSRF
    const nonce = generateNonce();
    sendHtml(res, 200, renderVerifyPage(email, returnVal, csrfBody, {
      errorMsg: 'Please wait a few seconds before requesting another code.',
    }, nonce), {}, nonce);
    return;
  }

  try {
    const clientIp = getClientIp(req);
    const result = await apiPost(
      `${config.API_URL}/v1/proxy/email-codes/request`,
      config.PROXY_TOKEN,
      { email, client_ip: clientIp },
    );

    // Generate a fresh CSRF token for the re-rendered page
    const newCsrf = randomBytes(16)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');
    const newCsrfCookie =
      `__ssc_verify_csrf=${newCsrf}; Path=/__ssc/; HttpOnly; Secure; SameSite=Strict; Max-Age=900`;

    if (result.status === 429) {
      const nonce = generateNonce();
      sendHtml(res, 200, renderVerifyPage(email, returnVal, newCsrf, {
        errorMsg: 'Too many sign-in attempts. Please try again later.',
      }, nonce), { 'Set-Cookie': newCsrfCookie }, nonce);
      return;
    }

    if (result.status !== 200 && result.status !== 403) {
      const nonce = generateNonce();
      sendHtml(res, 200, renderVerifyPage(email, returnVal, newCsrf, {
        errorMsg: 'Could not send a sign-in code. Please try again.',
      }, nonce), { 'Set-Cookie': newCsrfCookie }, nonce);
      return;
    }

    // For both 200 (code sent) and 403 (not on list): same page, same message.
    // Set cooldown timestamp before rendering.
    resendCooldownMap.set(email, Date.now());

    const nonce = generateNonce();
    sendHtml(res, 200, renderVerifyPage(email, returnVal, newCsrf, {
      successMsg: 'If invited, we sent a new code.',
      countdownSecs: 30,
    }, nonce), { 'Set-Cookie': newCsrfCookie }, nonce);
  } catch {
    const newCsrf = randomBytes(16)
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=/g, '');
    const newCsrfCookie =
      `__ssc_verify_csrf=${newCsrf}; Path=/__ssc/; HttpOnly; Secure; SameSite=Strict; Max-Age=900`;
    const nonce = generateNonce();
    sendHtml(res, 200, renderVerifyPage(email, returnVal, newCsrf, {
      errorMsg: 'Could not send a sign-in code. Please try again.',
    }, nonce), { 'Set-Cookie': newCsrfCookie }, nonce);
  }
}

// ── Open connections ──────────────────────────────────────────────────────────
// Access is checked when a request or WebSocket starts. This list holds what is
// still open after that, so it can be closed after a removal or a sign-out.

interface OpenConnection {
  sid: string;
  userId: string | null;
  email: string;
  /** The browser's side. When it closes, the app's side is closed too. */
  socket: net.Socket;
}

const openConnections = new Set<OpenConnection>();

/** A Utir user's id, or the email of a guest who signed in with a code. */
function personOf(c: OpenConnection): string {
  return c.userId ?? c.email;
}

function closeConnections(reason: string, match: (c: OpenConnection) => boolean): void {
  let count = 0;
  for (const c of openConnections) {
    if (!match(c)) continue;
    openConnections.delete(c);
    c.socket.destroy();
    count++;
  }
  // Never log whose connections they were
  if (count > 0) proxyLog(`[proxy] closed ${count} connection(s): ${reason}`);
}

let recheckRunning = false;

/** Checks each connected person once and closes the connections of those without access. */
async function recheckAccess(): Promise<void> {
  if (recheckRunning || openConnections.size === 0) return;
  recheckRunning = true;
  const people = new Map([...openConnections].map((c) => [personOf(c), c.userId]));
  // allSettled: one person's failed check must not stop the others
  await Promise.allSettled([...people].map(async ([person, userId]) => {
    const result = userId !== null ? await access.check(userId) : await access.checkByEmail(person);
    if (result.allowed) return;
    closeConnections(result.unreachable ? 'API unreachable' : 'access removed', (c) => personOf(c) === person);
  }));
  recheckRunning = false;
}

// unref: the timer must not keep the process alive
setInterval(recheckAccess, Math.min(10, config.ACCESS_CACHE_SECONDS) * 1000).unref();

// ── Forwarding ────────────────────────────────────────────────────────────────

function buildForwardHeaders(
  req: http.IncomingMessage,
  userId: string | null,
  email: string,
): Record<string, string | string[]> {
  const hbh = hopByHopSet(req.headers);
  const out: Record<string, string | string[]> = {};

  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    // Drop hop-by-hop (but keep Connection: Upgrade / Upgrade for WebSocket)
    if (hbh.has(k.toLowerCase())) continue;
    out[k] = v as string | string[];
  }

  // Strip any spoofed x-ssc-* headers
  for (const k of Object.keys(out)) {
    if (k.toLowerCase().startsWith('x-ssc-')) delete out[k];
  }

  // Rewrite Cookie: remove all __ssc_* cookies (proxy namespace)
  const cookieStr = Array.isArray(out.cookie)
    ? out.cookie.join('; ')
    : (out.cookie as string | undefined);
  if (cookieStr) {
    const jar = parseCookies(cookieStr);
    for (const name of jar.keys()) {
      if (name.toLowerCase().startsWith('__ssc_')) jar.delete(name);
    }
    if (jar.size === 0) {
      delete out.cookie;
    } else {
      out.cookie = serializeCookies(jar);
    }
  }

  // SSC context headers — x-ssc-user-id only for Utir-authenticated sessions
  if (userId !== null) {
    out['x-ssc-user-id'] = userId;
  }
  out['x-ssc-user-email'] = email;
  out['x-forwarded-proto'] = 'https';
  out['x-forwarded-host'] = (req.headers.host as string) ?? '';

  return out;
}

/** Returns true if a Set-Cookie header value sets a cookie whose name starts with __ssc_. */
function isSscCookie(setCookieVal: string): boolean {
  // Cookie name is the part before the first = (leading whitespace trimmed)
  const eqIdx = setCookieVal.indexOf('=');
  if (eqIdx < 0) return false;
  const name = setCookieVal.slice(0, eqIdx).trimStart();
  return name.toLowerCase().startsWith('__ssc_');
}

/** Filter response headers: drop hop-by-hop, __ssc_* Set-Cookie values, inject X-SSC-Proxy. */
function filterResponseHeaders(
  headers: http.IncomingHttpHeaders,
): http.OutgoingHttpHeaders {
  // Build the hop-by-hop set from the app's response Connection header value
  const appConn = headers.connection;
  const hbh = new Set(HOP_BY_HOP);
  if (appConn) {
    const val = Array.isArray(appConn) ? appConn.join(',') : appConn;
    for (const name of val.split(',')) {
      const trimmed = name.trim().toLowerCase();
      if (trimmed) hbh.add(trimmed);
    }
  }

  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    // Drop hop-by-hop headers from the app response (Transfer-Encoding etc.)
    if (hbh.has(lk)) continue;
    if (lk === 'set-cookie') {
      const cookies = Array.isArray(v) ? v : [v as string];
      const filtered = cookies.filter((c) => !isSscCookie(c));
      if (filtered.length > 0) out[k] = filtered;
    } else {
      out[k] = v;
    }
  }
  out['x-ssc-proxy'] = '1';
  return out;
}

function forwardRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  sid: string,
  userId: string | null,
  email: string,
): void {
  const { socket } = req;
  if (socket.destroyed) return; // the browser left while access was being checked

  const rawUrl = req.url ?? '/';
  const fwdHeaders = buildForwardHeaders(req, userId, email);

  const appReq = http.request(
    {
      hostname: '127.0.0.1',
      port: config.APP_PORT,
      path: rawUrl,
      method: req.method,
      headers: fwdHeaders,
    },
    (appRes) => {
      const outHeaders = filterResponseHeaders(appRes.headers);
      res.writeHead(appRes.statusCode ?? 502, appRes.statusMessage, outHeaders);
      appRes.pipe(res);
      appRes.on('error', () => res.destroy());
    },
  );

  appReq.on('error', () => {
    if (!res.headersSent) {
      sendHtml(res, 502, '<h1>502 Bad Gateway</h1>');
    } else {
      res.destroy();
    }
  });

  // Propagate client abort to the upstream request
  req.on('close', () => {
    if (!req.complete) appReq.destroy();
  });

  // Listed until the response is finished. If the browser leaves before that,
  // end the request to the app too. Not res.on('close'): that never fires for a
  // response that is still waiting for an earlier one on the same connection.
  const connection: OpenConnection = { sid, userId, email, socket };
  const browserLeft = (): void => { openConnections.delete(connection); appReq.destroy(); };
  openConnections.add(connection);
  socket.on('close', browserLeft);
  res.on('finish', () => { openConnections.delete(connection); socket.off('close', browserLeft); });

  req.pipe(appReq);
}

// ── WebSocket tunnel ──────────────────────────────────────────────────────────

function tunnelWebSocket(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
  sid: string,
  userId: string | null,
  email: string,
): void {
  // The browser left while access was being checked
  if (socket.destroyed || socket.readableEnded) {
    socket.destroy();
    return;
  }

  const fwdHeaders = buildForwardHeaders(req, userId, email);
  // For WebSocket, we must keep Connection and Upgrade in the forwarded request
  fwdHeaders['connection'] = 'Upgrade';
  fwdHeaders['upgrade'] = req.headers.upgrade ?? 'websocket';

  const appSocket = net.createConnection(
    { host: '127.0.0.1', port: config.APP_PORT },
    () => {
      let upgradeReq = `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/1.1\r\n`;
      for (const [k, v] of Object.entries(fwdHeaders)) {
        if (Array.isArray(v)) {
          for (const val of v) upgradeReq += `${k}: ${val}\r\n`;
        } else {
          upgradeReq += `${k}: ${v}\r\n`;
        }
      }
      upgradeReq += '\r\n';
      appSocket.write(upgradeReq);
      if (head.length > 0) appSocket.write(head);

      // Buffer the app's response head, rewrite it, then pipe the rest
      let headBuf = Buffer.alloc(0);
      let headDone = false;

      appSocket.on('data', (chunk: Buffer) => {
        if (headDone) {
          socket.write(chunk);
          return;
        }

        headBuf = Buffer.concat([headBuf, chunk]);
        const sep = headBuf.indexOf('\r\n\r\n');
        if (sep < 0) { if (headBuf.length > 16 * 1024) { socket.destroy(); appSocket.destroy(); } return; }

        headDone = true;
        const headStr = headBuf.slice(0, sep).toString('utf8');
        const rest = headBuf.slice(sep + 4);

        // Rewrite: filter __ssc_* Set-Cookie lines, inject X-SSC-Proxy: 1
        const lines = headStr.split('\r\n');
        const rewritten: string[] = [];
        let hasProxy = false;
        for (const line of lines) {
          if (/^set-cookie\s*:/i.test(line)) {
            // Extract cookie name after "set-cookie:"
            const val = line.slice(line.indexOf(':') + 1).trimStart();
            if (isSscCookie(val)) continue;
          }
          if (/^x-ssc-proxy\s*:/i.test(line)) {
            hasProxy = true;
          }
          rewritten.push(line);
        }
        if (!hasProxy) rewritten.push('X-SSC-Proxy: 1');

        socket.write(rewritten.join('\r\n') + '\r\n\r\n');
        if (rest.length > 0) socket.write(rest);
      });

      // Cross-close: either side closing closes the other
      socket.on('data', (d: Buffer) => appSocket.write(d));
    },
  );

  appSocket.on('error', () => {
    if (!socket.destroyed) {
      socket.write(
        'HTTP/1.1 502 Bad Gateway\r\nX-SSC-Proxy: 1\r\nContent-Length: 0\r\n\r\n',
      );
      socket.destroy();
    }
  });

  const connection: OpenConnection = { sid, userId, email, socket };
  openConnections.add(connection);

  appSocket.on('close', () => { if (!socket.destroyed) socket.destroy(); });
  socket.on('error', () => { if (!appSocket.destroyed) appSocket.destroy(); });
  socket.on('end', () => appSocket.destroySoon()); // the browser left without closing the WebSocket
  socket.on('close', () => {
    openConnections.delete(connection);
    if (!appSocket.destroyed) appSocket.destroy();
  });
}

// ── Main request handler ──────────────────────────────────────────────────────

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<void> {
  const start = Date.now();
  const method = req.method ?? 'GET';
  const rawUrl = req.url ?? '/';

  // Reject any request whose URL doesn't start with /
  if (!rawUrl.startsWith('/')) {
    sendHtml(res, 400, '<h1>400 Bad Request</h1>');
    accessLog(method, rawUrl, 400, start);
    return;
  }

  try {
    const pathname = getPathname(rawUrl);

    // ── Reserved /__ssc/* paths ──────────────────────────────────────────────
    if (pathname === '/__ssc/health') {
      handleHealth(res);
      accessLog(method, rawUrl, 200, start);
      return;
    }
    if (pathname === '/__ssc/callback' && method === 'GET') {
      await handleCallback(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }
    if (pathname === '/__ssc/logout' && method === 'GET') {
      handleLogout(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }
    if (pathname === '/__ssc/login' && method === 'GET') {
      handleLoginGet(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }
    if (pathname === '/__ssc/login' && method === 'POST') {
      await handleLoginPost(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }
    if (pathname === '/__ssc/verify' && method === 'POST') {
      await handleVerifyPost(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }
    if (pathname === '/__ssc/resend' && method === 'POST') {
      await handleResendPost(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }
    if (pathname === '/__ssc/app-health') {
      handleAppHealth(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }
    if (pathname.startsWith('/__ssc/')) {
      sendHtml(res, 404, '<h1>404 Not Found</h1>');
      accessLog(method, rawUrl, 404, start);
      return;
    }

    // ── Session check ────────────────────────────────────────────────────────
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies.get('__ssc_session');
    const session = sid ? sessions.get(sid) : undefined;

    if (!sid || !session) {
      handleUnauth(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }

    // ── Access check ─────────────────────────────────────────────────────────
    const accessResult = session.userId !== null
      ? await access.check(session.userId)
      : await access.checkByEmail(session.email);
    // No session any more: signed out while access was being checked
    if (!accessResult.allowed || !sessions.get(sid)) {
      if (accessResult.deleteSession && sid) {
        sessions.delete(sid);
      }
      // Expire the cookie
      res.setHeader('Set-Cookie', EXPIRED_COOKIE);
      handleUnauth(req, res);
      accessLog(method, rawUrl, res.statusCode, start);
      return;
    }

    // ── Forward ──────────────────────────────────────────────────────────────
    forwardRequest(req, res, sid, session.userId, session.email);
    // Status is logged after the response finishes (pipe ends)
    res.on('finish', () => accessLog(method, rawUrl, res.statusCode, start));
  } catch (err) {
    logError(`[proxy] unhandled error: ${String(err)}`);
    if (!res.headersSent) {
      sendHtml(res, 500, '<h1>500 Internal Server Error</h1>');
    }
    accessLog(method, rawUrl, res.statusCode, start);
  }
}

// ── WebSocket upgrade handler ─────────────────────────────────────────────────

async function handleUpgrade(
  req: http.IncomingMessage,
  socket: net.Socket,
  head: Buffer,
): Promise<void> {
  const start = Date.now();
  const rawUrl = req.url ?? '/';
  // Without a listener, a reset while access is being checked would crash the proxy
  socket.on('error', () => { /* the socket closes itself */ });

  try {
    const cookies = parseCookies(req.headers.cookie);
    const sid = cookies.get('__ssc_session');
    const session = sid ? sessions.get(sid) : undefined;

    if (!sid || !session) {
      socket.write(
        'HTTP/1.1 401 Unauthorized\r\nX-SSC-Proxy: 1\r\nContent-Length: 0\r\n\r\n',
      );
      socket.destroy();
      accessLog('UPGRADE', rawUrl, 401, start);
      return;
    }

    const upgradeAccess = session.userId !== null
      ? await access.check(session.userId)
      : await access.checkByEmail(session.email);
    // No session any more: signed out while access was being checked
    if (!upgradeAccess.allowed || !sessions.get(sid)) {
      if (upgradeAccess.deleteSession && sid) sessions.delete(sid);
      socket.write(
        'HTTP/1.1 401 Unauthorized\r\nX-SSC-Proxy: 1\r\nContent-Length: 0\r\n\r\n',
      );
      socket.destroy();
      accessLog('UPGRADE', rawUrl, 401, start);
      return;
    }

    tunnelWebSocket(req, socket, head, sid, session.userId, session.email);
    accessLog('UPGRADE', rawUrl, 101, start);
  } catch (err) {
    logError(`[proxy] upgrade error: ${String(err)}`);
    socket.write(
      'HTTP/1.1 500 Internal Server Error\r\nX-SSC-Proxy: 1\r\nContent-Length: 0\r\n\r\n',
    );
    socket.destroy();
  }
}

// ── Logging ───────────────────────────────────────────────────────────────────

function accessLog(method: string, path: string, status: number, start: number): void {
  // Scrub anything that looks like a code or session from the logged path
  const safePath = path
    .replace(/([?&]code=)[^&]*/gi, '$1[redacted]')
    .replace(/([?&]state=)[^&]*/gi, '$1[redacted]');
  proxyLog(`${method} ${safePath} ${status} ${Date.now() - start}ms`);
}

// ── Server ────────────────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    logError(`[proxy] fatal handler error: ${String(err)}`);
    if (!res.headersSent) {
      res.writeHead(500, proxyHeaders());
      res.end();
    }
  });
});

server.on('upgrade', (req, socket, head) => {
  handleUpgrade(req, socket as net.Socket, head).catch((err) => {
    logError(`[proxy] fatal upgrade error: ${String(err)}`);
    (socket as net.Socket).destroy();
  });
});

server.listen(config.LISTEN_PORT, '0.0.0.0', () => {
  proxyLog(`[proxy] listening on :${config.LISTEN_PORT}`);
});
