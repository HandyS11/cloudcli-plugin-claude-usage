import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { findOAuthToken, rateLimitsToUsage, TOKEN_VAR, PROBE_BODY } from './oauth-token.js';
import { normalizeUsage } from './live.js';

const DIR = '/home/u/.claude';
const SETTINGS = path.join(DIR, 'settings.json');

/** A readFile stub over an in-memory file table; missing files throw like fs does. */
function files(table: Record<string, string>) {
  const read: string[] = [];
  const readFile = (file: string) => {
    read.push(file);
    if (!(file in table)) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
    return table[file];
  };
  return { readFile, read };
}

const settings = (token: unknown) => JSON.stringify({ env: { [TOKEN_VAR]: token } });

test('findOAuthToken prefers the process environment and reads no files', () => {
  const f = files({ [SETTINGS]: settings('settings') });
  assert.equal(findOAuthToken({ [TOKEN_VAR]: 'own' }, DIR, f.readFile), 'own');
  assert.deepEqual(f.read, []);
});

test('findOAuthToken falls back to env in settings.json, and reads nothing else', () => {
  const f = files({ [SETTINGS]: settings('settings') });
  assert.equal(findOAuthToken({}, DIR, f.readFile), 'settings');
  assert.deepEqual(f.read, [SETTINGS]);
});

test('findOAuthToken treats "empty" and "" as unset', () => {
  const f = files({ [SETTINGS]: settings('settings') });
  assert.equal(findOAuthToken({ [TOKEN_VAR]: '' }, DIR, f.readFile), 'settings');
  assert.equal(findOAuthToken({ [TOKEN_VAR]: 'empty' }, DIR, f.readFile), 'settings');
  assert.equal(findOAuthToken({ [TOKEN_VAR]: 'empty' }, DIR, files({ [SETTINGS]: settings('empty') }).readFile), null);
});

test('findOAuthToken returns null for missing, malformed or non-string settings', () => {
  assert.equal(findOAuthToken({}, DIR, files({}).readFile), null);
  assert.equal(findOAuthToken({}, DIR, files({ [SETTINGS]: '{ not json' }).readFile), null);
  assert.equal(findOAuthToken({}, DIR, files({ [SETTINGS]: '{}' }).readFile), null);
  assert.equal(findOAuthToken({}, DIR, files({ [SETTINGS]: settings(123) }).readFile), null);
});

const RESET_5H = 1_784_000_000;
const RESET_7D = 1_784_500_000;

function headers(table: Record<string, string>) {
  return (name: string) => table[name] ?? null;
}

const FULL = headers({
  'anthropic-ratelimit-unified-5h-utilization': '0.43',
  'anthropic-ratelimit-unified-5h-reset': String(RESET_5H),
  'anthropic-ratelimit-unified-5h-status': 'allowed',
  'anthropic-ratelimit-unified-7d-utilization': '0.7512',
  'anthropic-ratelimit-unified-7d-reset': String(RESET_7D),
  'anthropic-ratelimit-unified-7d-status': 'allowed_warning',
});

test('rateLimitsToUsage maps both windows to usage-endpoint limits', () => {
  assert.deepEqual(rateLimitsToUsage(FULL), {
    limits: [
      { kind: 'session', percent: 43, severity: 'normal', resets_at: new Date(RESET_5H * 1000).toISOString(), scope: null },
      { kind: 'weekly_all', percent: 75, severity: 'warning', resets_at: new Date(RESET_7D * 1000).toISOString(), scope: null },
    ],
  });
});

test('rateLimitsToUsage output reads as Session (5h) and Weekly (all models)', () => {
  const live = normalizeUsage(rateLimitsToUsage(FULL), null, null);
  assert.deepEqual(live.limits.map((l) => [l.label, l.percent, l.model]), [
    ['Session (5h)', 43, null],
    ['Weekly (all models)', 75, null],
  ]);
  assert.equal(live.plan, null);
  assert.equal(live.tier, null);
});

test('rateLimitsToUsage keeps a single window when the other is missing', () => {
  const r = rateLimitsToUsage(headers({
    'anthropic-ratelimit-unified-7d-utilization': '1',
    'anthropic-ratelimit-unified-7d-status': 'rejected',
  }));
  assert.deepEqual(r, { limits: [{ kind: 'weekly_all', percent: 100, severity: 'rejected', resets_at: null, scope: null }] });
});

test('rateLimitsToUsage returns null without usable headers', () => {
  assert.equal(rateLimitsToUsage(headers({})), null);
  assert.equal(rateLimitsToUsage(headers({
    'anthropic-ratelimit-unified-5h-utilization': 'n/a',
    'anthropic-ratelimit-unified-7d-utilization': ' ',
  })), null);
});

test('rateLimitsToUsage defaults unknown status to normal and drops a bad reset', () => {
  const r = rateLimitsToUsage(headers({
    'anthropic-ratelimit-unified-5h-utilization': '0.1',
    'anthropic-ratelimit-unified-5h-status': 'something_new',
    'anthropic-ratelimit-unified-5h-reset': '1e20',
  }));
  assert.deepEqual(r, { limits: [{ kind: 'session', percent: 10, severity: 'normal', resets_at: null, scope: null }] });
});

test('the probe request asks for a single output token', () => {
  assert.equal(PROBE_BODY.max_tokens, 1);
  assert.match(PROBE_BODY.model, /haiku/);
});
