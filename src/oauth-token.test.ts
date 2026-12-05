import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { findOAuthToken, TOKEN_VAR, SETUP_TOKEN_NOTICE, setupTokenLive } from './oauth-token.js';
import { emptyLimitsText } from './index.js';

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

test('the setup-token notice names the variable and says history still works', () => {
  assert.match(SETUP_TOKEN_NOTICE, /CLAUDE_CODE_OAUTH_TOKEN/);
  assert.match(SETUP_TOKEN_NOTICE, /History below still works/);
});

test('setupTokenLive answers with no limits and the notice', () => {
  assert.deepEqual(setupTokenLive(1234), {
    plan: null, tier: null, planName: null, limits: [],
    fetchedAt: 1234, stale: false, error: null, retryAt: null,
    notice: SETUP_TOKEN_NOTICE,
  });
});

test('emptyLimitsText shows the notice, or the usual text without one', () => {
  assert.equal(emptyLimitsText(setupTokenLive(0)), SETUP_TOKEN_NOTICE);
  assert.equal(emptyLimitsText({ notice: null }), 'No limit data available.');
  assert.equal(emptyLimitsText({}), 'No limit data available.');
  assert.equal(emptyLimitsText(null), 'No limit data available.');
});
