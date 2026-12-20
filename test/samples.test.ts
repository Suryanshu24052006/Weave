// Short worked examples. Read these first to see what the document code promises.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Doc, diffLines, type Op } from '../shared/crdt.ts';
import { count, findAll } from '../shared/text.ts';

const send = (to: Doc, ops: Op[]) => ops.forEach((op) => to.apply(op));
/** Two people who start from the same text. */
function pair(text: string) { const a = new Doc(), b = new Doc(); send(b, a.edit('asha.1', 0, 0, text)); return { a, b }; }

test('sample: two people edit different words while apart', () => {
  const { a, b } = pair('Meet at noon in the lab.');
  const fromA = a.edit('asha.1', 8, 4, 'two'), fromB = b.edit('ben.1', 20, 3, 'library');
  send(a, fromB); send(b, fromA);
  assert.equal(a.text(), 'Meet at two in the library.'); assert.equal(b.text(), a.text());
});

test('sample: one person deletes a sentence while another adds to it', () => {
  const { a, b } = pair('Keep. Remove this.');
  const fromA = a.edit('asha.1', 5, 13, ''), fromB = b.edit('ben.1', 12, 0, ' only');
  send(a, fromB); send(b, fromA);
  assert.equal(a.text(), 'Keep. only'); assert.equal(b.text(), a.text());
});

test('sample: the same edit arriving twice counts once', () => {
  const { a, b } = pair('Hi'); const ops = a.edit('asha.1', 2, 0, '!');
  send(b, ops); send(b, ops); assert.equal(b.text(), 'Hi!');
});

test('sample: both delete the same word', () => {
  const { a, b } = pair('very very good');
  const fromA = a.edit('asha.1', 0, 5, ''), fromB = b.edit('ben.1', 0, 5, '');
  send(a, fromB); send(b, fromA); assert.equal(a.text(), 'very good'); assert.equal(b.text(), 'very good');
});

test('sample: emoji and Hindi text survive a merge', () => {
  const { a, b } = pair('नमस्ते '); const n = a.length;
  const fromA = a.edit('asha.1', n, 0, '🎉'), fromB = b.edit('ben.1', 0, 0, 'Hi, ');
  send(a, fromB); send(b, fromA); assert.equal(a.text(), 'Hi, नमस्ते 🎉'); assert.equal(b.text(), a.text());
});

test('sample: restoring old text touches only the line that changed', () => {
  const now = 'one\nTWO\nthree', old = 'one\ntwo\nthree', doc = new Doc(); doc.edit('asha.1', 0, 0, now);
  for (const d of diffLines(now, old)) doc.edit('ben.1', d.pos, d.del, d.text);
  assert.equal(doc.text(), old);
  assert.ok(doc.spans().some((s) => s.s === 'asha.1' && s.text.includes('three')));
});

test('sample: find and word count', () => {
  assert.deepEqual(findAll('Tide in, tide out', 'tide'), [0, 9]); assert.equal(count('Two words').words, 2);
});
