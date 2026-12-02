import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.STACKURE_BASE_URL ??= 'https://eu.stackure.com';
process.env.STACKURE_APP_ID ??= '22222222-2222-4222-8222-222222222222';
process.env.STACKURE_APP_SECRET ??= 'secret';

const { auth, validateSession, verify } = await import('../dist/index.js');

const signInUrl = `${process.env.STACKURE_BASE_URL}/sign-in/magic-link?app_id=${process.env.STACKURE_APP_ID}`;

function request() {
  return {
    method: 'GET',
    url: '/',
    headers: { host: 'app.example.com', accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'x-forwarded-proto': 'https' },
    socket: { remoteAddress: '203.0.113.7' },
  };
}

test('redirects a page visit with no session to the sign-in page', async () => {
  const headers = new Map();
  let status;
  const res = {
    getHeader: (k) => headers.get(k),
    setHeader: (k, v) => headers.set(k, v),
    writeHead: (code) => {
      status = code;
    },
    end: () => {},
  };
  await auth()(request(), res, () => assert.fail('auth() let a request with no session through'));
  assert.equal(status, 302);
  assert.equal(headers.get('Location'), signInUrl);
});

test('verify answers 401 with the sign-in URL when there is no session', async () => {
  const result = await verify(request());
  assert.equal(result.authenticated, false);
  assert.equal(result.error.code, 401);
  assert.equal(result.error.sign_in_url, signInUrl);
});

test('validateSession answers signed out with the sign-in URL when there is no session', async () => {
  const session = await validateSession(request());
  assert.equal(session.authenticated, false);
  assert.equal(session.sign_in_url, signInUrl);
});
