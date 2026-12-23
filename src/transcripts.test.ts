import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
