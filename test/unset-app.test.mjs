import assert from 'node:assert/strict';
import { test } from 'node:test';

test('an app ID that is not set, or a request that is none, is logged at error at once', async (t) => {
  delete process.env.STACKURE_APP_ID;
  const { verify } = await import('../dist/index.js');
  const error = t.mock.method(console, 'error', () => {});
  assert.equal((await verify({ method: 'GET', url: '/', headers: { host: 'app.example.com' } })).error.code, 500);
  assert.equal((await verify({})).error.code, 500);
  assert.equal(error.mock.callCount(), 2);
});
