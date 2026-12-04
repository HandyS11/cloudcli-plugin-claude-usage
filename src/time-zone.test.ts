import test from 'node:test';
import assert from 'node:assert/strict';
import { formatResetAt, isTimeZone, timeZoneChoices, browserTimeZone, resolveTimeZoneInput, historyZoneNote, fetchHistory } from './index.js';

// A "now" that is another day than every reset below, in every zone used.
const EARLIER = Date.parse('2026-11-20T12:00:00Z');

test('formatResetAt shows the reset time in the chosen time zone', () => {
  const iso = '2026-12-04T07:00:05Z';
  assert.equal(formatResetAt(iso, 'UTC', EARLIER), '2026-12-04 07:00');
  assert.equal(formatResetAt(iso, 'Asia/Shanghai', EARLIER), '2026-12-04 15:00');
  assert.equal(formatResetAt(iso, 'America/Los_Angeles', EARLIER), '2026-12-03 23:00');
  // Midnight is 00, not 24; the year rolls over with the zone.
  assert.equal(formatResetAt('2026-12-31T16:00:00Z', 'Asia/Shanghai', EARLIER), '2027-01-01 00:00');
});

test('formatResetAt shows only the time when the reset is today in that zone', () => {
  // 20:00 UTC on Dec 4 is 12:00 on Dec 4 in Los Angeles; the reset is 01:00 UTC on Dec 5, 17:00 on Dec 4 there.
  const now = Date.parse('2026-12-04T20:00:00Z');
  assert.equal(formatResetAt('2026-12-05T01:00:00Z', 'America/Los_Angeles', now), '17:00');
  assert.equal(formatResetAt('2026-12-05T01:00:00Z', 'UTC', now), '2026-12-05 01:00');
});

test('formatResetAt rounds to the nearest minute', () => {
  const now = Date.parse('2026-12-04T02:00:00Z');
  assert.equal(formatResetAt('2026-12-04T06:59:59.900Z', 'UTC', now), '07:00');
  assert.equal(formatResetAt('2026-12-04T07:00:29Z', 'UTC', now), '07:00');
});

test('formatResetAt returns an empty string when it cannot format', () => {
  assert.equal(formatResetAt(null, 'UTC'), '');
  assert.equal(formatResetAt('not a date', 'UTC'), '');
  assert.equal(formatResetAt('2026-12-04T07:00:00Z', 'Mars/Olympus'), '');
});

test('isTimeZone accepts IANA zones and rejects others', () => {
  assert.equal(isTimeZone('Europe/Paris'), true);
  assert.equal(isTimeZone('Mars/Olympus'), false);
});

test('timeZoneChoices lists UTC first, once', () => {
  const zones = timeZoneChoices();
  assert.equal(zones[0], 'UTC');
  assert.equal(zones.filter((z) => z === 'UTC').length, 1);
  assert.ok(zones.includes('Asia/Shanghai'));
});

test('browserTimeZone returns a valid zone', () => {
  assert.equal(isTimeZone(browserTimeZone()), true);
});

test('resolveTimeZoneInput maps the picker text to a zone', () => {
  const choices = ['UTC', 'Europe/Berlin', 'America/New_York'];
  assert.equal(resolveTimeZoneInput('', choices), '');
  assert.equal(resolveTimeZoneInput('   ', choices), '');
  assert.equal(resolveTimeZoneInput('Europe/Berlin', choices), 'Europe/Berlin');
  assert.equal(resolveTimeZoneInput(' europe/berlin ', choices), 'Europe/Berlin');
  assert.equal(resolveTimeZoneInput('Asia/Tokyo', choices), 'Asia/Tokyo'); // valid though not listed
  assert.equal(resolveTimeZoneInput('Mars/Olympus', choices), null);
});

test('resolveTimeZoneInput accepts part of a name when only one zone contains it', () => {
  const choices = ['UTC', 'Europe/Berlin', 'America/New_York', 'America/North_Dakota/New_Salem'];
  assert.equal(resolveTimeZoneInput('berlin', choices), 'Europe/Berlin');
  assert.equal(resolveTimeZoneInput('new york', choices), 'America/New_York'); // spaces stand for underscores
  assert.equal(resolveTimeZoneInput('new_', choices), null); // two zones contain it
  assert.equal(resolveTimeZoneInput('america', choices), null);
  assert.equal(resolveTimeZoneInput('atlantis', choices), null);
});

test('historyZoneNote is silent when the server used the picked zone', () => {
  assert.equal(historyZoneNote('Europe/Berlin', 'Europe/Berlin'), null);
  assert.equal(historyZoneNote('UTC', undefined), null);
});

test('historyZoneNote explains a fallback to UTC', () => {
  assert.equal(historyZoneNote('America/Ciudad_Juarez', 'UTC'), 'Days are UTC dates: the server does not know America/Ciudad_Juarez.');
  // An older server that ignores ?tz= answers without timeZone: its days are UTC.
  assert.match(historyZoneNote('Europe/Berlin', undefined)!, /^Days are UTC dates/);
});

test('fetchHistory asks for the zone and has no note when the server used it', async () => {
  const paths: string[] = [];
  const rpc = async (_method: string, path: string) => {
    paths.push(path);
    return { timeZone: 'Asia/Tokyo' };
  };
  const { history, note } = await fetchHistory(rpc, 'Asia/Tokyo');
  assert.deepEqual(paths, ['history?days=30&tz=Asia%2FTokyo']);
  assert.deepEqual(history, { timeZone: 'Asia/Tokyo' });
  assert.equal(note, null);
});

test('fetchHistory judges a fallback against the zone it asked for', async () => {
  const rpc = async () => ({ timeZone: 'UTC' });
  assert.equal(
    (await fetchHistory(rpc, 'America/Ciudad_Juarez')).note,
    'Days are UTC dates: the server does not know America/Ciudad_Juarez.',
  );
});
