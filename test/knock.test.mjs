import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { text } from 'node:stream/consumers';
import { after, before, test } from 'node:test';
import { auth, mcp, onOrgClosed } from '../dist/index.js';

const id = 'abcdef11-1111-4111-8111-111111111111';
let api;
let app;
let left = [];
let calls = 0;
let reached = 0;
let hold;

const sign = (secret, at, app = id) =>
  createHmac('sha256', createHash('sha256').update(secret).digest('hex')).update(`${at}.${app}`).digest('hex');
const now = (shift = 0) => Math.floor(Date.now() / 1000) + shift;
const knock = (...secrets) => {
  const at = now();
  return `t=${at}${secrets.map((s) => `,v1=${sign(s, at)}`).join('')}`;
};

before(async () => {
  // Holds the organizations until they are acknowledged, as Stackure does
  api = createServer(async (req, res) => {
    calls++;
    const { ack, max_events } = JSON.parse(await text(req));
    left = left.filter((org) => !ack?.includes(org));
    const events = max_events > 0 ? left.map((org) => ({ id: org, type: 'org.closed', data: { account_id: org } })) : [];
    await hold;
    res.end(JSON.stringify({ events, more: false }));
  });
  app = createServer((req, res) => {
    (req.url === '/mcp' ? mcp() : auth())(req, res, () => {
      reached++;
      res.end();
    });
    app.emit('answering', res);
  });
  for (const s of [api, app]) await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  process.env.STACKURE_BASE_URL = `http://127.0.0.1:${api.address().port}`;
  // Stackure signs its own lowercase form
  process.env.STACKURE_APP_ID = id.toUpperCase();
  process.env.STACKURE_APP_SECRET = 'secret';
});

after(() => [api, app].forEach((s) => s.close()));

async function send(path, signature) {
  const req = request({ port: app.address().port, method: 'POST', path, headers: { host: 'app.example.com', 'x-forwarded-proto': 'https', 'stackure-signature': signature } });
  const [res] = await once(req.end(), 'response');
  await text(res);
  return res.statusCode;
}

test("the signature matches Stackure's", () => {
  // The platform's test holds the same value
  assert.equal(sign('secret', 1767225600, '11111111-1111-4111-8111-111111111111'), '2c2fed32b8ea9694f1d558733eb48c771ea9f6eea37e12910db2188118ae3c3c');
});

test('a wrong, old or early signature is refused with no call to Stackure', async () => {
  const good = knock('secret');
  for (const path of ['/', '/mcp']) {
    for (const bad of [knock('wrong'), knock(), 'x', 't=,v1=', `${good}0`, `t=1${good.slice(2)}`, good.replace('v1=', 'v0='), ...[-360, 360].map((s) => `t=${now(s)},v1=${sign('secret', now(s))}`)]) {
      assert.equal(await send(path, bad), 401, bad);
    }
  }
  assert.deepEqual([calls, reached], [0, 0]);
});

test('an app with no delete function answers that it is not done', async () => {
  assert.deepEqual([await send('/', knock('secret')), calls], [503, 0]);
});

test('a knock deletes all but what fails before it answers, is sent again after a failure and may be replayed', async () => {
  for (const path of ['/', '/mcp']) {
    let fails = true;
    const deleted = [];
    left = [];
    onOrgClosed(async (org) => {
      deleted.push(org);
      if (org === 'bad' && fails) throw new Error('not deleted');
    });
    await send(path, knock('secret'));
    left = ['bad', 'good', 'last'];
    assert.deepEqual([await send(path, knock('secret')), left], [503, ['bad']]);
    fails = false;
    assert.deepEqual([await send(path, knock('next', 'secret')), left], [204, []]);
    assert.deepEqual([await send(path, knock('secret')), deleted, reached], [204, ['bad', 'good', 'last', 'bad'], 0]);
  }
});

test('a knock during a drain runs another', async () => {
  let release;
  hold = new Promise((resolve) => (release = resolve));
  left = [];
  const before = calls;
  onOrgClosed(() => {});
  while (calls === before) await new Promise(setImmediate);
  left = ['late'];
  const answered = send('/', knock('secret'));
  setTimeout(release, 50);
  assert.deepEqual([await answered, left], [204, []]);
  hold = undefined;
});

const hangUp = async (signature) => {
  const req = request({ port: app.address().port, method: 'POST', headers: { host: 'app.example.com', 'x-forwarded-proto': 'https', 'stackure-signature': signature } });
  req.on('error', () => {}).end();
  const [res] = await once(app, 'answering');
  return () => {
    req.destroy();
    return res.closed || once(res, 'close');
  };
};

test('the answer waits for a slow delete, which outlives a sender that hangs up', async () => {
  left = [];
  let finish;
  onOrgClosed(() => new Promise((resolve) => (finish = resolve)));
  await send('/', knock('secret'));
  left = ['slow'];
  const cut = await hangUp(knock('secret'));
  while (!finish) await new Promise(setImmediate);
  await cut();
  const answered = send('/', knock('secret'));
  assert.equal(await Promise.race([answered, new Promise((resolve) => setTimeout(resolve, 50, 'waits'))]), 'waits');
  assert.deepEqual(left, ['slow']);
  finish();
  assert.deepEqual([await answered, left], [204, []]);
});

test('a delete that never returns holds up no other, is said once and is not started again', async (t) => {
  left = [];
  let finish;
  const deleted = [];
  onOrgClosed((org) => {
    deleted.push(org);
    if (org === 'never') return new Promise((resolve) => (finish = resolve));
  });
  await send('/', knock('secret'));
  const said = t.mock.method(console, 'error', () => {});
  t.mock.timers.enable({ apis: ['setTimeout'] });
  left = ['never', 'good'];
  const answered = send('/', knock('secret'));
  while (!finish) await new Promise(setImmediate);
  t.mock.timers.tick(300_000);
  assert.deepEqual([await answered, left], [503, ['never']]);
  assert.deepEqual(said.mock.calls.map((c) => c.arguments.join(' ')).filter((line) => line.startsWith('stackure:')), ['stackure: closed organizations not deleted yet: deleting organization never still runs after 5 minutes']);
  assert.deepEqual([await send('/', knock('secret')), deleted], [503, ['never', 'good']]);
  finish();
  while (left.length > 0) await new Promise(setImmediate);
});

test('knocks whose senders hang up leave nothing waiting', async () => {
  let release;
  hold = new Promise((resolve) => (release = resolve));
  let before = calls;
  onOrgClosed(() => {});
  while (calls === before) await new Promise(setImmediate);
  before = calls;
  for (let i = 0; i < 20; i++) await (await hangUp(knock('secret')))();
  release();
  hold = undefined;
  assert.deepEqual([await send('/', knock('secret')), calls], [204, before + 1]);
});
