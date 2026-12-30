import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { text } from 'node:stream/consumers';
import { auth, directoryUsers, logout, mcp, onOrgClosed, userFromRequest } from '../dist/index.js';

const token = '11111111-1111-4111-8111-111111111111';
const user = { user_id: 'u1', account_id: 'a1', user_email: 'user@example.com', user_first_name: 'A', user_last_name: 'B' };
const cookie = `__Host-stackure_session=${token}`;
const cleared = ['__Host-stackure_session=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0'];
let api;
let app;
let base;
let calls;
let ran;
let answer;

before(async () => {
  api = createServer(async (req, res) => {
    const body = await text(req);
    calls.push([`${req.method} ${req.url}`, req.headers.authorization, body]);
    answer(res, body);
  });
  app = createServer(async (req, res) => {
    if (req.url === '/logout') return logout(req, res);
    if (req.url === '/people') return res.end(JSON.stringify(await directoryUsers(req)));
    await (req.url.startsWith('/mcp') ? mcp() : auth())(req, res, () => {
      ran++;
      res.end(userFromRequest(req).user_email);
    });
  });
  for (const s of [api, app]) await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  base = process.env.STACKURE_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  process.env.STACKURE_APP_ID = token;
  process.env.STACKURE_APP_SECRET = 'secret';
});

beforeEach(() => {
  calls = [];
  ran = 0;
});

after(() => [api, app].forEach((s) => s.close()));

async function send(method, path, headers = {}) {
  const req = request({ port: app.address().port, method, path, headers: { host: 'app.example.com', 'x-forwarded-proto': 'https', cookie, ...headers } });
  const [res] = await once(req.end(), 'response');
  return { status: res.statusCode, to: res.headers.location, cookies: res.headers['set-cookie'], challenge: res.headers['www-authenticate'], body: await text(res) };
}

test('a directory page keeps its people, next cursor and total', async () => {
  answer = (res) => res.writeHead(200, { 'X-Next-Cursor': 'next', 'X-Total-Count': '7' }).end(JSON.stringify([user]));
  assert.deepEqual(JSON.parse((await send('GET', '/people')).body), { items: [user], nextCursor: 'next', total: 7 });
});

test("a post from the app's own page ends the session at Stackure and clears the cookie", async () => {
  answer = (res) => res.writeHead(204).end();
  const r = await send('POST', '/logout', { 'sec-fetch-site': 'same-origin' });
  assert.deepEqual(calls, [['POST /api/public/auth/sign-out', `Bearer ${token}`, '']]);
  assert.deepEqual([r.to, r.cookies], [`${base}/`, cleared]);
});

test('a post from another site, or a link, signs nobody out', async () => {
  for (const [method, headers] of [
    ['POST', { 'sec-fetch-site': 'cross-site' }],
    ['POST', { origin: 'https://evil.example' }],
    ['GET', { 'sec-fetch-site': 'same-origin' }],
  ]) {
    const r = await send(method, '/logout', headers);
    assert.deepEqual([calls, r.to, r.cookies], [[], `${base}/signout`, undefined]);
  }
});

test('when Stackure fails to sign out, the cookie still goes', async () => {
  answer = (res) => res.writeHead(503).end();
  const r = await send('POST', '/logout', { 'sec-fetch-site': 'same-origin' });
  assert.deepEqual([r.to, r.cookies], [`${base}/signout`, cleared]);
});

test('mcp lets a good token in and asks about its endpoint without the query', async () => {
  answer = (res) => res.end(JSON.stringify({ authenticated: true, user }));
  const r = await send('POST', '/mcp?secret=1', { authorization: `Bearer ${token}` });
  assert.deepEqual([r.status, r.body], [200, user.user_email]);
  const url = `/api/public/auth/session/validate?app_id=${token}&mcp=https%3A%2F%2Fapp.example.com%2Fmcp`;
  assert.deepEqual(calls, [[`GET ${url}`, `Bearer ${token}`, '']]);
});

test('mcp turns away no token, a bad one and a session cookie', async () => {
  answer = (res) => res.end(JSON.stringify({ authenticated: false, www_authenticate: 'Bearer x="y"' }));
  for (const headers of [{}, { authorization: 'Bearer bad' }, { authorization: `Bearer ${token}` }]) {
    const r = await send('POST', '/mcp', headers);
    assert.deepEqual([r.status, r.challenge, ran], [401, 'Bearer x="y"', 0]);
  }
  assert.deepEqual(calls.map((c) => c[1]), [undefined, undefined, `Bearer ${token}`]);
});

test('mcp answers 503 when the check fails', async () => {
  answer = (res) => res.writeHead(429).end();
  assert.deepEqual([(await send('POST', '/mcp', { authorization: `Bearer ${token}` })).status, ran], [503, 0]);
});

test('over https the plain session cookie is not read', async () => {
  assert.equal((await send('GET', '/', { cookie: `stackure_session=${token}` })).status, 401);
  assert.deepEqual([calls, ran], [[], 0]);
});

test('the session is read beside planted and non-ASCII cookies', async () => {
  answer = (res) => res.writeHead(204).end();
  const planted = '__Host-stackure_session=22222222-2222-4222-8222-222222222222; ';
  await send('POST', '/logout', { 'sec-fetch-site': 'same-origin', 'x-forwarded-proto': 'https,http', cookie: `a=\xe9; \xa0${planted}\xc2\xa0${planted}${cookie}` });
  assert.deepEqual(calls.map((c) => c[1]), [`Bearer ${token}`]);
});

test('a closed organization is reported as deleted only after the function succeeded', async () => {
  const closed = (id, account_id) => ({ id, type: 'org.closed', data: { account_id } });
  const deleted = [];
  await new Promise((resolve) => {
    answer = (res, body) => {
      const more = JSON.parse(body).max_events > 0;
      res.end(JSON.stringify({ events: more ? [closed('1', 'good'), closed('2', 'bad')] : [], more: false }));
      if (!more) resolve();
    };
    onOrgClosed(async (id) => {
      deleted.push(id);
      if (id === 'bad') throw new Error('not deleted');
    });
  });
  assert.deepEqual([deleted, calls.map((c) => JSON.parse(c[2]).ack)], [['good', 'bad'], [[], ['1']]]);
});
