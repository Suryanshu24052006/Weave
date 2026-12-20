import test from 'node:test';
import assert from 'node:assert/strict';
import { count, findAll } from '../shared/text.ts';
import { Doc, diff, diffLines, type Op } from '../shared/crdt.ts';

/** Small seeded generator, so a failing run can be repeated from its seed. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const shuffle = <T>(a: T[], r: () => number) => {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

test('a single replica behaves exactly like a string', () => {
  for (let seed = 1; seed <= 100; seed++) {
    const r = rng(seed); const doc = new Doc(); let model = '';
    for (let n = 0; n < 150; n++) {
      const pos = Math.floor(r() * (model.length + 1));
      const del = r() < 0.4 ? Math.min(model.length - pos, Math.floor(r() * 6)) : 0;
      const text = r() < 0.7 ? 'abcdefgh'.slice(0, 1 + Math.floor(r() * 8)) : '';
      doc.edit('a', pos, del, text);
      model = model.slice(0, pos) + text + model.slice(pos + del);
    }
    assert.equal(doc.text(), model, `seed ${seed}`);
    assert.equal(doc.length, model.length);
  }
});

test('replicas converge when operations arrive shuffled, duplicated and late (500 random runs)', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const r = rng(seed); const sites = ['a', 'b', 'c', 'd']; const docs = sites.map(() => new Doc());
    const log: Op[] = []; const got = sites.map(() => 0);
    for (let n = 0; n < 60; n++) {
      const k = Math.floor(r() * 4); const doc = docs[k];
      // Catch up on part of the log first, so replicas edit from genuinely different states.
      if (r() < 0.3) { const to = got[k] + Math.floor(r() * (log.length - got[k] + 1)); for (; got[k] < to; got[k]++) doc.apply(log[got[k]]); }
      const pos = Math.floor(r() * (doc.length + 1));
      log.push(...doc.edit(sites[k], pos, r() < 0.35 ? Math.min(doc.length - pos, 1 + Math.floor(r() * 5)) : 0, r() < 0.8 ? `${sites[k]}${n}` : ''));
    }
    for (const doc of docs) for (const op of shuffle([...log, ...log.slice(0, 20)], r)) doc.apply(op);
    const fresh = new Doc(); for (const op of shuffle([...log], r)) fresh.apply(op);
    for (const doc of docs) { assert.equal(doc.text(), fresh.text(), `seed ${seed}`); assert.equal(doc.buffered, 0); }
    assert.deepEqual(docs[0].snapshot().runs.map((x) => x[1]), fresh.snapshot().runs.map((x) => x[1]));
  }
});

test('text typed at the same spot by two people is never interleaved', () => {
  const a = new Doc(), b = new Doc();
  const x = a.edit('a', 0, 0, 'hello '), y = b.edit('b', 0, 0, 'world ');
  y.forEach((o) => a.apply(o)); x.forEach((o) => b.apply(o));
  assert.equal(a.text(), b.text());
  assert.ok(['hello world ', 'world hello '].includes(a.text()));
});

test('a snapshot restores the same document and keeps merging', () => {
  const a = new Doc(); a.edit('a', 0, 0, 'x'.repeat(3000)); a.edit('a', 100, 900, 'middle');
  const b = Doc.from(JSON.parse(JSON.stringify(a.snapshot())));
  assert.equal(b.text(), a.text());
  const p = a.edit('a', 103, 0, 'AA'), q = b.edit('b', 103, 2, 'BB');
  p.forEach((o) => b.apply(o)); q.forEach((o) => a.apply(o));
  assert.equal(a.text(), b.text());
});

test('anchors follow the text when others edit before them', () => {
  const doc = new Doc(); doc.edit('a', 0, 0, 'one two'); const at = doc.anchor(3);
  doc.edit('b', 0, 0, 'zero ');
  assert.equal(doc.position(at), 8);
});

test('diff finds the edit, using the caret when letters repeat', () => {
  assert.deepEqual(diff('helo', 'hello', 3), { pos: 2, del: 0, text: 'l' });
  for (const [a, b] of [['', 'abc'], ['abc', ''], ['aaa', 'aa'], ['the cat', 'the big cat'], ['same', 'same']]) {
    const d = diff(a, b); assert.equal(a.slice(0, d.pos) + d.text + a.slice(d.pos + d.del), b);
  }
});

test('restoring an old version leaves unchanged lines, and their authors, alone', () => {
  const doc = new Doc(); doc.edit('ann', 0, 0, 'one\ntwo\n'); doc.edit('bob', 8, 0, 'three\nfour\n');
  const old = doc.text(); doc.edit('ann', 0, 3, 'ONE'); doc.edit('ann', doc.length, 0, 'five\n');
  for (const d of diffLines(doc.text(), old)) doc.edit('cy', d.pos, d.del, d.text);
  assert.equal(doc.text(), old);
  assert.equal(doc.spans().find((s) => s.s === 'bob')?.text, 'three\nfour\n');
  const r = rng(9), make = () => Array.from({ length: Math.floor(r() * 12) }, () => 'ab\n\nc'.slice(0, 1 + Math.floor(r() * 5))).join('\n');
  for (let n = 0; n < 2000; n++) {
    const a = make(), b = make(); let s = a;
    for (const d of diffLines(a, b)) s = s.slice(0, d.pos) + d.text + s.slice(d.pos + d.del);
    assert.equal(s, b);
  }
});

test('find treats symbols as plain text, and words are counted in any script', () => {
  assert.deepEqual(findAll('a.b A.B axb', 'a.b'), [0, 4]); assert.deepEqual(findAll('a.b A.B', 'A.B', true), [4]);
  assert.deepEqual(findAll('aaaa', 'aa'), [0, 2]); assert.deepEqual(findAll('abc', ''), []); assert.deepEqual(findAll('İİ x', 'x'), [3]);
  assert.equal(count("It's 6.30, नमस्ते well-known").words >= 4, true); assert.equal(count('').words, 0);
});
