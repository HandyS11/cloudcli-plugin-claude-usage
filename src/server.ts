import { createHash } from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseCredentials, unavailableLive, LiveCache, LiveResult, Credentials } from './live.js';
import { findOAuthToken, SETUP_TOKEN_NOTICE, setupTokenLive } from './oauth-token.js';
import { PlanNameCache } from './profile.js';
import { aggregate, isValidTimeZone } from './history.js';
import { createSessionLoader } from './transcripts.js';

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

// Claude Code renews its token only while it runs, so this is what the tab
// shows after some hours without using Claude. Signing in again is not needed.
const TOKEN_EXPIRED =
  'Claude Code\'s access token has expired, which happens when Claude hasn\'t been used for a few hours. To renew it, send Claude any message, then click refresh.';

/** Local, no-network checks — never throttled, so a fresh login shows up immediately. */
function readCredentials(): Credentials {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(CLAUDE_DIR, '.credentials.json'), 'utf-8');
  } catch {
    // No credentials file. A `claude setup-token` sign-in has none either:
    // getLive() answers it with a notice rather than "not signed in" (see oauth-token.ts).
    if (findOAuthToken(process.env, CLAUDE_DIR)) {
      throw Object.assign(new Error(SETUP_TOKEN_NOTICE), { status: 404, setupToken: true });
    }
    throw Object.assign(new Error('No Claude Code credentials found — sign in with the claude CLI first.'), { status: 404 });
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
    throw Object.assign(new Error(TOKEN_EXPIRED), { status: 401 });
  }
  return creds;
}

// The endpoint is shared with Claude Code's own /usage screen and rate-limits
// after only a few calls, so LiveCache polls it at most every 5 minutes and
// backs off on 429 (see live.ts).
const liveCache = new LiveCache(async () => {
  const creds = readCredentials();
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

// The plan's display name ("Ultra") is not in the credentials file; see profile.ts.
const planNames = new PlanNameCache(async (accessToken) => {
  const res = await fetch(PROFILE_URL, {
    headers: oauthHeaders(accessToken),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Profile endpoint returned HTTP ${res.status}.`);
  return res.json();
});

async function getLive(): Promise<LiveResult & { planName: string | null; notice?: string }> {
  try {
    const creds = readCredentials();
    const [live, planName] = await Promise.all([liveCache.get(), planNames.get(creds.accessToken)]);
    return { ...live, planName };
  } catch (err: any) {
    if (err?.setupToken) return setupTokenLive(Date.now()); // nothing is fetched
    return unavailableLive(err?.message || 'Live usage unavailable.', Date.now());
  }
}

// ── /history ───────────────────────────────────────────────────────────

const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

/** One file per Claude folder, as each server saves only its own transcripts. Null without a home folder to keep it in. */
function historyCacheFile(): string | null {
  const folder = createHash('sha256').update(path.resolve(PROJECTS_DIR)).digest('hex').slice(0, 12);
  try {
    const cacheDir = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
    return path.join(cacheDir, 'cloudcli-claude-usage', `history-${folder}.json`);
  } catch {
    return null;
  }
}

const loadSessions = createSessionLoader(PROJECTS_DIR, historyCacheFile());

async function getHistory(days: number, timeZone: string) {
  const agg = aggregate(await loadSessions(), days, Date.now(), timeZone);
  return { ...agg, timeZone };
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
      // Optional IANA zone for the day boundaries. Without it, or when this Node
      // does not know the zone, days are UTC dates; `timeZone` in the response
      // says which zone was used.
      const asked = url.searchParams.get('tz') || 'UTC';
      const tz = isValidTimeZone(asked) ? asked : 'UTC';
      res.end(JSON.stringify(await getHistory(days, tz)));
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
