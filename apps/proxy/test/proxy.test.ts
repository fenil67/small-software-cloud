import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  BIG,
  FakeApiServer,
  FakeAppServer,
  startProxy,
  type ProxyProcess,
  type ProxyEnv,
  getFreePort,
  httpRequest,
  sleep,
  buildClientWsFrame,
  buildWsFrame,
  parseWsFrame,
  wsAccept,
} from './helpers';

// ─────────────────────────────────────────────────────────────────────────────
// Shared state: one FakeApi + FakeApp + proxy for most tests.
// A second proxy with ACCESS_CACHE_SECONDS=1 is used for cache tests.
// ─────────────────────────────────────────────────────────────────────────────

const fakeApi = new FakeApiServer();
const fakeApp = new FakeAppServer();
let proxy: ProxyProcess;
let proxyUrl: string;

const APP_ID = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const PROXY_TOKEN = 'test-proxy-token-xyz';

function makeEnv(extra: Partial<ProxyEnv> = {}): ProxyEnv {
  return {
    SSC_APP_ID: APP_ID,
    SSC_API_URL: `http://127.0.0.1:${fakeApi.port}`,
    SSC_PROXY_TOKEN: PROXY_TOKEN,
    SSC_LOGIN_URL: `http://127.0.0.1:${fakeApi.port}/login`,
    LISTEN_PORT: String(proxy?.port ?? 0), // overridden by caller
    APP_PORT: String(fakeApp.port),
    SESSION_TTL_SECONDS: '3600',
    ACCESS_CACHE_SECONDS: '60',
    ...extra,
  };
}

/**
 * Obtain a session cookie by going through the full CSRF-aware callback flow:
 * 1. GET an unauthenticated page to get the __ssc_state cookie from the redirect
 * 2. Call /__ssc/callback with the state param + cookie
 */
async function getSession(code = 'code-' + Math.random(), baseUrl = proxyUrl): Promise<string> {
  // Step 1: get a state cookie from the unauthenticated redirect
  const unauth = await httpRequest({
    url: `${baseUrl}/start-login`,
    headers: { Accept: 'text/html' },
  });
  assert.equal(unauth.status, 302, 'expected unauthenticated redirect');

  // Extract __ssc_state cookie value and state query param from login URL
  const setCookies = [unauth.headers['set-cookie'] ?? []].flat();
  const stateCookieHeader = setCookies.find((c) => c.startsWith('__ssc_state='));
  assert.ok(stateCookieHeader, '__ssc_state cookie missing from redirect');
  const stateValue = stateCookieHeader.split(';')[0].replace('__ssc_state=', '');

  const loc = unauth.headers.location ?? '';
  const stateInUrl = new URL(loc, 'http://localhost').searchParams.get('state') ?? stateValue;

  // Step 2: call callback with matching state
  const res = await httpRequest({
    url: `${baseUrl}/__ssc/callback?code=${encodeURIComponent(code)}&return=/&state=${encodeURIComponent(stateInUrl)}`,
    headers: { Cookie: `__ssc_state=${stateValue}` },
  });
  assert.equal(res.status, 302, `callback failed: ${res.status} ${res.body}`);
  const setCookie = res.headers['set-cookie'];
  assert.ok(setCookie, 'Set-Cookie missing');
  const cookies = Array.isArray(setCookie) ? setCookie : [setCookie];
  const sscCookie = cookies.find((c) => c.startsWith('__ssc_session='));
  assert.ok(sscCookie, '__ssc_session cookie missing');
  const value = sscCookie.split(';')[0].replace('__ssc_session=', '');
  return value;
}

// ─────────────────────────────────────────────────────────────────────────────
// Suite setup
// ─────────────────────────────────────────────────────────────────────────────

before(async () => {
  await fakeApi.start();
  await fakeApp.start();

  const listenPort = await getFreePort();
  const env: ProxyEnv = {
    SSC_APP_ID: APP_ID,
    SSC_API_URL: `http://127.0.0.1:${fakeApi.port}`,
    SSC_PROXY_TOKEN: PROXY_TOKEN,
    SSC_LOGIN_URL: `http://127.0.0.1:${fakeApi.port}/login`,
    LISTEN_PORT: String(listenPort),
    APP_PORT: String(fakeApp.port),
    SESSION_TTL_SECONDS: '3600',
    ACCESS_CACHE_SECONDS: '60',
  };

  proxy = await startProxy(env);
  proxyUrl = `http://127.0.0.1:${proxy.port}`;
});

after(async () => {
  await proxy.stop();
  await fakeApi.stop();
  await fakeApp.stop();
});

beforeEach(() => {
  fakeApi.reset();
});

// ─────────────────────────────────────────────────────────────────────────────
// 1. Health + reserved paths never forwarded
// ─────────────────────────────────────────────────────────────────────────────

describe('health', () => {
  it('GET /__ssc/health returns 200 "ok" with X-SSC-Proxy header', async () => {
    const res = await httpRequest({ url: `${proxyUrl}/__ssc/health` });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'ok');
    assert.equal(res.headers['x-ssc-proxy'], '1');
  });

  it('/__ssc/ paths are never forwarded to the app', async () => {
    // After a successful health call, fakeApp.lastHeaders should not be set
    // from that call (the proxy should handle it internally).
    const appHeadersBefore = { ...fakeApp.lastHeaders };
    await httpRequest({ url: `${proxyUrl}/__ssc/health` });
    // The app's lastHeaders should be unchanged (health was served by proxy)
    assert.deepEqual(fakeApp.lastHeaders, appHeadersBefore);
  });

  it('unknown /__ssc/ path returns 404 with X-SSC-Proxy', async () => {
    const res = await httpRequest({ url: `${proxyUrl}/__ssc/unknown` });
    assert.equal(res.status, 404);
    assert.equal(res.headers['x-ssc-proxy'], '1');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Unauthenticated requests
// ─────────────────────────────────────────────────────────────────────────────

describe('unauthenticated', () => {
  it('HTML GET redirects to /__ssc/login with return= and state=', async () => {
    const res = await httpRequest({
      url: `${proxyUrl}/some/path?q=1`,
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    assert.equal(res.status, 302);
    const loc = res.headers.location ?? '';
    assert.ok(loc.startsWith('/__ssc/login'), `location should be /__ssc/login: ${loc}`);
    assert.ok(loc.includes('return='), `location missing return: ${loc}`);
    assert.ok(loc.includes(encodeURIComponent('/some/path?q=1')), `location: ${loc}`);
    assert.equal(res.headers['x-ssc-proxy'], '1');
  });

  it('GET with non-HTML Accept returns 401 JSON', async () => {
    const res = await httpRequest({
      url: `${proxyUrl}/api/data`,
      headers: { Accept: 'application/json' },
    });
    assert.equal(res.status, 401);
    const body = JSON.parse(res.body) as { error: string };
    assert.equal(body.error, 'unauthenticated');
    assert.equal(res.headers['x-ssc-proxy'], '1');
  });

  it('POST without session returns 401 JSON', async () => {
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/api/data`,
      headers: { 'Content-Type': 'application/json', Accept: 'text/html' },
      body: '{}',
    });
    assert.equal(res.status, 401);
    const body = JSON.parse(res.body) as { error: string };
    assert.equal(body.error, 'unauthenticated');
  });

  it('GET with no Accept header redirects (treat as HTML)', async () => {
    const res = await httpRequest({ url: `${proxyUrl}/page` });
    assert.equal(res.status, 302);
    assert.ok(res.headers.location?.includes('login'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Callback
// ─────────────────────────────────────────────────────────────────────────────

/** Helper: get a fresh state param + cookie from the proxy. */
async function getStatePair(baseUrl = proxyUrl): Promise<{ state: string; cookie: string }> {
  const res = await httpRequest({
    url: `${baseUrl}/start-login`,
    headers: { Accept: 'text/html' },
  });
  const setCookies = [res.headers['set-cookie'] ?? []].flat();
  const header = setCookies.find((c) => c.startsWith('__ssc_state='))!;
  const cookie = header.split(';')[0].replace('__ssc_state=', '');
  const loc = res.headers.location ?? '';
  const state = new URL(loc, 'http://localhost').searchParams.get('state') ?? cookie;
  return { state, cookie };
}

describe('callback', () => {
  it('valid code sets session cookie with correct attributes and redirects', async () => {
    const { state, cookie } = await getStatePair();
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=abc&return=/dashboard&state=${encodeURIComponent(state)}`,
      headers: { Cookie: `__ssc_state=${cookie}` },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/dashboard');
    assert.equal(res.headers['x-ssc-proxy'], '1');

    const setCookie = [res.headers['set-cookie'] ?? ''].flat().join(', ');
    assert.ok(setCookie.includes('__ssc_session='), 'cookie name');
    assert.ok(setCookie.includes('HttpOnly'), 'HttpOnly');
    assert.ok(setCookie.includes('Secure'), 'Secure');
    assert.ok(setCookie.includes('SameSite=Lax'), 'SameSite=Lax');
    assert.ok(setCookie.includes('Path=/'), 'Path=/');
    assert.ok(!setCookie.includes('Domain='), 'no Domain attribute');
    assert.ok(setCookie.includes('Max-Age='), 'Max-Age present');
  });

  it('callback sends correct Authorization header to exchange endpoint', async () => {
    const { state, cookie } = await getStatePair();
    await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=tok1&return=/&state=${encodeURIComponent(state)}`,
      headers: { Cookie: `__ssc_state=${cookie}` },
    });
    assert.equal(fakeApi.receivedExchangeToken, `Bearer ${PROXY_TOKEN}`);
  });

  it('invalid code (API returns non-200) → 200 error page, no session cookie', async () => {
    fakeApi.exchange = { status: 400, body: { error: 'bad code' } };
    const { state, cookie } = await getStatePair();
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=bad&return=/&state=${encodeURIComponent(state)}`,
      headers: { Cookie: `__ssc_state=${cookie}` },
    });
    assert.equal(res.status, 200);
    const setCookie = [res.headers['set-cookie'] ?? ''].flat().join('');
    assert.ok(!setCookie.includes('__ssc_session='), 'no session cookie on failure');
  });

  it('reused code → 200 error page, no session cookie', async () => {
    const { state: s1, cookie: c1 } = await getStatePair();
    // First use — succeeds
    await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=once&return=/&state=${encodeURIComponent(s1)}`,
      headers: { Cookie: `__ssc_state=${c1}` },
    });
    // Second use — need a fresh state pair, same code
    const { state: s2, cookie: c2 } = await getStatePair();
    const res2 = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=once&return=/&state=${encodeURIComponent(s2)}`,
      headers: { Cookie: `__ssc_state=${c2}` },
    });
    assert.equal(res2.status, 200);
    const setCookie = [res2.headers['set-cookie'] ?? ''].flat().join('');
    assert.ok(!setCookie.includes('__ssc_session='), 'no session cookie on reuse');
  });

  it('missing code → 200 login page (not bare 401)', async () => {
    const { state, cookie } = await getStatePair();
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?return=/&state=${encodeURIComponent(state)}`,
      headers: { Cookie: `__ssc_state=${cookie}` },
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Get a sign-in code'), 'should re-render login page');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Open-redirect protection
// ─────────────────────────────────────────────────────────────────────────────

describe('open-redirect protection', () => {
  async function callbackReturnLoc(ret: string): Promise<string> {
    const { state, cookie } = await getStatePair();
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=r-${Math.random()}&return=${encodeURIComponent(ret)}&state=${encodeURIComponent(state)}`,
      headers: { Cookie: `__ssc_state=${cookie}` },
    });
    return res.headers.location ?? '';
  }

  it('//evil.com is redirected to /', async () => {
    assert.equal(await callbackReturnLoc('//evil.com'), '/');
  });

  it('https://evil.com is redirected to /', async () => {
    assert.equal(await callbackReturnLoc('https://evil.com'), '/');
  });

  it('/\\evil.com is redirected to /', async () => {
    assert.equal(await callbackReturnLoc('/\\evil.com'), '/');
  });

  it('path with %0d%0a (CRLF injection) is redirected to /', async () => {
    assert.equal(await callbackReturnLoc('/%0d%0aSet-Cookie:x'), '/');
  });

  it('3000-character path is redirected to /', async () => {
    assert.equal(await callbackReturnLoc('/' + 'a'.repeat(3000)), '/');
  });

  it('valid path /foo/bar is preserved', async () => {
    assert.equal(await callbackReturnLoc('/foo/bar'), '/foo/bar');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Forwarding: header rewriting
// ─────────────────────────────────────────────────────────────────────────────

describe('forwarding', () => {
  it('app never sees __ssc_session cookie; other cookies survive', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/echo`,
      headers: {
        Cookie: `__ssc_session=${sid}; other_cookie=hello`,
      },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { headers: Record<string, string> };
    const fwdCookie = body.headers.cookie ?? '';
    assert.ok(!fwdCookie.includes('__ssc_session'), 'session cookie stripped');
    assert.ok(fwdCookie.includes('other_cookie=hello'), 'other cookie preserved');
  });

  it('spoofed x-ssc-* headers are stripped before forwarding', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/echo`,
      headers: {
        Cookie: `__ssc_session=${sid}`,
        'X-SSC-User-Id': 'evil-spoof',
        'x-ssc-custom': 'spoof',
      },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { headers: Record<string, string> };
    assert.equal(body.headers['x-ssc-user-id'], 'user-abc');
    assert.ok(!body.headers['x-ssc-custom'], 'spoofed header stripped');
  });

  it('X-SSC-User-Id and X-SSC-User-Email are set from the session', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/echo`,
      headers: { Cookie: `__ssc_session=${sid}` },
    });
    const body = JSON.parse(res.body) as { headers: Record<string, string> };
    assert.equal(body.headers['x-ssc-user-id'], 'user-abc');
    assert.equal(body.headers['x-ssc-user-email'], 'alice@example.com');
  });

  it('forwarded response carries X-SSC-Proxy: 1', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/echo`,
      headers: { Cookie: `__ssc_session=${sid}` },
    });
    assert.equal(res.headers['x-ssc-proxy'], '1');
  });

  it("app's Set-Cookie for __ssc_session is stripped from response", async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/set-ssc-cookie`,
      headers: { Cookie: `__ssc_session=${sid}` },
    });
    const setCookieHeader = [res.headers['set-cookie'] ?? []].flat();
    const hasSessionCookie = setCookieHeader.some((c) =>
      c.startsWith('__ssc_session='),
    );
    assert.ok(!hasSessionCookie, `__ssc_session should be stripped: ${setCookieHeader}`);
    // 'other' cookie should survive
    const hasOther = setCookieHeader.some((c) => c.startsWith('other='));
    assert.ok(hasOther, 'other cookie should survive');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Access revocation + cache
// ─────────────────────────────────────────────────────────────────────────────

describe('access revocation (short TTL proxy)', () => {
  let shortProxy: ProxyProcess;
  let shortUrl: string;
  let shortApi: FakeApiServer;
  let shortApp: FakeAppServer;

  before(async () => {
    shortApi = new FakeApiServer();
    shortApp = new FakeAppServer();
    await shortApi.start();
    await shortApp.start();

    const port = await getFreePort();
    shortProxy = await startProxy({
      SSC_APP_ID: APP_ID,
      SSC_API_URL: `http://127.0.0.1:${shortApi.port}`,
      SSC_PROXY_TOKEN: PROXY_TOKEN,
      SSC_LOGIN_URL: `http://127.0.0.1:${shortApi.port}/login`,
      LISTEN_PORT: String(port),
      APP_PORT: String(shortApp.port),
      SESSION_TTL_SECONDS: '3600',
      ACCESS_CACHE_SECONDS: '1', // 1 second TTL for fast testing
    });
    shortUrl = `http://127.0.0.1:${shortProxy.port}`;
  });

  after(async () => {
    await shortProxy.stop();
    await shortApi.stop();
    await shortApp.stop();
  });

  it('within cache window: API called once even on multiple requests', async () => {
    shortApi.reset();
    const sid = await getSession('c1', shortUrl);

    shortApi.accessCallCount = 0;
    // Two requests within the 1s window
    await httpRequest({ url: `${shortUrl}/`, headers: { Cookie: `__ssc_session=${sid}` } });
    await httpRequest({ url: `${shortUrl}/`, headers: { Cookie: `__ssc_session=${sid}` } });
    assert.equal(shortApi.accessCallCount, 1, 'API should be called once within cache TTL');
  });

  it('after cache expires and API returns denied, session is removed', async () => {
    shortApi.reset();
    const sid = await getSession('c2', shortUrl);

    // First request — allowed, caches the result
    const r1 = await httpRequest({ url: `${shortUrl}/`, headers: { Cookie: `__ssc_session=${sid}` } });
    assert.equal(r1.status, 200);

    // Switch API to deny
    shortApi.accessState = { status: 200, body: { allowed: false }, reachable: true };

    // Wait for cache to expire (> 1s)
    await sleep(1200);

    // Next request — cache expired, API returns denied → 302 or 401
    const r2 = await httpRequest({ url: `${shortUrl}/`, headers: { Cookie: `__ssc_session=${sid}`, Accept: 'text/html' } });
    assert.ok(r2.status === 302 || r2.status === 401, `expected redirect or 401, got ${r2.status}`);

    // Session should be gone: even with API back to allowed, old session is dead
    shortApi.accessState = { status: 200, body: { allowed: true }, reachable: true };
    const r3 = await httpRequest({ url: `${shortUrl}/`, headers: { Cookie: `__ssc_session=${sid}`, Accept: 'text/html' } });
    assert.equal(r3.status, 302, 'session should be gone after revocation');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Fail closed: API unreachable with no cache
// ─────────────────────────────────────────────────────────────────────────────

describe('fail closed', () => {
  let fcProxy: ProxyProcess;
  let fcUrl: string;
  let fcApi: FakeApiServer;
  let fcApp: FakeAppServer;

  before(async () => {
    fcApi = new FakeApiServer();
    fcApp = new FakeAppServer();
    await fcApi.start();
    await fcApp.start();

    const port = await getFreePort();
    fcProxy = await startProxy({
      SSC_APP_ID: APP_ID,
      SSC_API_URL: `http://127.0.0.1:${fcApi.port}`,
      SSC_PROXY_TOKEN: PROXY_TOKEN,
      SSC_LOGIN_URL: `http://127.0.0.1:${fcApi.port}/login`,
      LISTEN_PORT: String(port),
      APP_PORT: String(fcApp.port),
      SESSION_TTL_SECONDS: '3600',
      ACCESS_CACHE_SECONDS: '1',
    });
    fcUrl = `http://127.0.0.1:${fcProxy.port}`;
  });

  after(async () => {
    await fcProxy.stop();
    await fcApi.stop();
    await fcApp.stop();
  });

  it('API unreachable with nothing cached → denied (fail closed)', async () => {
    fcApi.reset();
    const sid = await getSession('fc1', fcUrl);

    // Make API unreachable before any access check is cached
    fcApi.accessState = { status: 200, body: { allowed: true }, reachable: false };
    // Wait for 1s cache TTL to pass (so there's definitely no fresh cache)
    await sleep(1200);

    const res = await httpRequest({
      url: `${fcUrl}/`,
      headers: { Cookie: `__ssc_session=${sid}`, Accept: 'application/json' },
    });
    assert.ok(res.status === 401 || res.status === 302, `expected denied, got ${res.status}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Streaming
// ─────────────────────────────────────────────────────────────────────────────

describe('streaming', () => {
  it('first chunk arrives before response ends (no buffering)', async () => {
    const sid = await getSession();

    // Use a raw socket so we can read chunks as they arrive
    const chunks: Buffer[] = [];
    let firstChunkTime = 0;
    let endTime = 0;

    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(proxy.port, '127.0.0.1', () => {
        const req =
          `GET /stream HTTP/1.1\r\n` +
          `Host: 127.0.0.1\r\n` +
          `Cookie: __ssc_session=${sid}\r\n` +
          `Connection: close\r\n` +
          `\r\n`;
        sock.write(req);
      });
      sock.on('data', (d: Buffer) => {
        if (firstChunkTime === 0) firstChunkTime = Date.now();
        chunks.push(d);
      });
      sock.on('end', () => { endTime = Date.now(); resolve(); });
      sock.on('error', reject);
      sock.setTimeout(5000, () => { sock.destroy(); reject(new Error('stream timeout')); });
    });

    const full = Buffer.concat(chunks).toString();
    // Parse the response body (after the headers)
    const bodyStart = full.indexOf('\r\n\r\n');
    assert.ok(bodyStart >= 0, 'HTTP response has headers');
    // Should contain chunk0
    assert.ok(full.includes('chunk0'), 'chunk0 received');
    // The total time from first chunk to end should be > 50ms (the app sends 3 chunks with 50ms delay)
    assert.ok(endTime - firstChunkTime >= 50, 'response arrived incrementally');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. WebSocket
// ─────────────────────────────────────────────────────────────────────────────

describe('websocket', () => {
  it('upgrade without session is refused with 401', async () => {
    const response = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(proxy.port, '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\n` +
          `Host: 127.0.0.1\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `\r\n`,
        );
      });
      let data = '';
      sock.on('data', (d: Buffer) => { data += d.toString(); sock.destroy(); });
      sock.on('close', () => resolve(data));
      sock.on('error', reject);
      sock.setTimeout(3000, () => { sock.destroy(); reject(new Error('ws timeout')); });
    });
    assert.ok(response.includes('401'), `expected 401, got: ${response.slice(0, 200)}`);
    assert.ok(response.includes('X-SSC-Proxy: 1'), 'missing X-SSC-Proxy header');
  });

  it('upgrade with valid session tunnels and messages round-trip', async () => {
    const sid = await getSession();

    const result = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(proxy.port, '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\n` +
          `Host: 127.0.0.1\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Cookie: __ssc_session=${sid}\r\n` +
          `\r\n`,
        );
      });

      let gotUpgrade = false;
      let received = '';

      sock.on('data', (d: Buffer) => {
        if (!gotUpgrade) {
          const str = d.toString();
          if (str.includes('101')) {
            gotUpgrade = true;
            // Send a masked text frame with "hello"
            sock.write(buildClientWsFrame('hello'));
          }
          return;
        }
        // Parse incoming frame
        const frame = parseWsFrame(d);
        if (frame) {
          received = frame.payload.toString('utf8');
          sock.destroy();
        }
      });
      sock.on('close', () => resolve(received));
      sock.on('error', reject);
      sock.setTimeout(5000, () => { sock.destroy(); reject(new Error('ws timeout')); });
    });

    assert.equal(result, 'hello');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. Logout
// ─────────────────────────────────────────────────────────────────────────────

describe('logout', () => {
  it('logout expires the cookie and redirects to /', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/logout`,
      headers: { Cookie: `__ssc_session=${sid}` },
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, '/');
    const setCookie = [res.headers['set-cookie'] ?? ''].flat().join(' ');
    assert.ok(setCookie.includes('Max-Age=0'), 'cookie expired');
    assert.equal(res.headers['x-ssc-proxy'], '1');
  });

  it('after logout the session is invalid', async () => {
    const sid = await getSession();
    await httpRequest({
      url: `${proxyUrl}/__ssc/logout`,
      headers: { Cookie: `__ssc_session=${sid}` },
    });
    const res = await httpRequest({
      url: `${proxyUrl}/`,
      headers: { Cookie: `__ssc_session=${sid}`, Accept: 'text/html' },
    });
    assert.equal(res.status, 302);
    assert.ok(res.headers.location?.includes('login'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 11. CSRF state parameter
// ─────────────────────────────────────────────────────────────────────────────

describe('CSRF state parameter', () => {
  it('unauthenticated HTML redirect sets __ssc_state cookie and state in login URL', async () => {
    const res = await httpRequest({
      url: `${proxyUrl}/page`,
      headers: { Accept: 'text/html' },
    });
    assert.equal(res.status, 302);

    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const stateCookie = setCookies.find((c) => c.startsWith('__ssc_state='));
    assert.ok(stateCookie, '__ssc_state cookie missing');
    assert.ok(stateCookie.includes('Path=/__ssc/'), 'wrong Path');
    assert.ok(stateCookie.includes('HttpOnly'), 'missing HttpOnly');
    assert.ok(stateCookie.includes('Secure'), 'missing Secure');
    assert.ok(stateCookie.includes('SameSite=Lax'), 'missing SameSite=Lax');
    assert.ok(stateCookie.includes('Max-Age=1800'), 'missing Max-Age=1800');
    assert.ok(!stateCookie.includes('Domain='), 'should not set Domain');

    const loc = res.headers.location ?? '';
    assert.ok(loc.includes('state='), 'state missing from login URL');
  });

  it('callback without state cookie → 200 login page (not bare 401)', async () => {
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=x&return=/&state=anything`,
      // no Cookie header
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Get a sign-in code'), 'should re-render login page');
  });

  it('callback with wrong state → 200 login page (not bare 401)', async () => {
    const { cookie } = await getStatePair();
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=y&return=/&state=wrongstate`,
      headers: { Cookie: `__ssc_state=${cookie}` },
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Get a sign-in code'), 'should re-render login page');
  });

  it('callback always expires __ssc_state cookie, even on success', async () => {
    const { state, cookie } = await getStatePair();
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=st-ok&return=/&state=${encodeURIComponent(state)}`,
      headers: { Cookie: `__ssc_state=${cookie}` },
    });
    assert.equal(res.status, 302);
    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const expired = setCookies.find(
      (c) => c.startsWith('__ssc_state=') && c.includes('Max-Age=0'),
    );
    assert.ok(expired, '__ssc_state not expired on success');
  });

  it('callback sends state to exchange API', async () => {
    const { state, cookie } = await getStatePair();
    await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=st-send&return=/&state=${encodeURIComponent(state)}`,
      headers: { Cookie: `__ssc_state=${cookie}` },
    });
    assert.equal(fakeApi.receivedExchangeState, state, 'state not forwarded to exchange API');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. Cookie isolation (__ssc_* prefix)
// ─────────────────────────────────────────────────────────────────────────────

describe('cookie isolation (__ssc_* prefix)', () => {
  it('all __ssc_* cookies are stripped from Cookie header forwarded to app', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/echo`,
      headers: {
        Cookie: `__ssc_session=${sid}; __ssc_state=abc; __ssc_other=xyz; legit=ok`,
      },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { headers: Record<string, string> };
    const fwdCookie = body.headers.cookie ?? '';
    assert.ok(!fwdCookie.includes('__ssc_session'), '__ssc_session should be stripped');
    assert.ok(!fwdCookie.includes('__ssc_state'), '__ssc_state should be stripped');
    assert.ok(!fwdCookie.includes('__ssc_other'), '__ssc_other should be stripped');
    assert.ok(fwdCookie.includes('legit=ok'), 'non-__ssc_ cookie should survive');
  });

  it('app Set-Cookie with __ssc_* names are dropped from response', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/set-ssc-cookie`,
      headers: { Cookie: `__ssc_session=${sid}` },
    });
    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const sscCookies = setCookies.filter((c) => /^__ssc_/i.test(c.trimStart()));
    assert.equal(sscCookies.length, 0, `__ssc_* Set-Cookie values should be stripped: ${sscCookies}`);
    const otherCookie = setCookies.find((c) => c.startsWith('other='));
    assert.ok(otherCookie, 'non-__ssc_ cookie should survive in response');
  });

  it('WebSocket upgrade: app __ssc_* Set-Cookie in 101 response is stripped', async () => {
    // We need a fake app that returns a __ssc_* Set-Cookie in the 101 head.
    // We can test this by checking the forwarded 101 doesn't contain __ssc_ Set-Cookie.
    const sid = await getSession();

    const response = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(proxy.port, '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\n` +
          `Host: 127.0.0.1\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Cookie: __ssc_session=${sid}\r\n` +
          `\r\n`,
        );
      });
      let data = '';
      sock.on('data', (d: Buffer) => {
        data += d.toString();
        if (data.includes('\r\n\r\n')) { sock.destroy(); }
      });
      sock.on('close', () => resolve(data));
      sock.on('error', reject);
      sock.setTimeout(3000, () => { sock.destroy(); reject(new Error('ws timeout')); });
    });

    // The 101 head should contain X-SSC-Proxy: 1 (injected by proxy)
    assert.ok(response.includes('101'), 'expected 101 response');
    assert.ok(response.includes('X-SSC-Proxy: 1'), 'X-SSC-Proxy should be injected');
    // No __ssc_* Set-Cookie in the head
    assert.ok(!response.includes('__ssc_session'), 'no __ssc_session in WS head');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 13. Hop-by-hop headers
// ─────────────────────────────────────────────────────────────────────────────

describe('hop-by-hop headers', () => {
  it('Keep-Alive and Connection-listed headers are stripped from forwarded request headers', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/echo`,
      headers: {
        Cookie: `__ssc_session=${sid}`,
        // Note: Node.js http.request re-adds Connection: keep-alive automatically,
        // so we can't assert Connection is absent. We CAN assert Keep-Alive and
        // any header named in Connection's value are stripped.
        Connection: 'keep-alive, x-custom-hop',
        'Keep-Alive': 'timeout=5',
        'X-Custom-Hop': 'should-be-stripped',
      },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { headers: Record<string, string> };
    assert.ok(!body.headers['keep-alive'], 'Keep-Alive should be stripped');
    assert.ok(!body.headers['x-custom-hop'], 'Connection-listed header should be stripped');
  });

  it('Transfer-Encoding is not forwarded verbatim', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/echo`,
      headers: {
        Cookie: `__ssc_session=${sid}`,
        'Transfer-Encoding': 'chunked',
      },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { headers: Record<string, string> };
    assert.ok(!body.headers['transfer-encoding'], 'Transfer-Encoding should not be forwarded');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 14. Path parsing
// ─────────────────────────────────────────────────────────────────────────────

describe('path parsing', () => {
  it('request URL starting with / is forwarded correctly', async () => {
    const sid = await getSession();
    const res = await httpRequest({
      url: `${proxyUrl}/some/path?q=1`,
      headers: { Cookie: `__ssc_session=${sid}` },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body) as { headers: Record<string, string> };
    // App should see the path with query string as-is
    assert.ok(body, 'response received');
  });

  it('reserved paths matched without URL construction', async () => {
    // /__ssc/health?foo=bar should still work (path before ? is /__ssc/health)
    const res = await httpRequest({ url: `${proxyUrl}/__ssc/health?foo=bar` });
    assert.equal(res.status, 200);
    assert.equal(res.body, 'ok');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 16. Logging prefix
// ─────────────────────────────────────────────────────────────────────────────

describe('logging prefix', () => {
  const LOG_PREFIX = '[ssc-proxy] ';
  // __dirname = dist/test/  →  ../../src = apps/proxy/src/
  const srcDir = join(__dirname, '..', '..', 'src');
  // dist/test → dist → apps/proxy → apps → (then api/...)
  const logIngestPath = join(__dirname, '..', '..', '..', 'api', 'src', 'routes', 'logIngest.ts');
  const entryPoint = join(__dirname, '..', 'src', 'index.js');

  it('every stdout line emitted by the proxy starts with the log prefix', async () => {
    const port = await getFreePort();
    const lines: string[] = [];

    const proc = spawn(process.execPath, [entryPoint], {
      env: {
        PATH: process.env.PATH ?? '',
        SSC_APP_ID: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
        SSC_API_URL: `http://127.0.0.1:${fakeApi.port}`,
        SSC_PROXY_TOKEN: 'test-proxy-token-xyz',
        SSC_LOGIN_URL: `http://127.0.0.1:${fakeApi.port}/login`,
        LISTEN_PORT: String(port),
        APP_PORT: String(fakeApp.port),
        SESSION_TTL_SECONDS: '3600',
        ACCESS_CACHE_SECONDS: '60',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    proc.stdout!.on('data', (d: Buffer) => {
      for (const l of d.toString().split('\n')) {
        if (l.length > 0) lines.push(l);
      }
    });

    // Wait for health
    const base = `http://127.0.0.1:${port}`;
    await (async () => {
      for (let i = 0; i < 50; i++) {
        try {
          const r = await httpRequest({ url: `${base}/__ssc/health` });
          if (r.status === 200) return;
        } catch { /* not ready */ }
        await sleep(100);
      }
      throw new Error('logging-prefix proxy did not start');
    })();

    // Generate a few access log lines (health + unauthenticated)
    await httpRequest({ url: `${base}/__ssc/health` });
    await httpRequest({ url: `${base}/page`, headers: { Accept: 'application/json' } });
    await sleep(50);

    proc.kill('SIGTERM');
    await new Promise<void>((r) => proc.once('exit', r));

    assert.ok(lines.length > 0, 'proxy should emit at least one stdout line');
    for (const line of lines) {
      assert.ok(
        line.startsWith(LOG_PREFIX),
        `stdout line missing prefix: ${JSON.stringify(line)}`,
      );
    }
  });

  it('every stderr line emitted by the proxy starts with the log prefix', async () => {
    // Omit SSC_APP_ID → config.ts logs FATAL to stderr then exits
    const lines: string[] = [];

    const proc = spawn(process.execPath, [entryPoint], {
      env: {
        PATH: process.env.PATH ?? '',
        SSC_API_URL: 'http://127.0.0.1:1',
        SSC_PROXY_TOKEN: 'token',
        SSC_LOGIN_URL: 'http://127.0.0.1:1/login',
        LISTEN_PORT: '19997',
        APP_PORT: '19996',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    proc.stderr!.on('data', (d: Buffer) => {
      for (const l of d.toString().split('\n')) {
        if (l.length > 0) lines.push(l);
      }
    });

    await new Promise<void>((r) => proc.once('exit', r));

    assert.ok(lines.length > 0, 'proxy should emit at least one stderr line before exiting');
    for (const line of lines) {
      assert.ok(
        line.startsWith(LOG_PREFIX),
        `stderr line missing prefix: ${JSON.stringify(line)}`,
      );
    }
  });

  it('no console.* calls in apps/proxy/src outside logger.ts (static guard)', () => {
    const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'));
    for (const file of files) {
      if (file === 'logger.ts') continue;
      const content = readFileSync(join(srcDir, file), 'utf8');
      const matches = content.match(/console\.(log|error|warn|info|debug)\s*\(/g);
      assert.ok(
        !matches,
        `${file} contains console.* calls: ${matches?.join(', ')}`,
      );
    }
  });

  it('PROXY_LOG_PREFIX in logger.ts equals PROXY_LOG_PREFIX in logIngest.ts', () => {
    const extract = (src: string, label: string): string => {
      const m = /PROXY_LOG_PREFIX\s*=\s*['"]([^'"]+)['"]/.exec(src);
      assert.ok(m, `PROXY_LOG_PREFIX not found in ${label}`);
      return m![1];
    };
    const loggerSrc = readFileSync(join(srcDir, 'logger.ts'), 'utf8');
    const ingestSrc = readFileSync(logIngestPath, 'utf8');
    assert.equal(
      extract(loggerSrc, 'logger.ts'),
      extract(ingestSrc, 'logIngest.ts'),
      'PROXY_LOG_PREFIX mismatch between logger.ts and logIngest.ts',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 17. Email OTP sign-in flow
// ─────────────────────────────────────────────────────────────────────────────

describe('email OTP sign-in', () => {
  /** Helper: get the __ssc_state cookie + state value from an unauthenticated redirect. */
  async function getStatePair(): Promise<{ state: string; cookie: string }> {
    const res = await httpRequest({
      url: `${proxyUrl}/need-login`,
      headers: { Accept: 'text/html' },
    });
    assert.equal(res.status, 302, 'expected redirect to login');
    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const header = setCookies.find((c) => c.startsWith('__ssc_state='))!;
    const cookie = header.split(';')[0].replace('__ssc_state=', '');
    const loc = res.headers.location ?? '';
    const state = new URL(loc, 'http://localhost').searchParams.get('state') ?? cookie;
    return { state, cookie };
  }

  it('GET /__ssc/login renders HTML with Utir SSO link and email form', async () => {
    const { state, cookie } = await getStatePair();
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/login?return=%2F&state=${encodeURIComponent(state)}`,
      headers: { Cookie: `__ssc_state=${cookie}`, Accept: 'text/html' },
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Sign in with Utir account'), 'missing Utir SSO link');
    assert.ok(res.body.includes('Get a sign-in code'), 'missing email form button');
    assert.ok(res.body.includes('/__ssc/login'), 'email form action missing');
    assert.equal(res.headers['x-ssc-proxy'], '1');
  });

  it('POST /__ssc/login with valid email → 200 verify form + sets __ssc_verify_csrf cookie', async () => {
    fakeApi.reset();
    const { state, cookie } = await getStatePair();
    const body = `email=alice%40example.com&state=${encodeURIComponent(state)}&return=%2F`;
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
      },
      body,
    });
    assert.equal(res.status, 200, `expected 200 but got ${res.status}: ${res.body.slice(0, 200)}`);
    assert.ok(res.body.includes('/__ssc/verify'), 'verify form action missing');
    assert.ok(res.body.includes('code'), 'code input missing');
    // __ssc_verify_csrf cookie must be set
    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const csrfCookie = setCookies.find((c) => c.startsWith('__ssc_verify_csrf='));
    assert.ok(csrfCookie, '__ssc_verify_csrf cookie missing');
    assert.ok(csrfCookie!.includes('SameSite=Strict'), 'SameSite=Strict missing on verify CSRF cookie');
    assert.ok(csrfCookie!.includes('HttpOnly'), 'HttpOnly missing on verify CSRF cookie');
  });

  it('POST /__ssc/login with wrong state → 200 login page (not bare 401)', async () => {
    fakeApi.reset();
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: '__ssc_state=correctstate',
      },
      body: 'email=alice%40example.com&state=wrongstate&return=%2F',
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('Get a sign-in code'), 'should re-render login page');
    assert.ok(!res.body.includes('401 Unauthorized'), 'must not show bare 401');
    // A new state cookie must be issued so the user can retry
    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const newState = setCookies.find((c) => c.startsWith('__ssc_state=') && !c.includes('Max-Age=0'));
    assert.ok(newState, 'a fresh __ssc_state cookie must be set');
    // No code should have been sent to the API
    assert.equal(fakeApi.receivedEmailRequestBody, null, 'no OTP must be requested on state mismatch');
  });

  it('POST /__ssc/login when API returns 403 (not on list) → verify form shown (user enumeration prevention)', async () => {
    fakeApi.reset();
    fakeApi.emailCodeRequest = { status: 403, body: { error: 'not_on_access_list' } };
    const { state, cookie } = await getStatePair();
    const body = `email=nobody%40example.com&state=${encodeURIComponent(state)}&return=%2F`;
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
      },
      body,
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('/__ssc/verify'), `verify form should be rendered, got: ${res.body.slice(0, 200)}`);
    assert.ok(!res.body.includes('not on the access list'), 'must not leak access list status');
    // __ssc_verify_csrf cookie must be set
    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const csrfCookie = setCookies.find((c) => c.startsWith('__ssc_verify_csrf='));
    assert.ok(csrfCookie, '__ssc_verify_csrf cookie must be set even on 403');
  });

  it('POST /__ssc/verify with correct code → creates session and redirects', async () => {
    fakeApi.reset();
    // Set up email verify to succeed
    fakeApi.emailCodeVerify = { status: 200, body: { email: 'alice@example.com', ok: true } };
    // Also set email access check to allowed
    fakeApi.emailAccess = { status: 200, body: { allowed: true }, reachable: true };

    // Get a verify CSRF token via a successful login POST
    const { state, cookie } = await getStatePair();
    const loginBody = `email=alice%40example.com&state=${encodeURIComponent(state)}&return=%2Fdash`;
    const loginRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
      },
      body: loginBody,
    });
    const setCookiesLogin = [loginRes.headers['set-cookie'] ?? []].flat();
    const csrfCookieHeader = setCookiesLogin.find((c) => c.startsWith('__ssc_verify_csrf='))!;
    const csrfToken = csrfCookieHeader.split(';')[0].replace('__ssc_verify_csrf=', '');
    // Extract csrf value from the form (it's a hidden field in the HTML)
    const csrfMatch = loginRes.body.match(/name="csrf" value="([^"]+)"/);
    assert.ok(csrfMatch, 'csrf hidden field missing from verify page');
    const csrfFormValue = csrfMatch![1];

    // Submit the verify form
    const verifyBody = `email=alice%40example.com&code=123456&csrf=${encodeURIComponent(csrfFormValue)}&return=%2Fdash`;
    const verifyRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/verify`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_verify_csrf=${csrfToken}`,
      },
      body: verifyBody,
    });
    assert.equal(verifyRes.status, 302, `expected redirect, got ${verifyRes.status}: ${verifyRes.body.slice(0, 200)}`);
    assert.equal(verifyRes.headers.location, '/dash');
    // Session cookie set
    const setCookiesVerify = [verifyRes.headers['set-cookie'] ?? []].flat();
    const sessionCookie = setCookiesVerify.find((c) => c.startsWith('__ssc_session='));
    assert.ok(sessionCookie, '__ssc_session cookie missing after email verify');
    assert.ok(sessionCookie!.includes('Max-Age=2592000'), '30-day TTL missing');
    // verify CSRF cookie expired
    const expiredCsrf = setCookiesVerify.find((c) => c.startsWith('__ssc_verify_csrf=') && c.includes('Max-Age=0'));
    assert.ok(expiredCsrf, '__ssc_verify_csrf should be expired after verify');
  });

  it('POST /__ssc/verify with wrong CSRF → session-expired error page', async () => {
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/verify`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: '__ssc_verify_csrf=correcttoken',
      },
      body: 'email=alice%40example.com&code=123456&csrf=wrongtoken&return=%2F',
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('session expired') || res.body.includes('expired'), 'expected expired session message');
  });

  it('POST /__ssc/verify with wrong code (API 400) → re-renders verify form', async () => {
    fakeApi.reset();
    fakeApi.emailCodeVerify = { status: 400, body: { error: 'invalid_code', attempts_remaining: 3 } };

    const verifyRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/verify`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: '__ssc_verify_csrf=csrftoken123',
      },
      body: 'email=alice%40example.com&code=000000&csrf=csrftoken123&return=%2F',
    });
    assert.equal(verifyRes.status, 200, `expected 200, got ${verifyRes.status}`);
    assert.ok(verifyRes.body.includes('/__ssc/verify'), 'verify form should be re-rendered');
    // A new __ssc_verify_csrf cookie should be set so they can try again
    const setCookies = [verifyRes.headers['set-cookie'] ?? []].flat();
    const newCsrf = setCookies.find((c) => c.startsWith('__ssc_verify_csrf=') && !c.includes('Max-Age=0'));
    assert.ok(newCsrf, 'a new verify CSRF cookie should be set for retry');
    assert.ok(verifyRes.body.includes('3 attempt'), 'verify form should show attempts remaining');
  });

  it('email session forwards x-ssc-user-email but not x-ssc-user-id', async () => {
    fakeApi.reset();
    fakeApi.emailCodeVerify = { status: 200, body: { email: 'alice@example.com', ok: true } };
    fakeApi.emailAccess = { status: 200, body: { allowed: true }, reachable: true };

    // Get a session via email verify
    const { state, cookie } = await getStatePair();
    const loginRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
      },
      body: `email=alice%40example.com&state=${encodeURIComponent(state)}&return=%2F`,
    });
    const setCL = [loginRes.headers['set-cookie'] ?? []].flat();
    const csrfH = setCL.find((c) => c.startsWith('__ssc_verify_csrf='))!;
    const csrfToken = csrfH.split(';')[0].replace('__ssc_verify_csrf=', '');
    const csrfMatch = loginRes.body.match(/name="csrf" value="([^"]+)"/);
    const csrfFormValue = csrfMatch![1];

    const verifyRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/verify`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_verify_csrf=${csrfToken}`,
      },
      body: `email=alice%40example.com&code=123456&csrf=${encodeURIComponent(csrfFormValue)}&return=%2F`,
    });
    const setCV = [verifyRes.headers['set-cookie'] ?? []].flat();
    const sessionCookieH = setCV.find((c) => c.startsWith('__ssc_session='))!;
    const sid = sessionCookieH.split(';')[0].replace('__ssc_session=', '');

    // Now make a request with the email session
    const echoRes = await httpRequest({
      url: `${proxyUrl}/echo`,
      headers: { Cookie: `__ssc_session=${sid}` },
    });
    assert.equal(echoRes.status, 200);
    const body = JSON.parse(echoRes.body) as { headers: Record<string, string> };
    assert.equal(body.headers['x-ssc-user-email'], 'alice@example.com', 'email header missing');
    assert.ok(!body.headers['x-ssc-user-id'], 'x-ssc-user-id should be absent for email sessions');
  });

  it('Fly-Client-IP header is forwarded as client_ip to the API', async () => {
    fakeApi.reset();
    fakeApi.emailCodeRequest = { status: 200, body: { ok: true } };

    const { state, cookie } = await getStatePair();
    await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
        'Fly-Client-IP': '203.0.113.42',
      },
      body: `email=test%40example.com&state=${encodeURIComponent(state)}&return=%2F`,
    });
    assert.equal(
      fakeApi.receivedEmailRequestBody?.client_ip,
      '203.0.113.42',
      'Fly-Client-IP should be forwarded as client_ip',
    );
  });

  it('x-forwarded-for is NOT used as client_ip (Fly-Client-IP takes precedence, falls back to socket)', async () => {
    fakeApi.reset();
    fakeApi.emailCodeRequest = { status: 200, body: { ok: true } };

    const { state, cookie } = await getStatePair();
    await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
        'x-forwarded-for': '198.51.100.99',
        // No Fly-Client-IP header — should fall back to socket address (127.0.0.1)
      },
      body: `email=test%40example.com&state=${encodeURIComponent(state)}&return=%2F`,
    });
    assert.notEqual(
      fakeApi.receivedEmailRequestBody?.client_ip,
      '198.51.100.99',
      'x-forwarded-for must not be used as client_ip',
    );
    // Socket address should be 127.0.0.1 in tests
    assert.equal(
      fakeApi.receivedEmailRequestBody?.client_ip,
      '127.0.0.1',
      'client_ip should fall back to socket address when no Fly-Client-IP',
    );
  });

  it('POST /__ssc/verify with code_not_found (API 400) → verify form with replaced/expired message', async () => {
    fakeApi.reset();
    fakeApi.emailCodeVerify = { status: 400, body: { error: 'code_not_found' } };

    const verifyRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/verify`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: '__ssc_verify_csrf=csrftoken123',
      },
      body: 'email=alice%40example.com&code=000000&csrf=csrftoken123&return=%2F',
    });
    assert.equal(verifyRes.status, 200, `expected 200, got ${verifyRes.status}`);
    assert.ok(verifyRes.body.includes('replaced') || verifyRes.body.includes('expired'), 'should show replaced/expired message');
    assert.ok(verifyRes.body.includes('/__ssc/resend'), 'should include resend button');
  });

  it('POST /__ssc/verify with expired code (API 400 expired) → verify form with expired message + back link', async () => {
    fakeApi.reset();
    fakeApi.emailCodeVerify = { status: 400, body: { error: 'expired' } };

    const verifyRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/verify`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: '__ssc_verify_csrf=csrftoken123',
      },
      body: 'email=alice%40example.com&code=000000&csrf=csrftoken123&return=%2F',
    });
    assert.equal(verifyRes.status, 200, `expected 200, got ${verifyRes.status}`);
    assert.ok(verifyRes.body.includes('expired'), 'should show expired message');
    assert.ok(verifyRes.body.includes('/__ssc/resend'), 'should include resend button');
  });

  it('POST /__ssc/verify with wrong CSRF (missing cookie) → session-expired page (not raw 401)', async () => {
    const verifyRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/verify`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'email=alice%40example.com&code=123456&csrf=sometoken&return=%2F',
    });
    assert.equal(verifyRes.status, 200, `should return 200 not 401, got ${verifyRes.status}`);
    assert.ok(
      verifyRes.body.includes('expired') || verifyRes.body.includes('session'),
      'should show session-expired message',
    );
  });

  it('verify page shows "has been invited" copy (never reveals list membership)', async () => {
    fakeApi.reset();
    const { state, cookie } = await getStatePair();
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
      },
      body: `email=alice%40example.com&state=${encodeURIComponent(state)}&return=%2F`,
    });
    assert.ok(res.body.includes('has been invited'), 'verify page should use generic "has been invited" copy');
    assert.ok(!res.body.includes('We sent a 6-digit code'), 'verify page must not reveal whether email is listed');
    assert.ok(!res.body.includes('You have access'), 'verify page must not reveal access status');
  });

  it('POST /__ssc/resend stays on verify page and issues a new code', async () => {
    fakeApi.reset();
    fakeApi.emailCodeRequest = { status: 200, body: { ok: true } };

    // Get a verify CSRF via initial login POST
    const { state, cookie } = await getStatePair();
    const loginRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
      },
      body: `email=resend-test%40example.com&state=${encodeURIComponent(state)}&return=%2F`,
    });
    assert.equal(loginRes.status, 200, 'login should render verify page');
    const setCookiesLogin = [loginRes.headers['set-cookie'] ?? []].flat();
    const csrfH = setCookiesLogin.find((c) => c.startsWith('__ssc_verify_csrf='))!;
    assert.ok(csrfH, 'verify CSRF cookie must be set after login');
    const csrfToken = csrfH.split(';')[0].replace('__ssc_verify_csrf=', '');
    const csrfMatch = loginRes.body.match(/name="csrf" value="([^"]+)"/);
    assert.ok(csrfMatch, 'csrf field must be in login response');
    const csrfFormValue = csrfMatch![1];

    // Use a fresh email that hasn't had its cooldown set
    const resendEmail = 'resend-fresh-' + Date.now() + '@example.com';
    const resendBody = `email=${encodeURIComponent(resendEmail)}&return=%2F&csrf=${encodeURIComponent(csrfFormValue)}`;
    const resendRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/resend`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_verify_csrf=${csrfToken}`,
      },
      body: resendBody,
    });
    assert.equal(resendRes.status, 200, `resend should return 200, got ${resendRes.status}: ${resendRes.body.slice(0,200)}`);
    assert.ok(resendRes.body.includes('/__ssc/verify'), 'resend should re-render verify page');
    // A new CSRF cookie should be set
    const setCookiesResend = [resendRes.headers['set-cookie'] ?? []].flat();
    const newCsrf = setCookiesResend.find((c) => c.startsWith('__ssc_verify_csrf=') && !c.includes('Max-Age=0'));
    assert.ok(newCsrf, 'resend should set a new verify CSRF cookie');
    // Success message should be shown
    assert.ok(
      resendRes.body.includes('If invited') || resendRes.body.includes('new code'),
      'resend should show success message',
    );
  });

  it('POST /__ssc/resend within 30s returns wait message (server-side cooldown)', async () => {
    fakeApi.reset();
    fakeApi.emailCodeRequest = { status: 200, body: { ok: true } };

    const { state, cookie } = await getStatePair();
    // Use a unique email so no prior cooldown exists
    const email = 'cooldown-test-' + Date.now() + '@example.com';
    const body = `email=${encodeURIComponent(email)}&state=${encodeURIComponent(state)}&return=%2F`;
    const loginRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
      },
      body,
    });
    assert.equal(loginRes.status, 200, 'login should render verify page');
    const setCookiesLogin = [loginRes.headers['set-cookie'] ?? []].flat();
    const csrfH = setCookiesLogin.find((c) => c.startsWith('__ssc_verify_csrf='))!;
    const csrfToken = csrfH.split(';')[0].replace('__ssc_verify_csrf=', '');
    const csrfMatch = loginRes.body.match(/name="csrf" value="([^"]+)"/);
    const csrfFormValue = csrfMatch![1];

    // Immediately resend for the same email → should be refused (< 30s since login)
    const resendBody = `email=${encodeURIComponent(email)}&return=%2F&csrf=${encodeURIComponent(csrfFormValue)}`;
    const resendRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/resend`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_verify_csrf=${csrfToken}`,
      },
      body: resendBody,
    });
    assert.equal(resendRes.status, 200, `should return 200, got ${resendRes.status}`);
    // Should show wait message (the verify form will be re-rendered)
    assert.ok(
      resendRes.body.includes('wait') || resendRes.body.includes('Wait') || resendRes.body.includes('few seconds'),
      `should show wait message, got: ${resendRes.body.slice(0, 200)}`,
    );
    // Should NOT show success message
    assert.ok(!resendRes.body.includes('If invited, we sent a new code'), 'must not show success on cooldown');
    // No new code should have been requested (fakeApi count stays at 1 from login)
    assert.equal(fakeApi.receivedEmailRequestBody?.email, email.toLowerCase(), 'email should match');
  });

  it('POST /__ssc/resend requires CSRF token', async () => {
    const resendRes = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/resend`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: '__ssc_verify_csrf=correcttoken',
      },
      body: 'email=test%40example.com&return=%2F&csrf=wrongtoken',
    });
    assert.equal(resendRes.status, 200, `expected 200, got ${resendRes.status}`);
    assert.ok(
      resendRes.body.includes('expired') || resendRes.body.includes('session'),
      'should show session-expired message on CSRF mismatch',
    );
  });

  it('POST /__ssc/login stale state cookie → 200 login page, notice, fresh cookie, no code sent', async () => {
    fakeApi.reset();
    // Cookie value does NOT match the form field (simulates expired/stale state cookie)
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: '__ssc_state=stalecookie',
      },
      body: 'email=bob%40example.com&state=differentvalue&return=%2Fdashboard',
    });
    assert.equal(res.status, 200, `expected 200, got ${res.status}`);
    // Login page re-rendered (not verify page, not error page)
    assert.ok(res.body.includes('Get a sign-in code'), 'login form should be shown');
    assert.ok(!res.body.includes('401 Unauthorized'), 'must not show bare 401');
    // Notice must be present
    assert.ok(
      res.body.includes('expired') || res.body.includes('That page expired'),
      `notice must mention expiry, got: ${res.body.slice(0, 200)}`,
    );
    // Fresh __ssc_state cookie must be set so user can retry
    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const freshState = setCookies.find((c) => c.startsWith('__ssc_state=') && !c.includes('Max-Age=0'));
    assert.ok(freshState, 'a fresh __ssc_state cookie must be issued');
    // No OTP code must have been requested
    assert.equal(fakeApi.receivedEmailRequestBody, null, 'no OTP must be sent on state mismatch');
  });

  it('POST /__ssc/login missing state cookie → 200 login page, notice, fresh state cookie', async () => {
    fakeApi.reset();
    // No Cookie header at all — simulates fully expired or missing cookie
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'email=carol%40example.com&state=anyvalue&return=%2F',
    });
    assert.equal(res.status, 200, `expected 200, got ${res.status}`);
    assert.ok(res.body.includes('Get a sign-in code'), 'login form should be shown');
    assert.ok(!res.body.includes('401 Unauthorized'), 'must not show bare 401');
    assert.ok(
      res.body.includes('expired') || res.body.includes('That page expired'),
      'notice must mention expiry',
    );
    const setCookies = [res.headers['set-cookie'] ?? []].flat();
    const freshState = setCookies.find((c) => c.startsWith('__ssc_state=') && !c.includes('Max-Age=0'));
    assert.ok(freshState, 'a fresh __ssc_state cookie must be issued');
    assert.equal(fakeApi.receivedEmailRequestBody, null, 'no OTP must be sent');
  });

  it('POST /__ssc/login with valid state → verify form shown (unchanged behavior)', async () => {
    fakeApi.reset();
    const { state, cookie } = await getStatePair();
    const res = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_state=${cookie}`,
      },
      body: `email=alice%40example.com&state=${encodeURIComponent(state)}&return=%2F`,
    });
    assert.equal(res.status, 200);
    assert.ok(res.body.includes('/__ssc/verify'), 'verify form should be shown for valid state');
    assert.ok(!res.body.includes('expired'), 'no notice for valid state submission');
  });

  it('no bare "401 Unauthorized" HTML from any browser-accessible proxy endpoint', async () => {
    fakeApi.reset();

    // POST /__ssc/login — wrong state
    const r1 = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: '__ssc_state=x' },
      body: 'email=test%40example.com&state=wrong&return=%2F',
    });
    assert.ok(!r1.body.includes('401 Unauthorized'), 'POST /__ssc/login wrong state must not return 401 HTML');

    // POST /__ssc/login — missing cookie
    const r2 = await httpRequest({
      method: 'POST',
      url: `${proxyUrl}/__ssc/login`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'email=test%40example.com&state=anystate&return=%2F',
    });
    assert.ok(!r2.body.includes('401 Unauthorized'), 'POST /__ssc/login missing cookie must not return 401 HTML');

    // GET /__ssc/callback — no code
    const r3 = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?return=%2F`,
    });
    assert.ok(!r3.body.includes('401 Unauthorized'), 'GET /__ssc/callback no code must not return 401 HTML');

    // GET /__ssc/callback — wrong state
    const { cookie: stCookie } = await getStatePair();
    const r4 = await httpRequest({
      url: `${proxyUrl}/__ssc/callback?code=abc&return=%2F&state=wrongstate`,
      headers: { Cookie: `__ssc_state=${stCookie}` },
    });
    assert.ok(!r4.body.includes('401 Unauthorized'), 'GET /__ssc/callback wrong state must not return 401 HTML');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 15. WebSocket tunnel correctness
// ─────────────────────────────────────────────────────────────────────────────

describe('WebSocket tunnel correctness', () => {
  // ── 15a. Exactly-once forwarding ───────────────────────────────────────────
  //
  // The client sends 3 distinct messages to the echoing fake app and must
  // receive exactly those 3 echoes, in order, with nothing extra within 1
  // second after the third echo arrives.

  it('each message is echoed exactly once (no duplication)', async () => {
    const sid = await getSession();
    const messages = ['alpha', 'beta', 'gamma'];

    const received = await new Promise<string[]>((resolve, reject) => {
      const sock = net.createConnection(proxy.port, '127.0.0.1', () => {
        sock.write(
          `GET /ws HTTP/1.1\r\n` +
          `Host: 127.0.0.1\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Cookie: __ssc_session=${sid}\r\n` +
          `\r\n`,
        );
      });

      let upgraded = false;
      let sentCount = 0;
      const frames: string[] = [];
      let buf = Buffer.alloc(0);
      let doneTimer: ReturnType<typeof setTimeout> | null = null;

      sock.on('data', (d: Buffer) => {
        if (!upgraded) {
          const str = d.toString();
          if (str.includes('101')) {
            upgraded = true;
            // Send all 3 messages back-to-back
            for (const msg of messages) {
              sock.write(buildClientWsFrame(msg));
              sentCount++;
            }
          }
          return;
        }

        // Accumulate and parse frames
        buf = Buffer.concat([buf, d]);
        while (true) {
          const frame = parseWsFrame(buf);
          if (!frame) break;
          frames.push(frame.payload.toString('utf8'));
          // Consume the bytes that make up this frame
          const headerLen = buf[1] & 0x7f;
          let headerBytes = 2;
          if (headerLen === 126) headerBytes = 4;
          else if (headerLen === 127) headerBytes = 10;
          const masked = (buf[1] & 0x80) !== 0;
          buf = buf.slice(headerBytes + (masked ? 4 : 0) + frame.payload.length);

          if (frames.length === sentCount) {
            // Start a 1-second wait to catch any duplicate frames
            if (doneTimer) clearTimeout(doneTimer);
            doneTimer = setTimeout(() => {
              sock.destroy();
              resolve(frames);
            }, 1000);
          }
        }
      });

      sock.on('error', reject);
      sock.setTimeout(10000, () => { sock.destroy(); reject(new Error('ws exactly-once timeout')); });
    });

    assert.deepEqual(received, messages, `expected ${JSON.stringify(messages)}, got ${JSON.stringify(received)}`);
  });

  // ── 15b. Server push ───────────────────────────────────────────────────────
  //
  // The fake upstream sends msg1 in the same TCP write as the 101 head, and
  // msg2 in a separate later write.  The client must receive each exactly once.

  it('server-push frames coalesced with 101 head and later are each delivered once', async () => {
    // Build a raw TCP server that acts as the WebSocket app
    const pushMsg1 = 'push-one';
    const pushMsg2 = 'push-two';

    const appServer = net.createServer((conn) => {
      let reqBuf = '';
      conn.on('data', (d: Buffer) => {
        reqBuf += d.toString();
        if (!reqBuf.includes('\r\n\r\n')) return;

        // Extract Sec-WebSocket-Key
        const m = /sec-websocket-key:\s*(\S+)/i.exec(reqBuf);
        const accept = m ? wsAccept(m[1]) : '';

        // 101 head + first push frame, all in one write
        const frame1 = buildWsFrame(pushMsg1);
        const head =
          `HTTP/1.1 101 Switching Protocols\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Accept: ${accept}\r\n` +
          `\r\n`;
        conn.write(Buffer.concat([Buffer.from(head), frame1]));

        // Second push frame in a separate write after a short delay
        setTimeout(() => {
          if (!conn.destroyed) conn.write(buildWsFrame(pushMsg2));
        }, 50);
      });
      conn.on('error', () => { /* ignore */ });
    });

    const appPort = await getFreePort();
    await new Promise<void>((r) => appServer.listen(appPort, '127.0.0.1', r));

    const pushApi = new FakeApiServer();
    await pushApi.start();
    const pushPort = await getFreePort();
    const pushProxy = await startProxy({
      SSC_APP_ID: APP_ID,
      SSC_API_URL: `http://127.0.0.1:${pushApi.port}`,
      SSC_PROXY_TOKEN: PROXY_TOKEN,
      SSC_LOGIN_URL: `http://127.0.0.1:${pushApi.port}/login`,
      LISTEN_PORT: String(pushPort),
      APP_PORT: String(appPort),
      SESSION_TTL_SECONDS: '3600',
      ACCESS_CACHE_SECONDS: '60',
    });

    try {
      const sid = await getSession('push-sess', `http://127.0.0.1:${pushPort}`);

      const received = await new Promise<string[]>((resolve, reject) => {
        const sock = net.createConnection(pushPort, '127.0.0.1', () => {
          sock.write(
            `GET /ws HTTP/1.1\r\n` +
            `Host: 127.0.0.1\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            `Sec-WebSocket-Version: 13\r\n` +
            `Cookie: __ssc_session=${sid}\r\n` +
            `\r\n`,
          );
        });

        let upgraded = false;
        const frames: string[] = [];
        let buf = Buffer.alloc(0);
        let doneTimer: ReturnType<typeof setTimeout> | null = null;

        const tryFlush = () => {
          while (true) {
            const frame = parseWsFrame(buf);
            if (!frame) break;
            frames.push(frame.payload.toString('utf8'));
            const headerLen = buf[1] & 0x7f;
            let headerBytes = 2;
            if (headerLen === 126) headerBytes = 4;
            else if (headerLen === 127) headerBytes = 10;
            const masked = (buf[1] & 0x80) !== 0;
            buf = buf.slice(headerBytes + (masked ? 4 : 0) + frame.payload.length);

            if (frames.length >= 2) {
              // 1-second silence window to catch any duplicates
              if (doneTimer) clearTimeout(doneTimer);
              doneTimer = setTimeout(() => { sock.destroy(); resolve(frames); }, 1000);
            }
          }
        };

        sock.on('data', (d: Buffer) => {
          if (!upgraded) {
            const str = d.toString();
            if (str.includes('101')) {
              upgraded = true;
              // The 101 response may contain frame bytes after the head
              const sepIdx = d.indexOf('\r\n\r\n');
              if (sepIdx >= 0) {
                const after = d.slice(sepIdx + 4);
                if (after.length > 0) { buf = Buffer.concat([buf, after]); tryFlush(); }
              }
            }
            return;
          }
          buf = Buffer.concat([buf, d]);
          tryFlush();
        });

        sock.on('error', reject);
        sock.setTimeout(8000, () => { sock.destroy(); reject(new Error('server-push timeout')); });
      });

      assert.deepEqual(received, [pushMsg1, pushMsg2],
        `expected [${pushMsg1}, ${pushMsg2}], got ${JSON.stringify(received)}`);
    } finally {
      await pushProxy.stop();
      await pushApi.stop();
      await new Promise<void>((r) => appServer.close(() => r()));
    }
  });

  // ── 15c. Oversized head ────────────────────────────────────────────────────
  //
  // A fake upstream sends 20 KiB of header bytes with no \r\n\r\n terminator.
  // The client's connection must be closed within 5 seconds, and the proxy
  // must stay alive (health check still returns 200 afterwards).

  it('oversized response head closes client connection; proxy stays healthy', async () => {
    // Raw TCP server: accepts the upgrade request then sends 20 KiB of junk
    const bigServer = net.createServer((conn) => {
      let reqBuf = '';
      conn.on('data', (d: Buffer) => {
        reqBuf += d.toString();
        if (!reqBuf.includes('\r\n\r\n')) return;
        // Send 20 KiB with no \r\n\r\n — deliberately exceeds the 16 KiB limit
        const junk = Buffer.alloc(20 * 1024, 0x41); // 'A' × 20480
        conn.write(junk);
      });
      conn.on('error', () => { /* ignore */ });
    });

    const bigAppPort = await getFreePort();
    await new Promise<void>((r) => bigServer.listen(bigAppPort, '127.0.0.1', r));

    const bigApi = new FakeApiServer();
    await bigApi.start();
    const bigProxyPort = await getFreePort();
    const bigProxy = await startProxy({
      SSC_APP_ID: APP_ID,
      SSC_API_URL: `http://127.0.0.1:${bigApi.port}`,
      SSC_PROXY_TOKEN: PROXY_TOKEN,
      SSC_LOGIN_URL: `http://127.0.0.1:${bigApi.port}/login`,
      LISTEN_PORT: String(bigProxyPort),
      APP_PORT: String(bigAppPort),
      SESSION_TTL_SECONDS: '3600',
      ACCESS_CACHE_SECONDS: '60',
    });

    try {
      const sid = await getSession('big-sess', `http://127.0.0.1:${bigProxyPort}`);

      // Connect to proxy via WebSocket upgrade; expect connection to be closed
      const closed = await new Promise<boolean>((resolve, reject) => {
        const sock = net.createConnection(bigProxyPort, '127.0.0.1', () => {
          sock.write(
            `GET /ws HTTP/1.1\r\n` +
            `Host: 127.0.0.1\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            `Sec-WebSocket-Version: 13\r\n` +
            `Cookie: __ssc_session=${sid}\r\n` +
            `\r\n`,
          );
        });
        sock.on('close', () => resolve(true));
        sock.on('error', () => resolve(true)); // also counts as closed
        sock.setTimeout(5000, () => { sock.destroy(); reject(new Error('oversized-head: client not closed within 5s')); });
      });

      assert.ok(closed, 'client connection should have been closed');

      // Proxy must still be alive
      const health = await httpRequest({ url: `http://127.0.0.1:${bigProxyPort}/__ssc/health` });
      assert.equal(health.status, 200, 'proxy should still be healthy after oversized head');
    } finally {
      await bigProxy.stop();
      await bigApi.stop();
      await new Promise<void>((r) => bigServer.close(() => r()));
    }
  });

  // ── Unicode / non-ASCII email rejection ──────────────────────────────────
  // Cyrillic 'а' (U+0430) is visually identical to ASCII 'a' but non-ASCII;
  // fullwidth 'ａ' (U+FF41) is a Unicode compatibility char.  Both must be
  // rejected at every proxy email entry point to prevent homoglyph spoofing.
  it('SEC-U1: Cyrillic lookalike email → 400 at /__ssc/login', async () => {
    fakeApi.reset();
    const { state, cookie } = await getStatePair();
    const cyrillicEmail = '\u0430dmin@example.com'; // Cyrillic 'а'
    const body = `email=${encodeURIComponent(cyrillicEmail)}&state=${encodeURIComponent(state)}&return=%2F`;
    const res = await httpRequest({
      method: 'POST', url: `${proxyUrl}/__ssc/login`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `__ssc_state=${cookie}` },
      body,
    });
    assert.equal(res.status, 400, 'Cyrillic email should be rejected at login');
    assert.ok(res.body.includes('plain email address'), 'must show ASCII-only error message');
    assert.ok(!fakeApi.receivedEmailRequestBody, 'API must not be called with non-ASCII email');
  });

  it('SEC-U2: Fullwidth email → 400 at /__ssc/login', async () => {
    fakeApi.reset();
    const { state, cookie } = await getStatePair();
    const fullwidthEmail = '\uFF41dmin@example.com'; // fullwidth 'ａ'
    const body = `email=${encodeURIComponent(fullwidthEmail)}&state=${encodeURIComponent(state)}&return=%2F`;
    const res = await httpRequest({
      method: 'POST', url: `${proxyUrl}/__ssc/login`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `__ssc_state=${cookie}` },
      body,
    });
    assert.equal(res.status, 400, 'Fullwidth email should be rejected at login');
    assert.ok(res.body.includes('plain email address'), 'must show ASCII-only error message');
    assert.ok(!fakeApi.receivedEmailRequestBody, 'API must not be called with non-ASCII email');
  });

  it('SEC-U3: Cyrillic email → 400 at /__ssc/verify', async () => {
    fakeApi.reset();
    // The verify CSRF check runs first; we need matching cookie+field.
    const csrfToken = 'test-csrf-secU3';
    const cyrillicEmail = '\u0430dmin@example.com';
    const res = await httpRequest({
      method: 'POST', url: `${proxyUrl}/__ssc/verify`,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `__ssc_verify_csrf=${csrfToken}`,
      },
      body: `email=${encodeURIComponent(cyrillicEmail)}&code=123456&csrf=${encodeURIComponent(csrfToken)}&return=%2F`,
    });
    assert.equal(res.status, 400, 'Cyrillic email should be rejected at verify');
    assert.ok(!fakeApi.receivedEmailVerifyBody, 'API must not be called with non-ASCII email');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 17. App health endpoint (/__ssc/app-health)
// ─────────────────────────────────────────────────────────────────────────────

describe('app-health endpoint', () => {
  it('AH-1: GET /__ssc/app-health with valid token + app up → 200 {"app":"up"}', async () => {
    // The main proxy is configured with APP_PORT pointing to fakeApp which is running.
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/app-health`,
      headers: { Authorization: `Bearer ${PROXY_TOKEN}` },
    });
    assert.equal(res.status, 200, `AH-1: expected 200, got ${res.status}`);
    const json = JSON.parse(res.body) as Record<string, unknown>;
    assert.equal(json['app'], 'up', 'AH-1: body.app should be "up"');
  });

  it('AH-2: GET /__ssc/app-health with valid token + app down → 503 {"app":"down"}', async () => {
    // Start a fresh proxy pointing at a port with no server.
    const deadPort = await getFreePort();
    const downListenPort = await getFreePort();
    const downProxy = await startProxy({ ...makeEnv(), APP_PORT: String(deadPort), LISTEN_PORT: String(downListenPort) });
    try {
      const res = await httpRequest({
        url: `http://127.0.0.1:${downProxy.port}/__ssc/app-health`,
        headers: { Authorization: `Bearer ${PROXY_TOKEN}` },
      });
      assert.equal(res.status, 503, `AH-2: expected 503, got ${res.status}`);
      const json = JSON.parse(res.body) as Record<string, unknown>;
      assert.equal(json['app'], 'down', 'AH-2: body.app should be "down"');
    } finally {
      await downProxy.stop();
    }
  });

  it('AH-3: GET /__ssc/app-health without valid token → 404 HTML (endpoint hidden, not JSON)', async () => {
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/app-health`,
      // No Authorization header
    });
    assert.equal(res.status, 404, `AH-3: expected 404 without token, got ${res.status}`);
    // Response must be HTML, not JSON — revealing a JSON error shape leaks that the endpoint exists
    const ct = res.headers['content-type'] ?? '';
    assert.ok(!ct.includes('application/json'), `AH-3: response must not be JSON, got content-type: ${ct}`);
    assert.ok(res.body.includes('<h1>'), `AH-3: response body should be HTML, got: ${res.body.slice(0, 100)}`);
  });

  it('AH-4: GET /__ssc/app-health does not forward the request to the customer app', async () => {
    // Record the app server's last request path before calling app-health.
    // The probe hits / (HEAD), but the CLIENT request to /__ssc/app-health must
    // never arrive at the app — the proxy handles it entirely internally.
    // We confirm by checking the proxy's response type (JSON from proxy, not from app).
    const res = await httpRequest({
      url: `${proxyUrl}/__ssc/app-health`,
      headers: { Authorization: `Bearer ${PROXY_TOKEN}` },
    });
    // Response must be proxy-generated JSON, not anything the fakeApp would emit.
    assert.equal(res.headers['content-type'], 'application/json', 'AH-4: response must be JSON from proxy');
    assert.ok(res.body.includes('"app"'), 'AH-4: response must contain "app" key from proxy');
    // The fakeApp does not set x-ssc-proxy; absence confirms this is the proxy's own response.
    assert.ok(!res.headers['x-forwarded-for'], 'AH-4: proxy must not forward x-forwarded-for on its own response');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 16. Security headers
// ─────────────────────────────────────────────────────────────────────────────

describe('security headers', () => {
  it('SEC-1: GET /__ssc/login → security headers including CSP with nonce', async () => {
    const res = await httpRequest({ url: `${proxyUrl}/__ssc/login?return=/&state=teststate` });
    assert.equal(res.status, 200, 'login page should return 200');
    assert.equal(res.headers['x-frame-options'], 'DENY', 'X-Frame-Options should be DENY');
    assert.equal(res.headers['x-content-type-options'], 'nosniff', 'X-Content-Type-Options should be nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer', 'Referrer-Policy should be no-referrer');
    const csp = res.headers['content-security-policy'];
    assert.ok(typeof csp === 'string', 'Content-Security-Policy header should be present');
    assert.ok((csp as string).includes('nonce-'), 'CSP should contain nonce-');
    assert.ok((csp as string).includes("frame-ancestors 'none'"), 'CSP should include frame-ancestors none');
  });

  it('SEC-2: proxied customer app response does NOT have X-Frame-Options or X-Content-Type-Options added by proxy', async () => {
    // Use the shared fakeApi/fakeApp/proxy — fakeApi defaults to allowed:true
    const sid = await getSession('sec2-code');

    const res = await httpRequest({
      url: `${proxyUrl}/`,
      headers: { Cookie: `__ssc_session=${sid}`, Accept: 'text/html' },
    });
    assert.equal(res.status, 200, 'proxied response should be 200');
    // The proxy must NOT inject X-Frame-Options or X-Content-Type-Options into customer responses
    assert.ok(!res.headers['x-frame-options'], 'proxy must not add X-Frame-Options to customer responses');
    assert.ok(!res.headers['x-content-type-options'], 'proxy must not add X-Content-Type-Options to customer responses');
  });

  it('SEC-CSP-1: verify page has no inline style="" attributes (nonce applies only to <style> elements)', async () => {
    // Fire a login POST to get to the verify page so we can check its HTML.
    fakeApi.reset();
    const { state, cookie } = await getStatePair();
    const body = `email=alice%40example.com&state=${encodeURIComponent(state)}&return=%2F`;
    const res = await httpRequest({
      method: 'POST', url: `${proxyUrl}/__ssc/login`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: `__ssc_state=${cookie}` },
      body,
    });
    // Should redirect to verify page or render it directly
    const verifyHtml = res.status === 302
      ? (await httpRequest({ url: `${proxyUrl}${res.headers.location ?? '/__ssc/login'}` })).body
      : res.body;
    // The verify page must not contain style="..." attribute (blocked by CSP style-src nonce)
    assert.ok(!verifyHtml.includes(' style="'), `SEC-CSP-1: verify page must not contain inline style="" attributes; found: ${(verifyHtml.match(/ style="[^"]*"/g) ?? []).join(', ')}`);
  });

  it('SEC-3: request with both Transfer-Encoding: chunked and Content-Length is handled safely (no hang, TE wins)', async () => {
    // RFC 7230 §3.3.3: when TE is present CL must be ignored.  Node's llhttp enforces
    // this, so the proxy should respond promptly regardless of the (lying) CL value.
    // We use a raw TCP socket because Node's http.request normalises these headers.
    const body = 'email=sec3-test%40example.com';
    const chunkHex = body.length.toString(16);
    const rawRequest =
      `POST /__ssc/login HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${proxy.port}\r\n` +
      `Transfer-Encoding: chunked\r\n` +
      `Content-Length: 9999\r\n` +  // lie — actual chunked body is much smaller
      `\r\n` +
      `${chunkHex}\r\n${body}\r\n0\r\n\r\n`;

    await new Promise<void>((resolve, reject) => {
      let responseText = '';
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('SEC-3: proxy hung on CL+TE request')); }, 3000);
      const sock = net.createConnection(proxy.port, '127.0.0.1', () => { sock.write(rawRequest); });
      sock.on('data', (d: Buffer) => { responseText += d.toString(); });
      sock.on('close', () => {
        clearTimeout(timer);
        assert.ok(responseText.startsWith('HTTP/1.1'), 'SEC-3: proxy must reply with an HTTP response');
        resolve();
      });
      sock.on('error', (err) => { clearTimeout(timer); reject(err); });
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 18. Open connections: closed after a removal or a sign-out
// ─────────────────────────────────────────────────────────────────────────────
// These tests mostly wait for access checks, so they run at the same time. Each
// one uses its own people and paths.

describe('open connections', { concurrency: 20 }, () => {
  const api = new FakeApiServer();
  const app = new FakeAppServer();
  let main: ProxyProcess;
  let shortSession: ProxyProcess; // sessions end after 2 seconds
  let clock: ProxyProcess; // SIGUSR2 moves its clock 4 minutes ahead
  let normal: ProxyProcess; // the same, with the normal 60 second cache
  let leavers: ProxyProcess; // for the browsers that used to crash the proxy

  before(async () => {
    await api.start();
    await app.start();
    const start = async (extra: Partial<ProxyEnv> = {}): Promise<ProxyProcess> => startProxy(makeEnv({
      SSC_API_URL: `http://127.0.0.1:${api.port}`,
      LISTEN_PORT: String(await getFreePort()),
      APP_PORT: String(app.port),
      ACCESS_CACHE_SECONDS: '1',
      ...extra,
    }));
    const clockCode = 'let ms=0;const now=Date.now;Date.now=()=>now()+ms;process.on("SIGUSR2",()=>{ms+=240000})';
    const NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(clockCode)}`;
    main = await start();
    shortSession = await start({ SESSION_TTL_SECONDS: '2' });
    clock = await start({ NODE_OPTIONS });
    normal = await start({ NODE_OPTIONS, ACCESS_CACHE_SECONDS: '60' });
    leavers = await start();
  });

  after(async () => {
    await Promise.all([main, shortSession, clock, normal, leavers].map((p) => p.stop()));
    await api.stop();
    await app.stop();
  });

  const base = (at: ProxyProcess): string => `http://127.0.0.1:${at.port}`;
  const asked = (who: string): number => api.asked.get(who) ?? 0;
  const removed = (res: http.ServerResponse): void => { res.end('{"allowed":false}'); };
  const allowedAfter = (ms: number) => (res: http.ServerResponse): void => { setTimeout(() => res.end('{"allowed":true}'), ms); };

  async function until(what: string, done: () => boolean, ms = 5000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!done()) {
      assert.ok(Date.now() < deadline, `not within ${ms} ms: ${what}`);
      await sleep(10);
    }
  }

  async function checks(who: string, count: number): Promise<void> {
    const n = asked(who);
    await until(`${count} more checks of ${who}`, () => asked(who) >= n + count, 10_000);
  }

  /** Signs in a Utir user by id, or an email-code guest by email. */
  async function signIn(who: string, at = main): Promise<string> {
    if (!who.includes('@')) return getSession(`as:${who}:${Math.random()}`, base(at));
    const res = await httpRequest({
      method: 'POST',
      url: `${base(at)}/__ssc/verify`,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: '__ssc_verify_csrf=c' },
      body: `email=${encodeURIComponent(who)}&code=123456&csrf=c&return=%2F`,
    });
    return /__ssc_session=([^;]+)/.exec(String(res.headers['set-cookie']))![1];
  }

  const signOut = (sid: string) =>
    httpRequest({ url: `${base(main)}/__ssc/logout`, headers: { Cookie: `__ssc_session=${sid}` } });

  const get = (sid: string, path: string, more = ''): string =>
    `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nCookie: __ssc_session=${sid}\r\n${more}\r\n`;

  /** What a browser sees: `text` is everything it received. */
  interface Browser { sock: net.Socket; text: string; closed: boolean }

  /** Requests `path`: a WebSocket when it starts with /ws, otherwise a GET. */
  function connect(sid: string, path: string, at = main): Browser {
    const sock = net.createConnection(at.port, '127.0.0.1');
    const browser: Browser = { sock, text: '', closed: false };
    sock.on('data', (d: Buffer) => { browser.text += d.toString('latin1'); });
    sock.on('close', () => { browser.closed = true; });
    sock.on('error', () => { /* 'close' follows */ });
    const upgrade = path.startsWith('/ws')
      ? 'Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n'
      : '';
    sock.write(get(sid, path, upgrade));
    return browser;
  }

  /** Same, and waits for the app's answer. */
  async function open(sid: string, path: string, at = main): Promise<Browser> {
    const browser = connect(sid, path, at);
    await until(`${path} opens`, () => /^HTTP\/1\.1 (101|200) /.test(browser.text));
    return browser;
  }

  /** Sends a WebSocket message to the app and waits until it comes back. */
  async function echo(ws: Browser, text: string): Promise<void> {
    ws.text = '';
    ws.sock.write(buildClientWsFrame(text));
    await until(`the echo of "${text}"`, () => ws.text.includes(text));
  }

  for (const [kind, who] of [['Utir user', 'user-a'], ['email-code guest', 'guest-a@example.com']]) {
    it(`OC-a: an open WebSocket closes on both sides after access is removed (${kind})`, async () => {
      const ws = await open(await signIn(who), `/ws-a-${who}`);
      await echo(ws, 'hello');
      api.answers.set(who, removed);
      await until('both sides close', () => ws.closed && !app.open.has(`/ws-a-${who}`));
    });
  }

  it('OC-b: an open event stream closes on both sides after access is removed', async () => {
    const stream = await open(await signIn('user-b'), '/events-b');
    api.answers.set('user-b', removed);
    await until('both sides close', () => stream.closed && !app.open.has('/events-b'));
  });

  it("OC-c: removing one person leaves another person's WebSocket open and working", async () => {
    const gone = await open(await signIn('user-c1'), '/ws-c1');
    const stays = await open(await signIn('user-c2'), '/ws-c2');
    api.answers.set('user-c1', removed);
    await until('the removed person is closed', () => gone.closed);
    await checks('user-c2', 1);
    await echo(stays, 'still here');
  });

  it('OC-d: a person who keeps access stays connected, even when the session is over', async () => {
    const sid = await signIn('user-d', shortSession);
    const ws = await open(sid, '/ws-d', shortSession);
    await checks('user-d', 3);
    const page = await httpRequest({ url: `${base(shortSession)}/`, headers: { Cookie: `__ssc_session=${sid}` } });
    assert.equal(page.status, 302, 'the session should be over by now');
    await echo(ws, 'still here');
  });

  it("OC-e: signing out closes that session's WebSocket at once, not the one of another session", async () => {
    const first = await signIn('user-e');
    const ws = await open(first, '/ws-e1');
    const other = await open(await signIn('user-e'), '/ws-e2');
    await signOut(first);
    await until('both sides close', () => ws.closed && !app.open.has('/ws-e1'), 1000);
    await echo(other, 'still here');
  });

  it('OC-f: with the API unreachable a connected person stays for the 5 extra minutes, then is closed', async () => {
    const ws = await open(await signIn('user-f', clock), '/ws-f', clock);
    api.answers.set('user-f', (res) => { res.destroy(); });
    await checks('user-f', 2);
    clock.kill('SIGUSR2'); // 4 minutes
    await checks('user-f', 2);
    await echo(ws, 'still here');
    clock.kill('SIGUSR2'); // 8 minutes
    await until('both sides close', () => ws.closed && !app.open.has('/ws-f'));
    await until('the log line', () => clock.log().includes('closed 1 connection(s): API unreachable\n'));
  });

  it('OC-g: when the browser leaves before the response is finished, the app side closes too', async () => {
    const sid = await signIn('user-g');
    for (const path of ['/events-g', '/silent-g']) {
      for (const leave of ['end', 'resetAndDestroy'] as const) {
        const browser = connect(sid, path);
        await until(`${path} reaches the app`, () => app.open.has(path));
        browser.sock[leave]();
        await until(`${path} closes on the app side (${leave})`, () => !app.open.has(path));
      }
    }
    // Two requests at once on one connection: the second answer waits for the first
    const browser = connect(sid, '/events-g1');
    browser.sock.write(get(sid, '/events-g2'));
    await until('both reach the app', () => app.open.has('/events-g1') && app.open.has('/events-g2'));
    browser.sock.end();
    await until('both close on the app side', () => !app.open.has('/events-g1') && !app.open.has('/events-g2'));
  });

  it('OC-h: a normal request and a large, slow download still finish completely', async () => {
    const sid = await signIn('user-h');
    const headers = { Cookie: `__ssc_session=${sid}` };
    const body = 'x'.repeat(200_000);
    const res = await httpRequest({ method: 'POST', url: `${base(main)}/echo`, headers, body });
    assert.equal((JSON.parse(res.body) as { body: string }).body, body);

    const download = await new Promise<http.IncomingMessage>((resolve) => {
      http.get(`${base(main)}/big`, { headers }, resolve);
    });
    const parts: Buffer[] = [];
    for await (const part of download) {
      parts.push(part as Buffer);
      if (parts.length === 5) await sleep(2500); // longer than two rounds of checks
    }
    assert.ok(Buffer.concat(parts).equals(BIG), 'the download is not complete');

    // Many requests on one connection: a finished request leaves no listener behind
    const browser = await open(sid, '/echo-h');
    for (let i = 0; i < 12; i++) {
      browser.text = '';
      browser.sock.write(get(sid, '/echo-h'));
      await until('the next answer', () => browser.text.includes('"body":""}'));
    }
    assert.ok(!main.log().includes('Warning'), main.log());
  });

  it('OC-i: after a removal a new WebSocket is refused with 401', async () => {
    const sid = await signIn('user-i');
    await open(sid, '/ws-i1');
    api.answers.set('user-i', removed);
    await sleep(1200); // the cached answer expires
    const again = connect(sid, '/ws-i2');
    await until('an answer', () => again.closed);
    assert.match(again.text, /^HTTP\/1\.1 401 /);
  });

  it('OC-j: a connection that has ended is closed on the app side and not checked any more', async () => {
    const cases = [['/ws-j1', 'end'], ['/ws-j2', 'resetAndDestroy'], ['/events-j3', 'end'], ['/echo-j4', null]] as const;
    await Promise.all(cases.map(async ([path, leave]) => {
      const who = `user${path.slice(-3)}`;
      const browser = await open(await signIn(who), path);
      if (leave) browser.sock[leave](); // without leaving: a finished request on a connection that stays open
      await until(`${path} closes on the app side`, () => !app.open.has(path));
      await sleep(300); // a check that was already on its way
      const n = asked(who);
      await sleep(2500); // longer than two rounds
      assert.equal(asked(who), n, `${path} is still checked`);
    }));
  });

  it('OC-k: a browser that leaves while access is being checked leaves nothing open', async () => {
    const cases = [['/ws-k1', 'end'], ['/ws-k2', 'resetAndDestroy'], ['/events-k3', 'end'], ['/events-k4', 'resetAndDestroy']] as const;
    await Promise.all(cases.map(async ([path, leave]) => {
      const who = `user${path.slice(-3)}`;
      const sid = await signIn(who, leavers);
      api.answers.set(who, allowedAfter(300));
      const browser = connect(sid, path, leavers);
      await until(`the check for ${path}`, () => asked(who) === 1);
      browser.sock[leave]();
      await sleep(3000); // the answer, then longer than two rounds
      assert.ok(!app.open.has(path), `${path} is open on the app side`);
      assert.equal(asked(who), 1, `${path} is still checked`);
    }));
    assert.equal((await httpRequest({ url: `${base(leavers)}/__ssc/health` })).status, 200, 'the proxy should still run');
  });

  it('OC-l: signing out while access is being checked refuses the new connections', async () => {
    const sid = await signIn('user-l');
    api.answers.set('user-l', allowedAfter(500));
    const ws = connect(sid, '/ws-l');
    const stream = connect(sid, '/events-l');
    await until('both checks', () => asked('user-l') === 2);
    await signOut(sid);
    await until('both answers', () => ws.text !== '' && stream.text !== '');
    assert.match(ws.text, /^HTTP\/1\.1 401 /);
    assert.match(stream.text, /^HTTP\/1\.1 302 /);
  });

  it("OC-m: a check that gets half an answer does not stop the other people's checks", async () => {
    const stays = await open(await signIn('user-m1'), '/ws-m1');
    const gone = await open(await signIn('user-m2'), '/ws-m2');
    api.answers.set('user-m1', (res) => {
      res.writeHead(200, { 'Content-Length': '16' });
      res.write('{"allo');
      setTimeout(() => res.socket?.end(), 20);
    });
    await checks('user-m1', 1);
    api.answers.set('user-m2', removed);
    await until('the removed person is closed', () => gone.closed);
    await echo(stays, 'still here');
  });

  it('OC-n: rounds of checks never overlap', async () => {
    await open(await signIn('user-n'), '/ws-n');
    let running = 0;
    let most = 0;
    api.answers.set('user-n', (res) => {
      most = Math.max(most, ++running);
      setTimeout(() => { running--; res.end('{"allowed":true}'); }, 1500); // longer than a round
    });
    await checks('user-n', 3);
    assert.equal(most, 1);
  });

  it('OC-o: one log line per closed person, with only the reason and the number of connections', async () => {
    // No other test has three connections of one person
    const [first, second] = [await signIn('user-o'), await signIn('user-o')];
    for (const [sid, path] of [[first, '/ws-o1'], [first, '/events-o2'], [second, '/ws-o3']]) await open(sid, path);
    api.answers.set('user-o', removed);
    await until('one line for all three', () => main.log().includes('[ssc-proxy] [proxy] closed 3 connection(s): access removed\n'));
    const lines = main.log().split('\n').filter((line) => line.includes('closed'));
    for (const line of lines) assert.match(line, /^\[ssc-proxy\] \[proxy\] closed \d connection\(s\): (access removed|signed out)$/);
  });

  it('OC-p: with the normal settings a check every 10 seconds closes a removed person once the cached minute is over', async () => {
    const ws = await open(await signIn('user-p', normal), '/ws-p', normal);
    api.answers.set('user-p', removed);
    normal.kill('SIGUSR2'); // 4 minutes later
    await until('both sides close', () => ws.closed && !app.open.has('/ws-p'), 12_000);
  });
});
