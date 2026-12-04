import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseCredentials, LiveCache, LiveResult, Credentials, UsageResponse } from './live.js';
import { findOAuthToken, rateLimitsToUsage, MESSAGES_URL, ANTHROPIC_VERSION, PROBE_BODY } from './oauth-token.js';
import { PlanNameCache } from './profile.js';
import { aggregate } from './history.js';
import { loadSessions } from './transcripts.js';

const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';

function oauthHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'anthropic-beta': 'oauth-2025-04-20',
    'Content-Type': 'application/json',
  };
}

// ── /live ──────────────────────────────────────────────────────────────

/** Credentials, or a CLAUDE_CODE_OAUTH_TOKEN when there is no credentials file. */
type Auth = Credentials & { setupToken?: boolean };

/** Local, no-network checks — never throttled, so a fresh login shows up immediately. */
function readCredentials(): Auth {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(CLAUDE_DIR, '.credentials.json'), 'utf-8');
  } catch {
    // No credentials file: fall back to a `claude setup-token` token (see oauth-token.ts).
    const token = findOAuthToken(process.env, CLAUDE_DIR);
    if (token) return { accessToken: token, expired: false, plan: null, tier: null, setupToken: true };
    throw Object.assign(new Error('No Claude Code credentials found — sign in with the claude CLI first, or set CLAUDE_CODE_OAUTH_TOKEN.'), { status: 404 });
  }
  let credsJson: unknown;
  try {
    credsJson = JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('No Claude Code credentials found — sign in with the claude CLI first.'), { status: 404 });
  }
  const creds = parseCredentials(credsJson, Date.now());
  if (!creds) throw Object.assign(new Error('Unrecognized credentials file format.'), { status: 500 });
  if (creds.expired) {
    throw Object.assign(new Error('OAuth token expired — run claude to refresh it, then retry.'), { status: 401 });
  }
  return creds;
}

// The endpoint is shared with Claude Code's own /usage screen and rate-limits
// after only a few calls, so LiveCache polls it at most every 5 minutes and
// backs off on 429 (see live.ts).
const liveCache = new LiveCache(async () => {
  const creds = readCredentials();
  if (creds.setupToken) return fetchSetupTokenUsage(creds.accessToken);
  const res = await fetch(USAGE_URL, {
    headers: oauthHeaders(creds.accessToken),
    signal: AbortSignal.timeout(10_000),
  });
  return {
    status: res.status,
    retryAfter: res.headers.get('retry-after'),
    body: res.ok ? await res.json() : null,
    plan: creds.plan,
    tier: creds.tier,
  };
});

// /api/oauth/usage always answers a setup token with 429, so read the limits from
// the rate-limit headers of a 1-token Messages call instead. It goes through the
// same LiveCache, so it is made at most every 5 minutes too.
async function fetchSetupTokenUsage(accessToken: string): Promise<UsageResponse> {
  const res = await fetch(MESSAGES_URL, {
    method: 'POST',
    headers: { ...oauthHeaders(accessToken), 'anthropic-version': ANTHROPIC_VERSION },
    body: JSON.stringify(PROBE_BODY),
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel();
  const body = rateLimitsToUsage((name) => res.headers.get(name));
  return {
    // A 429 that carries the headers means a window is used up: that is a reading,
    // not a rate limit on this call. Without the headers, the status is passed on
    // so LiveCache backs off as usual.
    status: body || res.ok ? 200 : res.status,
    retryAfter: res.headers.get('retry-after'),
    body: body ?? { limits: [] },
    plan: null,
    tier: null,
  };
}

// The plan's display name ("Ultra") is not in the credentials file; see profile.ts.
const planNames = new PlanNameCache(async (accessToken) => {
  const res = await fetch(PROFILE_URL, {
    headers: oauthHeaders(accessToken),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Profile endpoint returned HTTP ${res.status}.`);
  return res.json();
});

async function getLive(): Promise<LiveResult & { planName: string | null }> {
  const creds = readCredentials();
  // Setup tokens are scoped to inference: skip the profile call, so no plan name (and no badge).
  const [live, planName] = await Promise.all([
    liveCache.get(),
    creds.setupToken ? null : planNames.get(creds.accessToken),
  ]);
  return { ...live, planName };
}

// ── /history ───────────────────────────────────────────────────────────

async function getHistory(days: number) {
  return aggregate(await loadSessions(path.join(CLAUDE_DIR, 'projects')), days, Date.now());
}

// ── HTTP wiring ────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  try {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/live') {
      res.end(JSON.stringify(await getLive()));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/history') {
      const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 30, 1), 365);
      res.end(JSON.stringify(await getHistory(days)));
      return;
    }
    res.writeHead(404);
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (err: any) {
    res.writeHead(typeof err?.status === 'number' ? err.status : 500);
    res.end(JSON.stringify({ error: err?.message ?? 'Internal error' }));
  }
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr !== 'string') {
    // Signal readiness to the host — this JSON line is required
    console.log(JSON.stringify({ ready: true, port: addr.port }));
  }
});
