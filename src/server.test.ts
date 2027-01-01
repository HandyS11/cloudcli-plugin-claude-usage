import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('./server.js', import.meta.url));

const IDLE = { type: 'assistant', timestamp: new Date().toISOString() };
const TRANSCRIPT = `${JSON.stringify({ ...IDLE, message: { id: 'm', model: 'claude-opus-4-8', usage: { output_tokens: 7 } } })}\n`;

function tempDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-server-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** GET `route` from a real server started with only `env` set. */
async function get(route: string, env: Record<string, string>, nodeArgs: string[] = []): Promise<{ status: number; body: any }> {
  const child = spawn(process.execPath, [...nodeArgs, SERVER], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const exited = once(child, 'exit').then(([code]) => { throw new Error(`the server exited with code ${code}`); });
    const [line] = await Promise.race([once(createInterface({ input: child.stdout }), 'line'), exited]);
    const res = await fetch(`http://127.0.0.1:${JSON.parse(line).port}${route}`);
    return { status: res.status, body: await res.json() };
  } finally {
    child.kill();
  }
}

/**
 * GET /live from a server whose Claude folder holds only `credentials`
 * (null: no file). Only for sign-ins refused locally: nothing reaches the network.
 */
async function getLive(t: TestContext, credentials: string | null): Promise<{ status: number; body: any }> {
  const dir = tempDir(t);
  if (credentials !== null) fs.writeFileSync(path.join(dir, '.credentials.json'), credentials);
  return get('/live', { CLAUDE_CONFIG_DIR: dir });
}

// The host's rpc() drops the body of a non-2xx answer and only reports
// "RPC error <status>", so each reason has to travel in a 200 answer.

test('/live explains an expired token in a 200 answer', async (t) => {
  const expired = JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-test', expiresAt: 1 } });
  const { status, body } = await getLive(t, expired);
  assert.equal(status, 200);
  assert.deepEqual(body.limits, []);
  assert.match(body.error, /access token has expired/);
  assert.match(body.error, /send Claude any message/);
});

test('/live explains missing credentials in a 200 answer', async (t) => {
  const { status, body } = await getLive(t, null);
  assert.equal(status, 200);
  assert.deepEqual(body.limits, []);
  assert.match(body.error, /No Claude Code credentials found/);
});

test('/live explains an unrecognized credentials file in a 200 answer', async (t) => {
  const { status, body } = await getLive(t, '{}');
  assert.equal(status, 200);
  assert.deepEqual(body.limits, []);
  assert.match(body.error, /Unrecognized credentials file/);
});

/** A Claude folder with one transcript. */
function claudeDir(t: TestContext): string {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'projects', '-root-demo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'projects', '-root-demo', 'a.jsonl'), TRANSCRIPT);
  return dir;
}

test('servers with different Claude folders each keep their own history cache', async (t) => {
  const cache = tempDir(t);
  for (let i = 0; i < 2; i++) await get('/history', { CLAUDE_CONFIG_DIR: claudeDir(t), XDG_CACHE_HOME: cache });
  assert.equal(fs.readdirSync(path.join(cache, 'cloudcli-claude-usage')).length, 2);
});

test('without a home folder the server still answers', async (t) => {
  // What os.homedir() does without $HOME for a user id missing from /etc/passwd.
  const noHome = 'data:text/javascript,import os from "node:os"; os.homedir = () => { throw new Error("no home folder"); };';
  const { status, body } = await get('/history', { CLAUDE_CONFIG_DIR: claudeDir(t) }, ['--import', noHome]);
  assert.equal(status, 200);
  assert.equal(body.totals.tokens.output, 7);
});
