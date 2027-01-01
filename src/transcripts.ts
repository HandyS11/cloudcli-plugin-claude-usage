import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isUsageEntry, parseTranscriptLine, projectLabel, SessionEntries, UsageEntry } from './history.js';

// Raise it when FileState changes, or what parseTranscriptLine returns for a line:
// the lines behind cached entries are not parsed again.
const CACHE_VERSION = 1;
const CHUNK_BYTES = 1024 * 1024;
const EDGE_BYTES = 1024;
const USAGE_MARKER = Buffer.from('"usage"');
const NEWLINE = 0x0a;

/** What is known of one transcript, so that only what was appended to it has to be read. */
interface FileState {
  size: number;
  mtimeMs: number;
  ino: number;
  /** End of the last complete line read. */
  offset: number;
  /** Of the part before `offset`: when it changed, the file was rewritten, not appended to. */
  fingerprint: string;
  /** From the complete lines. */
  entries: UsageEntry[];
  /** From a last line without a newline. It may still be being written, so it is read again next time. */
  unfinished: UsageEntry | null;
}

/** The first and the last bytes of the part of a transcript that was read. */
interface Edges {
  head: Buffer;
  tail: Buffer;
}

function extendEdges({ head, tail }: Edges, block: Buffer): Edges {
  return {
    head: Buffer.concat([head, block.subarray(0, EDGE_BYTES - head.length)]),
    tail: Buffer.concat([tail, block.subarray(-EDGE_BYTES)]).subarray(-EDGE_BYTES),
  };
}

/** A hash, because these bytes are conversation text, which must not end up in the cache. */
function fingerprintOf({ head, tail }: Edges): string {
  return createHash('sha256').update(head).update(tail).digest('base64');
}

async function readAt(handle: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(length), 0, length, position);
  return buffer.subarray(0, bytesRead);
}

/** The edges of the part `known` covers, or null when the file is not that one with more appended to it. */
async function knownEdges(handle: fs.promises.FileHandle, stat: fs.Stats, known: FileState): Promise<Edges | null> {
  if (stat.ino !== known.ino || stat.size < known.offset || known.offset === 0) return null;
  const length = Math.min(EDGE_BYTES, known.offset);
  const edges = { head: await readAt(handle, 0, length), tail: await readAt(handle, known.offset - length, length) };
  return fingerprintOf(edges) === known.fingerprint ? edges : null;
}

/** Yields the file from `position` on in blocks of complete lines, then what follows the last newline, if anything. */
async function* lineBlocks(handle: fs.promises.FileHandle, position: number): AsyncGenerator<{ block: Buffer; complete: boolean }> {
  let pending: Buffer[] = []; // the pieces of a line that spans several chunks
  for (;;) {
    const chunk = await readAt(handle, position, CHUNK_BYTES);
    if (chunk.length === 0) break;
    position += chunk.length;
    const end = chunk.lastIndexOf(NEWLINE) + 1;
    if (end > 0) {
      yield { block: Buffer.concat([...pending, chunk.subarray(0, end)]), complete: true };
      pending = [];
    }
    if (end < chunk.length) pending.push(chunk.subarray(end));
  }
  if (pending.length > 0) yield { block: Buffer.concat(pending), complete: false };
}

function* usageIn(block: Buffer): Generator<UsageEntry> {
  for (let start = 0; start < block.length;) {
    const newline = block.indexOf(NEWLINE, start);
    const end = newline === -1 ? block.length : newline;
    const line = block.subarray(start, end);
    // Checked on the raw bytes: most lines carry no usage and need no decoding.
    const e = line.includes(USAGE_MARKER) ? parseTranscriptLine(line.toString('utf-8')) : null;
    if (e) yield e;
    start = end + 1;
  }
}

// Read in chunks rather than whole: a cold scan can cover hundreds of MB, and
// blocking the event loop that long makes the /live request running beside it
// hit its own timeout even though the endpoint has already answered.
async function readTranscript(handle: fs.promises.FileHandle, known: FileState | undefined): Promise<FileState> {
  const stat = await handle.stat();
  const resumed = known ? await knownEdges(handle, stat, known) : null;
  const entries = known && resumed ? [...known.entries] : [];
  let offset = known && resumed ? known.offset : 0;
  // Followed along from the bytes that are parsed, not read afterwards: the
  // file may be rewritten in between, and would then pass for the one parsed.
  let edges = resumed ?? { head: Buffer.alloc(0), tail: Buffer.alloc(0) };
  let unfinished: UsageEntry | null = null;
  for await (const { block, complete } of lineBlocks(handle, offset)) {
    if (complete) {
      for (const e of usageIn(block)) entries.push(e);
      offset += block.length;
      edges = extendEdges(edges, block);
    } else {
      [unfinished = null] = usageIn(block);
    }
  }
  const { size, mtimeMs, ino } = stat;
  return { size, mtimeMs, ino, offset, fingerprint: fingerprintOf(edges), entries, unfinished };
}

async function readSessionFile(file: string, known: FileState | undefined): Promise<FileState> {
  const { size, mtimeMs } = await fs.promises.stat(file);
  if (known?.size === size && known.mtimeMs === mtimeMs) return known;
  const handle = await fs.promises.open(file, 'r');
  try {
    return await readTranscript(handle, known);
  } finally {
    await handle.close();
  }
}

function isFileState(v: any): v is FileState {
  return [v?.size, v?.mtimeMs, v?.ino, v?.offset].every(Number.isFinite)
    && typeof v.fingerprint === 'string'
    && Array.isArray(v.entries) && v.entries.every(isUsageEntry)
    && (v.unfinished === null || isUsageEntry(v.unfinished));
}

async function loadCache(cacheFile: string): Promise<Map<string, FileState>> {
  try {
    const cache = JSON.parse(await fs.promises.readFile(cacheFile, 'utf-8'));
    if (cache?.version === CACHE_VERSION) {
      return new Map((cache.files as [string, unknown][]).filter((file): file is [string, FileState] => isFileState(file[1])));
    }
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
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
}

/** False when a file or folder is only unreadable for now, as with too many open files: what is known of it still holds. */
function isGone(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * The transcripts under `projectsDir`: each project's `<session>.jsonl` files, and those of the
 * subagents a session started. For a folder that cannot be read for now, those already `known`.
 */
async function listTranscripts(projectsDir: string, known: string[]): Promise<string[]> {
  type Pick = (item: fs.Dirent, full: string) => Promise<string[]>;

  async function filesIn(dir: string, pick: Pick): Promise<string[]> {
    let items: fs.Dirent[];
    try {
      items = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      // usually no such folder: no transcripts at all, or a session without subagents
      return isGone(err) ? [] : known.filter((f) => f.startsWith(dir + path.sep));
    }
    const files: string[] = [];
    for (const item of items) files.push(...await pick(item, path.join(dir, item.name)));
    return files;
  }

  // At any depth, because a workflow run has its own folder. Other files
  // there, such as that run's journal.jsonl, are not transcripts.
  const subagents: Pick = async (item, full) => {
    if (item.isDirectory()) return await filesIn(full, subagents);
    return item.name.startsWith('agent-') && item.name.endsWith('.jsonl') ? [full] : [];
  };
  const sessions: Pick = async (item, full) => {
    if (item.name.endsWith('.jsonl')) return [full];
    return item.isDirectory() ? await filesIn(path.join(full, 'subagents'), subagents) : [];
  };
  return filesIn(projectsDir, async (item, full) => (item.isDirectory() ? await filesIn(full, sessions) : []));
}

/**
 * Subagents are part of the session that started them, also when its own transcript is gone.
 * That transcript goes first, as the first copy of a message counts: a forked subagent's starts
 * with a message of the session as it was while being written, with too few output tokens.
 */
function groupBySession(projectsDir: string, files: Map<string, FileState>): SessionEntries[] {
  const sessions = new Map<string, SessionEntries>();
  for (const [file, { entries, unfinished }] of files) {
    const [project, name, ...below] = path.relative(projectsDir, file).split(path.sep);
    const key = path.join(project, path.basename(name, '.jsonl'));
    const others = sessions.get(key)?.entries ?? [];
    const own = unfinished ? [...entries, unfinished] : entries;
    sessions.set(key, {
      project: projectLabel(project),
      entries: below.length === 0 ? own.concat(others) : others.concat(own),
    });
  }
  return [...sessions.values()];
}

/**
 * Reads every session under `projectsDir`. What was read is kept in memory and
 * in `cacheFile`, so later scans, also after a restart, only read what is new.
 * Without a `cacheFile` (null) it is kept in memory only.
 */
export function createSessionLoader(projectsDir: string, cacheFile: string | null): () => Promise<SessionEntries[]> {
  let known: Map<string, FileState> | null = null;
  let inflight: Promise<SessionEntries[]> | null = null;

  async function scan(): Promise<SessionEntries[]> {
    const before = known ?? (cacheFile === null ? new Map<string, FileState>() : await loadCache(cacheFile));
    const files = new Map<string, FileState>();
    for (const file of await listTranscripts(projectsDir, [...before.keys()])) {
      const state = before.get(file);
      try {
        files.set(file, await readSessionFile(file, state));
      } catch (err) {
        // unreadable file — skip, unless it could be read before
        if (state && !isGone(err)) files.set(file, state);
      }
    }
    known = files;
    const changed = files.size !== before.size || [...files].some(([file, state]) => before.get(file) !== state);
    if (changed && cacheFile !== null) await saveCache(cacheFile, files);
    return groupBySession(projectsDir, files);
  }

  // Concurrent callers share one scan.
  return () => {
    inflight ??= scan().finally(() => { inflight = null; });
    return inflight;
  };
}
