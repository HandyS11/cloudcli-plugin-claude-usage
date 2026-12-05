// Detection of CLAUDE_CODE_OAUTH_TOKEN (the long-lived token from
// `claude setup-token`), used on servers and in containers that have no
// ~/.claude/.credentials.json.
//
// Live plan limits are not available for this sign-in (/api/oauth/usage
// answers such tokens with HTTP 429), so the token is only detected, never
// sent anywhere: the live section explains why it is empty instead of
// reporting missing credentials.

import fs from 'node:fs';
import path from 'node:path';
import type { LiveResult } from './live.js';

export const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';

/** Shown in the live section when Claude Code is signed in with a setup token. */
export const SETUP_TOKEN_NOTICE =
  'Signed in with a setup token (CLAUDE_CODE_OAUTH_TOKEN): live plan limits aren\'t available for this sign-in. History below still works.';

/**
 * The /live answer for a setup-token sign-in: no limits, and a notice saying why.
 * It is a normal (200) answer because the host's rpc() drops the body of an
 * error answer, so an error message would only show as "RPC error 404".
 */
export function setupTokenLive(nowMs: number): LiveResult & { planName: null; notice: string } {
  return {
    plan: null, tier: null, planName: null, limits: [],
    fetchedAt: nowMs, stale: false, error: null, retryAt: null,
    notice: SETUP_TOKEN_NOTICE,
  };
}

type ReadFile = (file: string) => string;
const readUtf8: ReadFile = (file) => fs.readFileSync(file, 'utf-8');

/** Claude Code treats the value "empty" as unset. */
function usable(value: unknown): string | null {
  return typeof value === 'string' && value !== '' && value !== 'empty' ? value : null;
}

/**
 * Finds CLAUDE_CODE_OAUTH_TOKEN, in order:
 *   1. this process's environment;
 *   2. `env.CLAUDE_CODE_OAUTH_TOKEN` in <claudeDir>/settings.json (CloudCLI
 *      starts plugin servers without the variable, so this is the usual source).
 * Returns null when neither has a usable value.
 */
export function findOAuthToken(
  env: Record<string, string | undefined>,
  claudeDir: string,
  readFile: ReadFile = readUtf8,
): string | null {
  const own = usable(env[TOKEN_VAR]);
  if (own) return own;
  try {
    const settings = JSON.parse(readFile(path.join(claudeDir, 'settings.json')));
    return usable((settings as any)?.env?.[TOKEN_VAR]);
  } catch {
    return null; // no settings.json, or not valid JSON
  }
}
