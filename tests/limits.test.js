import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handle } from '../src/worker.js';

// Token routes: too many tries from one address stop before any database or Collar lookup.
test('token routes are limited by address before the token is looked up', async () => {
  const keys = [];
  const env = { API_LIMIT: { limit: async ({ key }) => { keys.push(key); return { success: false }; } }, get DB() { throw new Error('looked in the database'); } };
  for (const path of ['/1/messages.json', '/gotify/message', '/ntfy/topic', '/hook/abc', '/i/abc']) {
    const res = await handle(new Request(`https://x.example${path}`, { headers: { 'cf-connecting-ip': '203.0.113.7', authorization: 'Bearer made-up' } }), env, {});
    assert.equal(res.status, 429, path);
    assert.equal(res.headers.get('retry-after'), '60');
  }
  assert.deepEqual([...new Set(keys)], ['ip:203.0.113.7']);
});
