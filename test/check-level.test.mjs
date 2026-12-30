import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test } from 'node:test';

const token = '11111111-1111-4111-8111-111111111111';
const session = JSON.stringify({ authenticated: true, user: { user_id: 'u1' } });
const steps = [
  ['refused app', 0, 403, 'error'],
  ['unknown app', 0, 400, 'error'],
  ['over the rate limit', 0, 429, 'error'],
  ['first 5xx, a refusal long before', 61, 500, 'info'],
  ['5xx for under a minute', 59, 500, 'info'],
  ['visitor without a session', 0, 'no session', undefined],
  ['5xx for over a minute', 2, 500, 'error'],
  ['caller gone in an outage', 0, 'gone', 'info'],
  ['refused in an outage', 0, 403, 'error'],
  ['5xx after a refusal', 0, 500, 'error'],
  ['answered', 0, 200, undefined],
  ['5xx after an answer', 0, 500, 'info'],
  ['timeout', 0, 'timeout', 'info'],
  ['network failure', 0, 'network', 'info'],
  ['answered again', 0, 200, undefined],
];

test('a failed check is logged at error only when it is refused or lasts', async (t) => {
  const { auth, mcp } = await import('../dist/index.js');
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
  const handlers = { auth: auth(), mcp: mcp() };
  const app = createServer((req, res) => {
    handled.res = res;
    handled.end(handlers[req.url.slice(1)](req, res, () => res.end()));
  });
  for (const s of [api, app]) await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  t.after(() => [api, app].forEach((s) => (s.close(), s.closeAllConnections())));

  process.env.STACKURE_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  process.env.STACKURE_APP_ID = token;
  process.env.STACKURE_APP_SECRET = 'secret';
  for (const path of ['auth', 'mcp']) {
    for (const [name, seconds, does, level] of steps) {
      if (does === 'no session' && path === 'mcp') continue;
      ahead += seconds;
      act = does;
      logged = [];
      handled = {};
      const ended = new Promise((resolve) => (handled.end = resolve));
      const cookie = does === 'no session' ? '' : `__Host-stackure_session=${token}`;
      caller = request({ port: app.address().port, path: `/${path}`, headers: { host: 'app.example.com', 'x-forwarded-proto': 'https', cookie } });
      caller.on('response', (res) => res.resume()).on('error', () => {}).end();
      await ended;
      assert.deepEqual(logged, level ? [level] : [], `${path}, ${name}`);
    }
  }
});
