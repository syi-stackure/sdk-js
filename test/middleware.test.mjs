import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { auth, mcp, verify } from '../dist/index.js';

const token = '11111111-1111-4111-8111-111111111111';
let api;
let body;

before(async () => {
  api = createServer((_, res) => res.end(body));
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  process.env.STACKURE_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  process.env.STACKURE_APP_ID = token;
  process.env.STACKURE_APP_SECRET = 'secret';
});

after(() => api.close());

async function run(response) {
  body = JSON.stringify({ authenticated: true, user: { user_id: 'u', account_id: 'a', user_email: 'user@example.com', user_first_name: 'A', user_last_name: 'B' }, ...response });
  const headers = new Map();
  const req = { method: 'GET', url: '/', headers: { cookie: `__Host-stackure_session=${token}`, host: 'app.example.com', 'x-forwarded-proto': 'https' }, socket: {} };
  const res = { getHeader: (k) => headers.get(k), setHeader: (k, v) => headers.set(k, v) };
  await new Promise((resolve) => auth()(req, res, resolve));
  return headers.get('Set-Cookie');
}

test('sets the session cookie again for 400 days when the session is renewed', async () => {
  assert.deepEqual(await run({ renewed: true }), [`__Host-stackure_session=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=34560000`]);
});

test('leaves the session cookie alone when the session is not renewed', async () => {
  assert.equal(await run({}), undefined);
});

test('signs nobody in on a user without its fields', async (t) => {
  t.mock.method(console, 'info', () => {});
  const req = { method: 'GET', url: '/', headers: { cookie: `__Host-stackure_session=${token}`, host: 'app.example.com', 'x-forwarded-proto': 'https' } };
  for (const user of [{}, { user_id: 'u', user_email: 'user@example.com' }]) {
    body = JSON.stringify({ authenticated: true, user });
    assert.equal((await verify(req)).error?.code, 500);
    const status = await new Promise((resolve) => mcp()(req, { headersSent: false, once() {}, setHeader() {}, writeHead: (code) => (resolve(code), { end() {} }), end() {}, set statusCode(code) { resolve(code); } }, () => resolve('signed in')));
    assert.equal(status, 503);
    assert.equal(req.user, undefined);
  }
});
