import fs from 'node:fs';
import path from 'node:path';
import { parseTranscriptLine, projectLabel, SessionEntries, UsageEntry } from './history.js';

const CACHE_VERSION = 1;
const FINGERPRINT_BYTES = 1024;
const USAGE_MARKER = Buffer.from('"usage"');
const NEWLINE = 0x0a;

/** What is known of one transcript, so that only what was appended to it has to be read. */
interface FileState {
  size: number;
  mtimeMs: number;
  /** End of the last complete line read. */
  offset: number;
  /** The bytes just before `offset`: when they changed, the file was rewritten, not appended to. */
  fingerprint: string;
  entries: UsageEntry[];
}

async function fingerprintAt(file: string, offset: number): Promise<string> {
  const length = Math.min(FINGERPRINT_BYTES, offset);
  if (length === 0) return '';
  const handle = await fs.promises.open(file, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, offset - length);
    return buffer.toString('base64', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Yields each complete line from `start` on, with the offset just after it. */
async function* completeLines(file: string, start: number): AsyncGenerator<{ line: Buffer; end: number }> {
  let position = start;
  let pending: Buffer[] = []; // the pieces of a line that spans several chunks
  for await (const chunk of fs.createReadStream(file, { start, highWaterMark: 1024 * 1024 }) as AsyncIterable<Buffer>) {
    let lineStart = 0;
    let newline: number;
    while ((newline = chunk.indexOf(NEWLINE, lineStart)) !== -1) {
      const line = Buffer.concat([...pending, chunk.subarray(lineStart, newline)]);
      pending = [];
      lineStart = newline + 1;
      yield { line, end: position + lineStart };
    }
    if (lineStart < chunk.length) pending.push(chunk.subarray(lineStart));
    position += chunk.length;
  }
}

// Streamed rather than read whole: a cold scan can cover hundreds of MB, and
// blocking the event loop that long makes the /live request running beside it
// hit its own timeout even though the endpoint has already answered.
async function readSessionFile(file: string, known: FileState | undefined): Promise<FileState> {
  const { size, mtimeMs } = await fs.promises.stat(file);
  if (known?.size === size && known.mtimeMs === mtimeMs) return known;
  const appended = known !== undefined
    && size >= known.offset
    && await fingerprintAt(file, known.offset) === known.fingerprint;
  const entries = appended ? [...known.entries] : [];
  let offset = appended ? known.offset : 0;
  for await (const { line, end } of completeLines(file, offset)) {
    offset = end;
    // Checked on the raw bytes: most lines carry no usage and need no decoding.
    const e = line.includes(USAGE_MARKER) ? parseTranscriptLine(line.toString('utf-8')) : null;
    if (e) entries.push(e);
  }
  return { size, mtimeMs, offset, fingerprint: await fingerprintAt(file, offset), entries };
}

async function loadCache(cacheFile: string): Promise<Map<string, FileState>> {
  try {
    const cache = JSON.parse(await fs.promises.readFile(cacheFile, 'utf-8'));
    if (cache?.version === CACHE_VERSION) return new Map(cache.files);
  } catch {
    // no cache yet, or an unreadable one — everything is read again
  }
  return new Map();
}

async function saveCache(cacheFile: string, files: Map<string, FileState>): Promise<void> {
  const temporary = `${cacheFile}.${process.pid}.tmp`;
  try {
    await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
    await fs.promises.writeFile(temporary, JSON.stringify({ version: CACHE_VERSION, files: [...files] }), { mode: 0o600 });
    await fs.promises.rename(temporary, cacheFile);
  } catch (err) {
    // costs a longer scan after the next restart, nothing else
    console.error('Could not save the usage history cache:', (err as Error).message);
  }
}

async function listTranscripts(projectsDir: string): Promise<string[]> {
  let dirs: fs.Dirent[] = [];
  try {
    dirs = await fs.promises.readdir(projectsDir, { withFileTypes: true });
  } catch {
    // no transcripts at all — aggregate over nothing, frontend shows empty state
  }
  const files: string[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const full = path.join(projectsDir, dir.name);
    try {
      files.push(...(await fs.promises.readdir(full)).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(full, f)));
    } catch {
      /* unreadable directory — skip */
    }
  }
  return files;
}

/**
 * Reads every session under `projectsDir`. What was read is kept in memory and
 * in `cacheFile`, so later scans, also after a restart, only read what is new.
 */
export function createSessionLoader(projectsDir: string, cacheFile: string): () => Promise<SessionEntries[]> {
  let known: Map<string, FileState> | null = null;
  let inflight: Promise<SessionEntries[]> | null = null;

  async function scan(): Promise<SessionEntries[]> {
    const before = known ?? await loadCache(cacheFile);
    const files = new Map<string, FileState>();
    for (const file of await listTranscripts(projectsDir)) {
      try {
        files.set(file, await readSessionFile(file, before.get(file)));
      } catch {
        /* unreadable file — skip */
      }
    }
    known = files;
    const changed = files.size !== before.size || [...files].some(([file, state]) => before.get(file) !== state);
    if (changed) await saveCache(cacheFile, files);
    return [...files].map(([file, { entries }]) => ({ project: projectLabel(path.basename(path.dirname(file))), entries }));
  }

  // Concurrent callers share one scan.
  return () => {
    inflight ??= scan().finally(() => { inflight = null; });
    return inflight;
  };
}
