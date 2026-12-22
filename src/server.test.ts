import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./server.js', import.meta.url));

/**
 * GET /live from a real server whose Claude folder holds only `credentials`
 * (null: no file). Only for sign-ins refused locally: nothing reaches the network.
 */
async function getLive(credentials: string | null): Promise<{ status: number; body: any }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-server-'));
  if (credentials !== null) fs.writeFileSync(path.join(dir, '.credentials.json'), credentials);
  const child = spawn(process.execPath, [SERVER], {
    env: { CLAUDE_CONFIG_DIR: dir },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    const [line] = await once(createInterface({ input: child.stdout }), 'line');
    const res = await fetch(`http://127.0.0.1:${JSON.parse(line).port}/live`);
    return { status: res.status, body: await res.json() };
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The host's rpc() drops the body of a non-2xx answer and only reports
// "RPC error <status>", so each reason has to travel in a 200 answer.

test('/live explains an expired token in a 200 answer', async () => {
  const expired = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-test', expiresAt: 1 } });
  const { status, body } = await getLive(expired);
  assert.equal(status, 200);
  assert.deepEqual(body.limits, []);
  assert.match(body.error, /access token has expired/);
  assert.match(body.error, /send Claude any message/);
});

test('/live explains missing credentials in a 200 answer', async () => {
  const { status, body } = await getLive(null);
  assert.equal(status, 200);
  assert.deepEqual(body.limits, []);
  assert.match(body.error, /No Claude Code credentials found/);
});

test('/live explains an unrecognized credentials file in a 200 answer', async () => {
  const { status, body } = await getLive('{}');
  assert.equal(status, 200);
  assert.deepEqual(body.limits, []);
  assert.match(body.error, /Unrecognized credentials file/);
});
