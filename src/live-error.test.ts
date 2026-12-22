import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchLive } from './index.js';

const LIMIT = { kind: 'session', label: 'Session (5h)', percent: 10, severity: 'normal', resetsAt: null, model: null };
const EMPTY = { plan: null, tier: null, planName: null, limits: [], fetchedAt: 0, stale: false, error: null, retryAt: null };

test('fetchLive fails with the reason the server gives when there is no reading', async () => {
  await assert.rejects(fetchLive(async () => ({ ...EMPTY, error: 'Token expired.' })), { message: 'Token expired.' });
});

test('fetchLive keeps a stale reading and its error', async () => {
  const stale = { ...EMPTY, limits: [LIMIT], stale: true, error: 'Rate limited.' };
  assert.deepEqual(await fetchLive(async () => stale), stale);
});

test('fetchLive passes on an answer without limits or error, such as the setup-token notice', async () => {
  const notice = { ...EMPTY, notice: 'Signed in with a setup token.' };
  assert.deepEqual(await fetchLive(async () => notice), notice);
});
