import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import { directoryUsers, sendMagicLink, validateSession } from '../dist/index.js';

const token = '11111111-1111-4111-8111-111111111111';
const req = { headers: { cookie: `stackure_session=${token}` }, socket: {} };
let api;
let requests;
const sockets = new Set();
let answer;

before(async () => {
  api = createServer((req, res) => answer(res, ++requests, req));
  api.on('connection', (socket) => sockets.add(socket));
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  process.env.STACKURE_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  process.env.STACKURE_APP_ID = token;
  process.env.STACKURE_APP_SECRET = 'secret';
});

beforeEach(() => {
  requests = 0;
});

after(() => {
  api.closeAllConnections();
  api.close();
});

async function timed(call) {
  const start = Date.now();
  const result = await call().catch((e) => e);
  assert.ok(Date.now() - start < 2300, `took ${Date.now() - start}ms`);
  return result;
}

const session = JSON.stringify({ authenticated: true, user: { user_email: 'user@example.com' } });

test('a session check whose first request is never answered is answered by the second within the same 2 seconds', async () => {
  answer = (res, n) => n > 1 && res.end(session);
  assert.equal((await timed(() => validateSession(req))).authenticated, true);
  assert.equal(requests, 2);
});

test('a session check whose first body never ends is answered by the second', async () => {
  answer = (res, n) => (n > 1 ? res.end(session) : res.write('{'));
  assert.equal((await timed(() => validateSession(req))).authenticated, true);
  assert.equal(requests, 2);
});

test('a session check is answered on a new connection when every pooled one has gone silent', async () => {
  const release = [];
  answer = (res) => release.push(() => res.end(session)) === 3 && release.forEach((end) => end());
  await Promise.all([1, 2, 3].map(() => validateSession(req)));
  await new Promise((resolve) => setImmediate(resolve));
  const silent = new Set(sockets);
  requests = 0;
  answer = (res, _, { socket }) => silent.has(socket) || res.end(session);
  for (let i = 0; i < 3; i++) assert.equal((await timed(() => validateSession(req))).authenticated, true);
  assert.ok(requests > 3);
});

test('directoryUsers reads the next cursor and the total from the headers', async () => {
  answer = (res) => res.writeHead(200, { 'X-Next-Cursor': 'abc', 'X-Total-Count': '7' }).end('[]');
  assert.deepEqual(await directoryUsers(req), { items: [], nextCursor: 'abc', total: 7 });
});

test('a session check never answered times out after 2 seconds', async () => {
  answer = () => {};
  assert.equal((await timed(() => validateSession(req))).code, 'timeout');
  assert.equal(requests, 2);
});

test('a POST never answered is sent once', async () => {
  answer = () => {};
  assert.equal((await timed(() => sendMagicLink('user@example.com'))).code, 'timeout');
  assert.equal(requests, 1);
});
