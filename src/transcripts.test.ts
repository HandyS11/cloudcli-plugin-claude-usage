import test, { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { aggregate } from './history.js';
import { createSessionLoader } from './transcripts.js';

const LINE = JSON.stringify({
  type: 'assistant',
  timestamp: '2026-10-30T08:00:00.000Z',
  message: { id: 'msg_1', model: 'claude-opus-4-8', usage: { input_tokens: 1, output_tokens: 2 } },
});

const cacheFileOf = (dir: string): string => path.join(dir, 'cache', 'history.json');
const loader = (dir: string) => createSessionLoader(dir, cacheFileOf(dir));
const withId = (id: string): string => LINE.replace('msg_1', id);

function fixture(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cu-transcripts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '-root-demo'));
  return dir;
}

const byName = (a: string, b: string): number => a.localeCompare(b);

/** Writes a file holding one message, at a path below the fixture's only project. */
function writeMessage(dir: string, file: string, id: string): void {
  const full = path.join(dir, '-root-demo', file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `${withId(id)}\n`);
}

/** What is loaded, each session as its project followed by its sorted message ids. */
async function sessionsOf(load: ReturnType<typeof loader>): Promise<string[]> {
  return (await load())
    .map(({ project, entries }) => `${project}: ${entries.map((e) => e.id).sort(byName).join(' ')}`)
    .sort(byName);
}

test('the loader parses transcripts and skips what it cannot read', async (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, '-root-demo', 'a.jsonl'), `${LINE}\nnot json\n${LINE}\n`);
  fs.mkdirSync(path.join(dir, '-root-demo', 'broken.jsonl'));
  const sessions = await loader(dir)();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].entries.length, 2);
});

test('a missing projects directory yields no sessions', async (t) => {
  assert.deepEqual(await loader(path.join(fixture(t), 'absent'))(), []);
});

test('the event loop keeps turning while a large transcript is parsed', async (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, '-root-demo', 'big.jsonl'), `${LINE}\n`.repeat(50_000));
  let turns = 0;
  let scanning = true;
  const spin = () => { if (scanning) { turns++; setImmediate(spin); } };
  setImmediate(spin);
  const sessions = await loader(dir)();
  scanning = false;
  assert.equal(sessions[0].entries.length, 50_000);
  assert.ok(turns > 10, `expected the loop to keep turning, got ${turns} turns`);
});

test('concurrent callers share one scan', async (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, '-root-demo', 'a.jsonl'), `${LINE}\n`);
  const load = loader(dir);
  const first = load();
  assert.equal(load(), first);
  await first;
});

async function idsOf(load: ReturnType<typeof loader>): Promise<string[]> {
  return (await load()).flatMap((s) => s.entries.map((e) => e.id));
}

test('after a restart only what was appended is parsed', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, '-root-demo', 'a.jsonl');
  fs.writeFileSync(file, `${withId('a')}\n`);
  await loader(dir)();
  // Marks the cached entry: it survives only if that part is not read again.
  const cache = fs.readFileSync(cacheFileOf(dir), 'utf-8');
  fs.writeFileSync(cacheFileOf(dir), cache.replace('"id":"a"', '"id":"cached"'));
  fs.appendFileSync(file, `${withId('b')}\n`);
  assert.deepEqual(await idsOf(loader(dir)), ['cached', 'b']);
});

test('a half-written line is read once it is complete', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, '-root-demo', 'a.jsonl');
  const load = loader(dir);
  fs.writeFileSync(file, `${withId('a')}\n${withId('b').slice(0, 20)}`);
  assert.deepEqual(await idsOf(load), ['a']);
  fs.appendFileSync(file, `${withId('b').slice(20)}\n`);
  assert.deepEqual(await idsOf(load), ['a', 'b']);
});

test('a line longer than a read chunk is parsed', async (t) => {
  const dir = fixture(t);
  const long = JSON.stringify({ ...JSON.parse(withId('long')), padding: 'é'.repeat(1_500_000) });
  fs.writeFileSync(path.join(dir, '-root-demo', 'a.jsonl'), `${withId('a')}\n${long}\n${withId('b')}\n`);
  assert.deepEqual(await idsOf(loader(dir)), ['a', 'long', 'b']);
});

test('a rewritten transcript is read again and a deleted one is dropped', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, '-root-demo', 'a.jsonl');
  const load = loader(dir);
  fs.writeFileSync(file, `${withId('a')}\n`);
  await load();
  fs.writeFileSync(file, `${withId('x')}\n${withId('y')}\n`);
  assert.deepEqual(await idsOf(load), ['x', 'y']);
  fs.rmSync(file);
  assert.deepEqual(await idsOf(load), []);
});

test('an unreadable cache is ignored', async (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, '-root-demo', 'a.jsonl'), `${withId('a')}\n`);
  fs.mkdirSync(path.dirname(cacheFileOf(dir)));
  for (const broken of ['{"version":1', '{"version":1}', '{"version":1,"files":[["x"]]}']) {
    fs.writeFileSync(cacheFileOf(dir), broken);
    assert.deepEqual(await idsOf(loader(dir)), ['a']);
  }
});

/** Every string in a JSON value, at any depth. */
function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return value !== null && typeof value === 'object' ? Object.values(value).flatMap(stringsIn) : [];
}

test('the cache holds no transcript text, not even encoded', async (t) => {
  const dir = fixture(t);
  const prompt = JSON.stringify({ type: 'last-prompt', lastPrompt: 'my password is hunter2' });
  fs.writeFileSync(path.join(dir, '-root-demo', 'a.jsonl'), `${withId('a')}\n${prompt}\n`);
  await loader(dir)();
  const strings = stringsIn(JSON.parse(fs.readFileSync(cacheFileOf(dir), 'utf-8')));
  assert.ok(strings.includes('a'), 'the cache should hold the message id');
  for (const s of strings) {
    for (const text of [s, Buffer.from(s, 'base64').toString(), Buffer.from(s, 'hex').toString()]) {
      assert.doesNotMatch(text, /hunter2/);
    }
  }
});

test('a malformed cache entry is read again', async (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, '-root-demo', 'a.jsonl'), `${withId('a')}\n`);
  await loader(dir)();
  const good = fs.readFileSync(cacheFileOf(dir), 'utf-8');
  const broken: Record<string, (file: [string, any]) => void> = {
    'no state': (file) => { file[1] = null; },
    'no entries': ([, state]) => { delete state.entries; },
    'an entry without tokens': ([, state]) => { delete state.entries[0].tokens; },
    'a token count that is no number': ([, state]) => { state.entries[0].tokens.input = '1'; },
    'no offset': ([, state]) => { delete state.offset; },
    'no fingerprint': ([, state]) => { delete state.fingerprint; },
  };
  for (const [what, damage] of Object.entries(broken)) {
    const cache = JSON.parse(good);
    damage(cache.files[0]);
    fs.writeFileSync(cacheFileOf(dir), JSON.stringify(cache));
    const sessions = await loader(dir)();
    assert.deepEqual(sessions.flatMap((s) => s.entries?.map((e) => [e.id, e.tokens?.input])), [['a', 1]], what);
    assert.equal(fs.readFileSync(cacheFileOf(dir), 'utf-8'), good, `${what}: the cache should be repaired`);
  }
});

test('a last line without a newline is counted once', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, '-root-demo', 'a.jsonl');
  const load = loader(dir);
  fs.writeFileSync(file, withId('a'));
  assert.deepEqual(await idsOf(load), ['a']);
  fs.appendFileSync(file, `\n${withId('b')}`);
  assert.deepEqual(await idsOf(load), ['a', 'b']);
  assert.deepEqual(await idsOf(loader(dir)), ['a', 'b'], 'after a restart');
  fs.appendFileSync(file, `\n${withId('c')}\n`);
  assert.deepEqual(await idsOf(load), ['a', 'b', 'c']);
});

// Longer than the part of a transcript that is compared to tell a rewrite from an append.
const FILLER = JSON.stringify({ type: 'user', text: 'x'.repeat(4096) });

test('a transcript rewritten in place before its last lines is read again', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, '-root-demo', 'a.jsonl');
  const load = loader(dir);
  fs.writeFileSync(file, `${withId('a')}\n${FILLER}\n`);
  await load();
  fs.writeFileSync(file, `${withId('b')}\n${FILLER}\n${withId('c')}\n`);
  assert.deepEqual(await idsOf(load), ['b', 'c']);
});

test('a transcript rewritten in place after its first lines is read again', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, '-root-demo', 'a.jsonl');
  const load = loader(dir);
  fs.writeFileSync(file, `${FILLER}\n${withId('a')}\n`);
  await load();
  fs.writeFileSync(file, `${FILLER}\n${withId('b')}\n${withId('c')}\n`);
  assert.deepEqual(await idsOf(load), ['b', 'c']);
});

test('a transcript replaced by another file is read again', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, '-root-demo', 'a.jsonl');
  const load = loader(dir);
  fs.writeFileSync(file, `${FILLER}\n${withId('a')}\n${FILLER}\n`);
  await load();
  fs.writeFileSync(`${file}.new`, `${FILLER}\n${withId('b')}\n${FILLER}\n${withId('c')}\n`);
  fs.renameSync(`${file}.new`, file);
  assert.deepEqual(await idsOf(load), ['b', 'c']);
});

test('a transcript rewritten while it is read is read again', async (t) => {
  const dir = fixture(t);
  const file = path.join(dir, '-root-demo', 'a.jsonl');
  const load = loader(dir);
  fs.writeFileSync(file, `${withId('a')}\n`);
  const parse = JSON.parse;
  // Parsing its line is the one moment known to lie between the first read and the end of the scan.
  const mock = t.mock.method(JSON, 'parse', (text: string) => {
    if (text === withId('a')) {
      fs.writeFileSync(file, `${withId('b')}\n`);
      fs.utimesSync(file, new Date(), new Date(Date.now() + 5000)); // the clock of the file system may be too coarse
    }
    return parse(text);
  });
  await load();
  assert.ok(mock.mock.callCount() > 0);
  mock.mock.restore();
  assert.deepEqual(await idsOf(load), ['b']);
});

/** Makes `fs.promises[method]` fail for `target`, as when the process has run out of file descriptors. */
function failFor(t: TestContext, method: 'readdir' | 'stat', target: string): { restore(): void } {
  const original = fs.promises[method] as (...args: any[]) => Promise<any>;
  const { mock } = t.mock.method(fs.promises, method, (async (file: string, ...rest: any[]) => {
    if (file === target) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    return original(file, ...rest);
  }) as any);
  return mock;
}

test('what cannot be read for a moment keeps its usage and its cache', async (t) => {
  const dir = fixture(t);
  const project = path.join(dir, '-root-demo');
  const file = path.join(project, 'a.jsonl');
  const subagents = path.join(project, 'a', 'subagents');
  writeMessage(dir, 'a.jsonl', 'a');
  writeMessage(dir, 'a/subagents/agent-1.jsonl', 'child');
  const load = loader(dir);
  await load();
  const cache = fs.readFileSync(cacheFileOf(dir), 'utf-8');
  for (const [method, target] of [['readdir', dir], ['readdir', project], ['readdir', subagents], ['stat', file]] as const) {
    const failure = failFor(t, method, target);
    assert.deepEqual((await idsOf(load)).sort(byName), ['a', 'child'], `${method} ${target}`);
    failure.restore();
    assert.equal(fs.readFileSync(cacheFileOf(dir), 'utf-8'), cache, `${method} ${target}`);
  }
});

test('a cache that cannot be saved leaves no temporary file behind', async (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, '-root-demo', 'a.jsonl'), `${withId('a')}\n`);
  fs.mkdirSync(path.join(cacheFileOf(dir), 'in-the-way'), { recursive: true });
  const log = t.mock.method(console, 'error', () => {});
  assert.deepEqual(await idsOf(loader(dir)), ['a']);
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(fs.readdirSync(path.dirname(cacheFileOf(dir))), ['history.json']);
});

test('without a cache file the loader works from memory', async (t) => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, '-root-demo', 'a.jsonl'), `${withId('a')}\n`);
  const log = t.mock.method(console, 'error', () => {});
  assert.deepEqual(await idsOf(createSessionLoader(dir, null)), ['a']);
  assert.equal(log.mock.callCount(), 0);
});

// ── Subagents ───────────────────────────────────────────────────────────

test('subagent usage belongs to the session that started the subagents', async (t) => {
  const dir = fixture(t);
  writeMessage(dir, 's1.jsonl', 'parent');
  writeMessage(dir, 's1/subagents/agent-1.jsonl', 'child-1');
  writeMessage(dir, 's1/subagents/agent-2.jsonl', 'child-2');
  writeMessage(dir, 's2.jsonl', 'other');
  const expected = ['root-demo: child-1 child-2 parent', 'root-demo: other'];
  const load = loader(dir);
  assert.deepEqual(await sessionsOf(load), expected);
  assert.deepEqual(await sessionsOf(load), expected, 'a second scan, from what is known');
  assert.deepEqual(await sessionsOf(loader(dir)), expected, 'after a restart');
});

test('only agent transcripts are read in a session folder, at any depth below subagents', async (t) => {
  const dir = fixture(t);
  writeMessage(dir, 's1.jsonl', 'parent');
  writeMessage(dir, 's1/subagents/workflows/wf_1/agent-1.jsonl', 'workflow-child');
  writeMessage(dir, 's1/subagents/workflows/wf_1/journal.jsonl', 'journal');
  writeMessage(dir, 's1/subagents/model-calls/calls.jsonl.record', 'record');
  writeMessage(dir, 's1/subagents/agent-1.meta.json', 'meta');
  writeMessage(dir, 's1/tool-results/agent-1.jsonl', 'tool-result');
  assert.deepEqual(await sessionsOf(loader(dir)), ['root-demo: parent workflow-child']);
});

test('subagents of a deleted or unreadable transcript still count, as one session', async (t) => {
  const dir = fixture(t);
  writeMessage(dir, 's1/subagents/agent-1.jsonl', 'child-1');
  writeMessage(dir, 's1/subagents/agent-2.jsonl', 'child-2');
  const load = loader(dir);
  assert.deepEqual(await sessionsOf(load), ['root-demo: child-1 child-2']);
  fs.mkdirSync(path.join(dir, '-root-demo', 's1.jsonl'));
  assert.deepEqual(await sessionsOf(load), ['root-demo: child-1 child-2']);
});

test('an unreadable subagent transcript does not lose the rest of its session', async (t) => {
  const dir = fixture(t);
  writeMessage(dir, 's1.jsonl', 'parent');
  writeMessage(dir, 's1/subagents/agent-2.jsonl', 'child');
  fs.symlinkSync(path.join(dir, 'absent'), path.join(dir, '-root-demo', 's1', 'subagents', 'agent-1.jsonl'));
  assert.deepEqual(await sessionsOf(loader(dir)), ['root-demo: child parent']);
});

test('a message repeated by a forked subagent counts as its session has it', async (t) => {
  const dir = fixture(t);
  // Several sessions, as the order in which a folder lists its files is not fixed.
  for (let i = 0; i < 8; i++) {
    writeMessage(dir, `s${i}.jsonl`, `m${i}`);
    writeMessage(dir, `s${i}/subagents/agent-1.jsonl`, `m${i}`);
    // The fork's copy dates from when the message was still being written.
    const copy = path.join(dir, '-root-demo', `s${i}`, 'subagents', 'agent-1.jsonl');
    fs.writeFileSync(copy, fs.readFileSync(copy, 'utf-8').replace('"output_tokens":2', '"output_tokens":1'));
  }
  const { totals } = aggregate(await loader(dir)(), 1, Date.parse('2026-10-30T12:00:00Z'));
  assert.equal(totals.messages, 8);
  assert.equal(totals.tokens.output, 16);
});
