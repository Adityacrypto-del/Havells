import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HISTORY_S, merge } from './monitor.ts';

const iso = (s: number) => new Date(Date.UTC(2026, 0, 1) + s * 1000).toISOString();
const rows = (from: number, to: number, step = 1) => {
  const out: { t: string }[] = [];
  for (let s = from; s <= to; s += step) out.push({ t: iso(s) });
  return out;
};
const ts = (x: { t: string }) => x.t;

test('appends only newer items (duplicate / overlapping replies are ignored)', () => {
  const a = merge([], rows(0, 9), ts, 1000);
  const b = merge(a, rows(5, 14), ts, 1000); // overlaps 5..9
  assert.equal(b.length, 15);
  assert.deepEqual(b.map(ts), rows(0, 14).map(ts));
  assert.equal(merge(b, rows(3, 8), ts, 1000), b); // stale reply: nothing changes (same array)
});

test('keeps only the last HISTORY_S seconds and never more than the cap', () => {
  const long = merge([], rows(0, HISTORY_S * 3), ts, 100000);
  const span = (Date.parse(long[long.length - 1].t) - Date.parse(long[0].t)) / 1000;
  assert.ok(span <= HISTORY_S);
  assert.equal(merge([], rows(0, 500), ts, 50).length, 50);
});

test('items without timestamps are not appended after newer data', () => {
  const a = merge([], rows(0, 2), ts, 100);
  const b = merge(a, [{ t: '' }], ts, 100);
  assert.equal(b.length, 3);
});
