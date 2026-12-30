import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';

const token = '11111111-1111-4111-8111-111111111111';
const user = { user_id: 'u', account_id: 'a', user_email: 'user@example.com', user_first_name: 'A', user_last_name: 'B' };
const session = JSON.stringify({ authenticated: true, user });
const checks = [
  ['refused app', 0, 403, 'error'],
  ['unknown app', 0, 400, 'error'],
  ['over the rate limit', 0, 429, 'error'],
  ['first 5xx, a refusal long before', 601, 500, 'info'],
  ['answered in an outage', 30, 200, undefined],
  ['5xx for under a minute', 20, 500, 'info'],
  ['5xx for over a minute, others answered', 15, 500, 'error'],
  ['caller gone in an outage', 0, 'gone', 'info'],
  ['refused in an outage', 0, 403, 'error'],
  ['5xx after a refusal', 0, 500, 'error'],
  ['answered', 0, 200, undefined],
  ['5xx ten minutes after the last, answered between', 601, 500, 'info'],
  ['visitor without a session', 0, 'no session', undefined],
  ['5xx ten minutes after the last, none answered', 601, 500, 'error'],
  ['answered again', 0, 200, undefined],
  ['first of one every 90 seconds', 601, 500, 'info'],
  ['answered after the first', 0, 200, undefined],
  ['second of one every 90 seconds', 90, 500, 'error'],
  ['answered after the second', 0, 200, undefined],
  ['third of one every 90 seconds', 90, 500, 'error'],
  ['answered after the third', 0, 200, undefined],
  ['first of one an hour', 3600, 500, 'info'],
  ['answered in the first hour', 0, 200, undefined],
  ['second of one an hour', 3600, 500, 'info'],
  ['answered in the second hour', 0, 200, undefined],
  ['third of one an hour', 3600, 500, 'info'],
  ['answered in the third hour', 0, 200, undefined],
  ['timeout', 601, 'timeout', 'info'],
  ['network failure', 0, 'network', 'info'],
  ['answered at last', 0, 200, undefined],
];
const signOuts = [
  ['first 5xx', 601, 500, 'info'],
  ['refused', 0, 403, 'error'],
  ['signed out', 0, 200, undefined],
  ['5xx for over a minute, a sign-out between', 61, 500, 'error'],
];
const localSignIns = [['a code nobody gave', 0, 403, 'info']];

test('a failed call is logged at error only when it is refused or lasts', async (t) => {
  const { auth, logout, mcp } = await import('../dist/index.js');
  let ahead = 0;
  let act;
  let caller;
  let handled;
  let logged;
  const now = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => now() + ahead * 1000);
  for (const level of ['error', 'info']) t.mock.method(console, level, () => logged.push(level));
  const api = createServer(async (req, res) => {
    if (act === 'timeout') return;
    if (act === 'network') return req.socket.destroy();
    if (act === 'gone') {
      caller.destroy();
      if (!handled.res.closed) await once(handled.res, 'close');
    }
    res.writeHead(typeof act === 'number' ? act : 500).end(session);
  });
  const handlers = { auth: auth(), mcp: mcp(), logout, localhost: auth() };
  const app = createServer((req, res) => {
    handled.res = res;
    handled.end(handlers[req.url.slice(1)](req, res, () => res.end()));
  });
  for (const s of [api, app]) await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  t.after(() => [api, app].forEach((s) => (s.close(), s.closeAllConnections())));

  process.env.STACKURE_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  process.env.STACKURE_APP_ID = token;
  process.env.STACKURE_APP_SECRET = 'secret';
  for (const [path, steps] of Object.entries({ auth: checks, mcp: checks, logout: signOuts, localhost: localSignIns })) {
    for (const [name, seconds, does, level] of steps) {
      if (does === 'no session' && path === 'mcp') continue;
      ahead += seconds;
      act = does;
      logged = [];
      handled = {};
      const ended = new Promise((resolve) => (handled.end = resolve));
      const cookie = does === 'no session' ? '' : `__Host-stackure_session=${token}`;
      const headers =
        path === 'localhost'
          ? { host: 'localhost:3000', cookie: `stackure_code=${'a'.repeat(64)}` }
          : { host: 'app.example.com', 'x-forwarded-proto': 'https', 'sec-fetch-site': 'same-origin', cookie };
      caller = request({ port: app.address().port, path: `/${path}`, method: path === 'logout' ? 'POST' : 'GET', headers });
      caller.on('response', (res) => res.resume()).on('error', () => {}).end();
      await ended;
      assert.deepEqual(logged, level ? [level] : [], `${path}, ${name}`);
    }
  }
});
