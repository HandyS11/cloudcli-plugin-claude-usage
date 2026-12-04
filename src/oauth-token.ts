// Support for CLAUDE_CODE_OAUTH_TOKEN (the long-lived token from
// `claude setup-token`), used on servers and in containers that have no
// ~/.claude/.credentials.json.
//
// /api/oauth/usage answers such tokens with HTTP 429 every time, so the
// limits are read instead from the `anthropic-ratelimit-unified-*` headers of a
// minimal Messages API call (Haiku, max_tokens 1). Those headers only cover the
// 5-hour and 7-day windows: no per-model weekly limits and no plan name.

import fs from 'node:fs';
import path from 'node:path';

export const TOKEN_VAR = 'CLAUDE_CODE_OAUTH_TOKEN';

export const MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';
/** The smallest request that returns the rate-limit headers. */
export const PROBE_BODY = {
  model: 'claude-haiku-5-5',
  max_tokens: 1,
  system: "You are Claude Code, Anthropic's official CLI for Claude.",
  messages: [{ role: 'user', content: 'hi' }],
};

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
 * Returns null when neither has a usable value. The token is never written anywhere.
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

const WINDOWS = [
  { key: '5h', kind: 'session' },
  { key: '7d', kind: 'weekly_all' },
] as const;

const SEVERITY: Record<string, string> = {
  allowed: 'normal',
  allowed_warning: 'warning',
  rejected: 'rejected',
};

function num(value: string | null): number | null {
  if (value === null || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Unix seconds → ISO string, or null when absent or out of range. */
function isoFromSeconds(secs: number | null): string | null {
  if (!secs) return null;
  const d = new Date(secs * 1000);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * Turns the `anthropic-ratelimit-unified-{5h,7d}-*` response headers into a body
 * shaped like the /api/oauth/usage response, so normalizeUsage() can read it.
 * Returns null when neither window is present.
 */
export function rateLimitsToUsage(getHeader: (name: string) => string | null): { limits: unknown[] } | null {
  const limits = [];
  for (const { key, kind } of WINDOWS) {
    const header = (field: string) => getHeader(`anthropic-ratelimit-unified-${key}-${field}`);
    const utilization = num(header('utilization')); // 0..1
    if (utilization === null) continue;
    limits.push({
      kind,
      percent: Math.round(utilization * 100),
      severity: SEVERITY[header('status') ?? ''] ?? 'normal',
      resets_at: isoFromSeconds(num(header('reset'))),
      scope: null,
    });
  }
  return limits.length > 0 ? { limits } : null;
}
