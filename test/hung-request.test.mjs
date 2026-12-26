import assert from 'node:assert/strict';
import http, { createServer } from 'node:http';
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

test("a retry goes around the app's own global agent, and later calls use it again", async () => {
  const { globalAgent } = http;
  let used = 0;
  http.globalAgent = new (class extends http.Agent {
    addRequest(...args) {
      used++;
      return super.addRequest(...args);
    }
  })({ keepAlive: true });
  answer = (res, n) => n > 1 && res.end(session);
  for (let i = 0; i < 2; i++) assert.equal((await timed(() => validateSession(req))).authenticated, true);
  http.globalAgent.destroy();
  http.globalAgent = globalAgent;
  assert.deepEqual([requests, used], [3, 2]);
});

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

async function silencePooledConnections() {
  const release = [];
  answer = (res) => release.push(() => res.end(session)) === 3 && release.forEach((end) => end());
  await Promise.all([1, 2, 3].map(() => validateSession(req)));
  await new Promise((resolve) => setImmediate(resolve));
  const silent = new Set(sockets);
  requests = 0;
  answer = (res, _, { socket }) => silent.has(socket) || res.end(session);
}

for (const [name, call] of [
  ['session check', () => validateSession(req)],
  ['POST', () => sendMagicLink('user@example.com')],
]) {
  test(`after a ${name} hangs on a silent pooled connection, the next calls are answered at once`, async () => {
    await silencePooledConnections();
    const first = await timed(call);
    assert.equal(first.authenticated ?? first.code, name === 'POST' ? 'timeout' : true);
    assert.equal(requests, name === 'POST' ? 1 : 2);
    const start = Date.now();
    assert.equal((await validateSession(req)).authenticated, true);
    await sendMagicLink('user@example.com');
    assert.ok(Date.now() - start < 500, `took ${Date.now() - start}ms`);
  });
}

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
