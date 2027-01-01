import { estimateCost, TokenCounts } from './pricing.js';

export interface UsageEntry {
  id: string;
  timestamp: string;
  model: string;
  tokens: TokenCounts;
}

export interface SessionEntries {
  project: string;
  entries: UsageEntry[];
}

export interface HistoryAggregate {
  daily: { date: string; tokens: TokenCounts; cost: number }[];
  byModel: { model: string; tokens: TokenCounts; cost: number | null }[];
  byProject: { project: string; tokens: TokenCounts; cost: number | null }[];
  totals: { tokens: TokenCounts; cost: number; sessions: number; messages: number };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/** True when `v`, read back from JSON, has the shape of a UsageEntry. */
export function isUsageEntry(v: any): v is UsageEntry {
  return [v?.id, v?.timestamp, v?.model].every((s) => typeof s === 'string')
    && [v.tokens?.input, v.tokens?.output, v.tokens?.cacheCreate, v.tokens?.cacheRead].every(Number.isFinite);
}

/**
 * Parse one transcript JSONL line; null when it carries no billable usage.
 * Results are cached on disk: when they change, raise CACHE_VERSION in transcripts.ts.
 */
export function parseTranscriptLine(line: string): UsageEntry | null {
  if (!line.includes('"usage"')) return null; // fast path
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  const msg = obj?.message;
  const usage = msg?.usage;
  if (!msg?.id || !msg?.model || !usage || typeof obj.timestamp !== 'string') return null;
  if (msg.model === '<synthetic>') return null;
  return {
    id: msg.id,
    timestamp: obj.timestamp,
    model: msg.model,
    tokens: {
      input: num(usage.input_tokens),
      output: num(usage.output_tokens),
      cacheCreate: num(usage.cache_creation_input_tokens),
      cacheRead: num(usage.cache_read_input_tokens),
    },
  };
}

/** "-home-user-projects-Foo" -> "Foo"; falls back to the trimmed dir name. */
export function projectLabel(dirName: string): string {
  const m = /-projects-(.+)$/.exec(dirName);
  return m ? m[1] : dirName.replace(/^-/, '');
}

function zero(): TokenCounts {
  return { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
}

function add(a: TokenCounts, b: TokenCounts): void {
  a.input += b.input;
  a.output += b.output;
  a.cacheCreate += b.cacheCreate;
  a.cacheRead += b.cacheRead;
}

function totalOf(t: TokenCounts): number {
  return t.input + t.output + t.cacheCreate + t.cacheRead;
}

interface Bucket { tokens: TokenCounts; cost: number | null }

/** Add one message to a model or project bucket. Its cost stays null until a priced model contributes. */
function addToBucket(map: Map<string, Bucket>, key: string, tokens: TokenCounts, cost: number | null): void {
  const b = map.get(key) ?? { tokens: zero(), cost: null };
  add(b.tokens, tokens);
  if (cost !== null) b.cost = (b.cost ?? 0) + cost;
  map.set(key, b);
}

/** True when `timeZone` is an IANA time zone this runtime knows ("UTC", "Asia/Shanghai"). */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

const DAY_MS = 86_400_000;
// Every UTC offset in use is a multiple of 15 minutes, so the local date is the
// same for every instant in an epoch-aligned 15-minute slot.
const SLOT_MS = 15 * 60_000;

/** Maps an epoch-ms timestamp to its "YYYY-MM-DD" date in `timeZone`. */
function dayKeyIn(timeZone: string): (ms: number) => string {
  if (timeZone === 'UTC') return (ms) => new Date(ms).toISOString().slice(0, 10);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const memo = new Map<number, string>();
  return (ms) => {
    const slot = Math.floor(ms / SLOT_MS);
    let key = memo.get(slot);
    if (key === undefined) {
      const parts = Object.fromEntries(fmt.formatToParts(ms).map((p) => [p.type, p.value]));
      key = `${parts.year}-${parts.month}-${parts.day}`;
      memo.set(slot, key);
    }
    return key;
  };
}

/** The `days` dates ending with `today` ("YYYY-MM-DD"), oldest first. */
function dateRange(today: string, days: number): string[] {
  const todayMs = Date.parse(`${today}T00:00:00Z`);
  const out: string[] = [];
  for (let i = days - 1; i >= 0; i--) out.push(new Date(todayMs - i * DAY_MS).toISOString().slice(0, 10));
  return out;
}

/** Days are calendar dates in `timeZone` (default UTC); an invalid zone throws a RangeError. */
export function aggregate(sessions: SessionEntries[], days: number, nowMs: number, timeZone = 'UTC'): HistoryAggregate {
  const dayKey = dayKeyIn(timeZone);
  const dates = dateRange(dayKey(nowMs), days);
  const inWindow = new Set(dates);
  // Cheap bounds first; the exact check is by local date. ±1 day covers any UTC offset.
  const lowMs = Date.parse(`${dates[0]}T00:00:00Z`) - DAY_MS;
  const highMs = Date.parse(`${dates[dates.length - 1]}T00:00:00Z`) + 2 * DAY_MS;
  const seen = new Set<string>();
  const byDay = new Map<string, { tokens: TokenCounts; cost: number }>();
  const byModel = new Map<string, Bucket>();
  const byProject = new Map<string, Bucket>();
  const totals = { tokens: zero(), cost: 0, sessions: 0, messages: 0 };

  for (const session of sessions) {
    let sessionActive = false;
    for (const e of session.entries) {
      const ts = Date.parse(e.timestamp);
      if (!Number.isFinite(ts) || ts < lowMs || ts >= highMs) continue;
      const day = dayKey(ts);
      if (!inWindow.has(day)) continue;
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      sessionActive = true;

      const cost = estimateCost(e.model, e.tokens);
      totals.messages += 1;
      add(totals.tokens, e.tokens);
      totals.cost += cost ?? 0;

      const d = byDay.get(day) ?? { tokens: zero(), cost: 0 };
      add(d.tokens, e.tokens);
      d.cost += cost ?? 0;
      byDay.set(day, d);

      addToBucket(byModel, e.model, e.tokens, cost);
      addToBucket(byProject, session.project, e.tokens, cost);
    }
    if (sessionActive) totals.sessions += 1;
  }

  // Zero-filled ascending day series ending today (in timeZone).
  const daily: HistoryAggregate['daily'] = dates.map((date) => {
    const d = byDay.get(date);
    return { date, tokens: d?.tokens ?? zero(), cost: d?.cost ?? 0 };
  });

  const rank = (m: Map<string, Bucket>) =>
    [...m.entries()]
      .sort((a, b) => totalOf(b[1].tokens) - totalOf(a[1].tokens))
      .map(([key, v]) => ({ key, tokens: v.tokens, cost: v.cost }));

  return {
    daily,
    byModel: rank(byModel).map(({ key, ...v }) => ({ model: key, ...v })),
    byProject: rank(byProject).map(({ key, ...v }) => ({ project: key, ...v })),
    totals,
  };
}
