/**
 * Offline checks for the IMS sign-in backend. Nothing here touches the portal, so
 * `npm run check:ims` is safe to run anywhere.
 *
 * Covered: the session cookie (round trip, rejection, size cap, authenticated
 * encryption when IMS_SESSION_SECRET is set), the
 * binding between a request body and its cookie, id rotation across the login
 * boundary, cookie flags, fixed-window rate limiting, and the user-facing error
 * copy for failed logins and upstream failures.
 */

import assert from 'node:assert/strict';
import {
  encodeImsSession,
  IMS_COOKIE_NAME,
  IMS_SESSION_SECONDS,
  imsCookieOptions,
  readImsSession,
  rotateImsSession,
  sanitizePrintableHtml,
  sessionMatchesId,
  type ImsHttpSession,
} from '../lib/ims-http';
import { isCaptchaFailure, loginFailureMessage, safeUpstreamError } from '../lib/ims-auth-errors';
import { rateLimit } from '../lib/rate-limit';

function baseSession(): ImsHttpSession {
  return {
    id: 'session-1',
    cookies: { JSESSIONID: 'abc' },
    stage: 'login',
    loginUrl: 'https://www.imsnsit.org/imsnsit/student_login.php',
  };
}

// --- Session cookie: round trip -------------------------------------------
const session = baseSession();
const decoded = readImsSession(encodeImsSession(session));
assert.ok(decoded, 'a session round-trips through the cookie value');
assert.equal(decoded?.id, 'session-1', 'session id survives encoding');
assert.equal(decoded?.cookies.JSESSIONID, 'abc', 'portal cookies survive encoding');
assert.equal(decoded?.stage, 'login', 'stage survives encoding');

// --- Session cookie: rejection --------------------------------------------
assert.equal(readImsSession(undefined), null, 'no cookie means no session');
assert.equal(readImsSession('not-a-session'), null, 'garbage is rejected, not thrown');
assert.equal(
  readImsSession(Buffer.from('{"id":"x"}').toString('base64url')),
  null,
  'a payload missing required fields is rejected',
);
assert.equal(
  readImsSession(Buffer.from(JSON.stringify({ ...baseSession(), stage: 'admin' })).toString('base64url')),
  null,
  'an unknown stage is rejected',
);

// --- Session cookie: size cap ---------------------------------------------
assert.throws(
  () => encodeImsSession({ ...baseSession(), loginFields: { blob: 'x'.repeat(4000) } }),
  /too large/i,
  'an oversized session is refused rather than truncated',
);

// --- Body/cookie binding --------------------------------------------------
assert.equal(sessionMatchesId(session, 'session-1'), true, 'matching ids are accepted');
assert.equal(sessionMatchesId(session, 'session-2'), false, 'another session id is refused');
assert.equal(sessionMatchesId(session, undefined), false, 'a missing session id is refused');
assert.equal(sessionMatchesId(null, 'session-1'), false, 'a missing cookie is refused');

// --- Session fixation: rotation across login ------------------------------
const beforeRotation = session.id;
rotateImsSession(session);
assert.notEqual(session.id, beforeRotation, 'the id changes at the login boundary');
assert.equal(sessionMatchesId(session, beforeRotation), false, 'the pre-login id stops working');
assert.equal(session.cookies.JSESSIONID, 'abc', 'rotation keeps the portal cookies');
assert.equal(session.stage, 'login', 'rotation leaves the rest of the session alone');

// --- Cookie flags ---------------------------------------------------------
const options = imsCookieOptions();
assert.equal(options.httpOnly, true, 'the session cookie is HttpOnly');
assert.equal(options.sameSite, 'strict', 'the session cookie is SameSite=Strict');
assert.equal(options.path, '/api/ims', 'the cookie is scoped to the IMS routes');
// The browser cookie outlives a single login attempt on purpose: it stores the
// session id a refresh route can re-use (the server re-checks the payload), so
// it is a day-long cookie, not IMS_SESSION_SECONDS long.
assert.equal(options.maxAge, 12 * 60 * 60, 'the browser cookie keeps the session for the refresh window');
assert.equal(options.secure, process.env.NODE_ENV === 'production', 'Secure follows the deployment');
assert.equal(IMS_COOKIE_NAME, 'nsutnest_ims', 'the cookie name is unchanged');


// --- Rate limiting --------------------------------------------------------
const store = new Map();
const window = { limit: 3, windowMs: 60_000, now: 1_000 };
assert.equal(rateLimit('ip-a', window, store).allowed, true, 'first request is allowed');
assert.equal(rateLimit('ip-a', { ...window, now: 2_000 }, store).allowed, true, 'second is allowed');
assert.equal(rateLimit('ip-a', { ...window, now: 3_000 }, store).allowed, true, 'third is allowed');
const blocked = rateLimit('ip-a', { ...window, now: 4_000 }, store);
assert.equal(blocked.allowed, false, 'the fourth request in the window is blocked');
assert.ok(blocked.retryAfterSeconds > 0, 'a blocked request reports when to retry');
assert.equal(
  rateLimit('ip-b', { ...window, now: 4_000 }, store).allowed,
  true,
  'one client cannot use up another client’s allowance',
);
assert.equal(
  rateLimit('ip-a', { ...window, now: 61_001 }, store).allowed,
  true,
  'the window resets once it has passed',
);

// --- Login failure copy ---------------------------------------------------
assert.match(loginFailureMessage('Invalid Security Number'), /automatic sign-in/, 'a wrong CAPTCHA is named');
assert.equal(isCaptchaFailure('Invalid Security Number'), true, 'a wrong CAPTCHA is worth another try');
assert.equal(isCaptchaFailure('Password does not match'), false, 'bad credentials are not retried as a CAPTCHA');
assert.match(loginFailureMessage('Password does not match'), /IMS ID and password/, 'bad credentials are named');
assert.match(loginFailureMessage('Your login account is not activated'), /activation/i, 'activation is explained');
assert.match(
  loginFailureMessage('something the portal printed'),
  /Check your ID and password/,
  'an unrecognised failure still gives a next step',
);

// --- Upstream failure copy (no internals leaked) ---------------------------
const timeout = safeUpstreamError(new Error('The operation was aborted due to timeout'));
assert.equal(timeout.status, 504, 'a timeout is a gateway timeout');
assert.doesNotMatch(timeout.message, /abort|timeout/i, 'a timeout message hides the internals');

const down = safeUpstreamError(new Error('The IMS portal returned HTTP 503.'));
assert.equal(down.status, 502, 'an upstream 5xx is a bad gateway');
assert.doesNotMatch(down.message, /HTTP|503/, 'an upstream status code is not shown');

const expired = safeUpstreamError(new Error('The IMS attendance session is missing. Refresh the CAPTCHA and try again.'));
assert.equal(expired.status, 400, 'a dead session is a client-side retry');
assert.match(expired.message, /expired/i, 'a dead session says so');

const shaped = safeUpstreamError(new Error('The IMS portal returned an unexpected link. Refresh the CAPTCHA and try again.'));
assert.equal(shaped.status, 502, 'a changed portal response is an upstream problem');

const refusedPassword = safeUpstreamError(
  new Error('IMS did not accept the IMS password, so the admit card could not be generated.'),
);
assert.equal(refusedPassword.status, 401, 'a refused password asks for a new sign-in, not a retry');
assert.match(refusedPassword.message, /password/i, 'a refused password names the password');
assert.equal(
  safeUpstreamError(new Error('invalid password')).status,
  401,
  'a portal “invalid password” is the same case',
);

const unreachable = safeUpstreamError(new TypeError('fetch failed'));
assert.equal(unreachable.status, 503, 'a dropped connection is reported as unavailable');
assert.match(unreachable.message, /IMS/, 'the message names what could not be reached');
assert.doesNotMatch(unreachable.message, /fetch|ECONN|socket/i, 'connection internals stay on the server');

const unknown = safeUpstreamError(new Error('TypeError: cannot read properties of undefined'));
assert.equal(unknown.status, 502, 'an unexpected error is a bad gateway');
assert.doesNotMatch(unknown.message, /TypeError|undefined/i, 'an unexpected error leaks no detail');
assert.equal(safeUpstreamError('a string').status, 502, 'non-Error throwables are handled');

// --- Sealed cookie (authenticated encryption) -----------------------------
process.env.IMS_SESSION_SECRET = 'test-secret';
const sealed = encodeImsSession({ ...baseSession(), id: 'session-sealed' });
assert.match(sealed, /^v1\./, 'a configured key seals the cookie');
assert.doesNotMatch(sealed, /session-sealed|JSESSIONID/, 'the sealed cookie hides the session id and portal cookies');
assert.equal(readImsSession(sealed)?.cookies.JSESSIONID, 'abc', 'a sealed cookie round-trips');
assert.equal(readImsSession(sealed)?.id, 'session-sealed', 'the sealed session id survives');
assert.equal(
  readImsSession(Buffer.from(JSON.stringify(baseSession())).toString('base64url')),
  null,
  'a hand-built plaintext token is refused once a key is set',
);
assert.equal(readImsSession(`${sealed.slice(0, -4)}AAAA`), null, 'a tampered sealed cookie is refused');
process.env.IMS_SESSION_SECRET = 'another-secret';
assert.equal(readImsSession(sealed), null, 'a cookie sealed with a different key is refused');
delete process.env.IMS_SESSION_SECRET;
assert.equal(readImsSession(encodeImsSession(baseSession()))?.id, 'session-1', 'without a key the readable format still works');

// --- Portal printouts shown inside a same-origin frame ---------------------
const dirty = `<html><head><title>Card</title></head><body onload="steal()">
<script>fetch('/api/ims/profile').then(r=>r.text())</script>
<a href="javascript:steal()">open</a><img src="/photo.jpg" onerror="steal()">
</body></html>`;
const clean = sanitizePrintableHtml(dirty, 'https://www.imsnsit.org/imsnsit/print.php?id=1');
assert.doesNotMatch(clean, /<script/i, 'a printout cannot carry a script tag');
assert.doesNotMatch(clean, /onload|onerror|javascript:/i, 'inline handlers and javascript: URLs are removed');
assert.match(clean, /<base href="https:\/\/www\.imsnsit\.org\/imsnsit\/print\.php\?id=1"/, 'relative links keep pointing at IMS');
assert.match(clean, /Content-Security-Policy/, 'the printout carries its own restrictive policy');
assert.match(clean, /<img[^>]+src="\/photo\.jpg"/, 'the card content itself is kept');
const offPortal = sanitizePrintableHtml('<p>x</p>', 'https://evil.example/card');
assert.match(offPortal, /<base href="https:\/\/www\.imsnsit\.org\/imsnsit\/"/, 'a foreign page URL falls back to the IMS base');

// --- Production fails closed without the signing key ---------------------
const originalEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'production';
delete process.env.IMS_SESSION_SECRET;
assert.throws(
  () => encodeImsSession(baseSession()),
  /IMS_SESSION_SECRET/,
  'production refuses to mint an unsigned session cookie',
);
assert.equal(
  readImsSession(Buffer.from(JSON.stringify(baseSession())).toString('base64url')),
  null,
  'production rejects an unsealed token even though dev accepts it',
);
assert.equal(
  safeUpstreamError(new Error('IMS_SESSION_SECRET is not set; refusing to handle IMS session cookies.')).status,
  503,
  'a missing signing key is reported as a deployment fault, not a portal one',
);
assert.doesNotMatch(
  safeUpstreamError(new Error('IMS_SESSION_SECRET is not set; refusing to handle IMS session cookies.')).message,
  /SECRET|base64|cookie/i,
  'the configuration detail stays on the server',
);
process.env.IMS_SESSION_SECRET = 'production-secret';
const productionSealed = encodeImsSession({ ...baseSession(), id: 'production-session' });
assert.match(productionSealed, /^v1\./, 'production seals the cookie once the key is set');
assert.equal(readImsSession(productionSealed)?.id, 'production-session', 'the sealed production cookie round-trips');
assert.equal(readImsSession(`${productionSealed.slice(0, -4)}AAAA`), null, 'a tampered production cookie is refused');
delete process.env.IMS_SESSION_SECRET;
if (originalEnv === undefined) delete process.env.NODE_ENV;
else process.env.NODE_ENV = originalEnv;

console.log('All IMS auth checks passed.');
