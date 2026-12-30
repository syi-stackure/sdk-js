import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { after, before, test } from 'node:test';
import { auth } from '../dist/index.js';

const token = '11111111-1111-4111-8111-111111111111';
const session = `__Host-stackure_session=${token}`;
const page = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'sec-fetch-dest': 'document' };
const deep = '/app/orders?a=1&b=%3B%2F';
const kept = `__Host-stackure_return=${encodeURIComponent(deep)}`;
const cleared = '__Host-stackure_return=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0';
let api;
let app;

before(async () => {
  api = createServer((_, res) => res.end(JSON.stringify({ authenticated: true, user: { user_id: 'u', account_id: 'a', user_email: 'user@example.com', user_first_name: 'A', user_last_name: 'B' } })));
  app = createServer((req, res) => {
    req.originalUrl = req.url;
    req.url = req.url.replace(/^\/app/, '') || '/';
    void auth()(req, res, () => res.end('ok'));
  });
  for (const s of [api, app]) await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  process.env.STACKURE_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  process.env.STACKURE_APP_ID = token;
  process.env.STACKURE_APP_SECRET = 'secret';
});

after(() => [api, app].forEach((s) => s.close()));

async function send(path, headers = page, method = 'GET', body = '') {
  return new Promise((resolve, reject) => {
    const req = request({ port: app.address().port, host: '127.0.0.1', path, method, headers: { host: 'app.example.com', 'x-forwarded-proto': 'https', ...headers } }, (res) => {
      res.resume();
      resolve({ status: res.statusCode, to: res.headers.location, cookies: res.headers['set-cookie'] ?? [] });
    });
    req.on('error', reject).end(body);
  });
}

test('a page visit that has to sign in comes back to its page once, without the token', async () => {
  const start = await send(`/app/orders?a=1&session_token=${token}&b=%3B%2F`);
  assert.equal(start.status, 302);
  assert.deepEqual(start.cookies, [`${kept}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=600`]);

  const form = { origin: process.env.STACKURE_BASE_URL, 'content-type': 'application/x-www-form-urlencoded' };
  const handoff = await send('/app', form, 'POST', `session_token=${token}`);
  assert.deepEqual([handoff.status, handoff.to], [303, '/app']);

  const landing = await send('/app', { ...page, cookie: `${session}; ${kept}` });
  assert.deepEqual([landing.status, landing.to, landing.cookies], [303, deep, [cleared]]);

  const same = await send(deep, { ...page, cookie: `${session}; ${kept}` });
  assert.deepEqual([same.status, same.cookies], [200, [cleared]]);
});

test('a kept value that is not a path of the app goes nowhere and is cleared', async () => {
  for (const bad of ['//evil.example', '/\\evil.example', '/\t/evil.example', 'https://evil.example', `/${'a'.repeat(2048)}`]) {
    const value = encodeURIComponent(bad);
    const r = await send('/app', { ...page, cookie: `${session}; __Host-stackure_return=${value}` });
    assert.deepEqual([r.status, r.to, r.cookies], [200, undefined, [cleared]], bad);
  }
});

test('nothing is kept for a fetch, a frame, an API call or a post, and an overlong page clears the last one', async () => {
  for (const headers of [{ ...page, 'sec-fetch-dest': 'empty' }, { ...page, 'sec-fetch-dest': 'iframe' }, { accept: 'application/json' }]) {
    assert.deepEqual((await send(deep, headers)).cookies, []);
  }
  assert.deepEqual((await send(deep, page, 'POST')).cookies, []);
  assert.deepEqual((await send(`/${'a'.repeat(2048)}`)).cookies, [cleared]);
  const call = await send('/app', { accept: 'application/json', cookie: `${session}; ${kept}` });
  assert.deepEqual([call.status, call.cookies], [200, []]);
});
