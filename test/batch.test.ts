import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Sync } from '../server/sync.ts';
import { Store, type User } from '../server/store.ts';
import { Doc, type Op } from '../shared/crdt.ts';

// Sockets and the clock are faked, so each test decides exactly what falls inside one batch.
class Socket extends EventEmitter {
  OPEN = 1; readyState = 1; bufferedAmount = 0; got: any[] = []; code = 0;
  send(raw: string) { this.got.push(JSON.parse(raw)); clock += cost; }
  close(code: number) { this.readyState = 3; this.code = code; this.emit('close'); }
  terminate() { this.close(1006); }
}
let clock = 0, cost = 0; // milliseconds now, and milliseconds each send takes
let store: Store, sync: Sync, ann: User, doc = '';
beforeEach(async () => {
  mock.timers.reset(); mock.timers.enable({ apis: ['setTimeout'] }); cost = 0; mock.method(performance, 'now', () => clock);
  store = new Store(':memory:'); sync = new Sync(store);
  ann = (await store.createUser('Ann', null))!; doc = store.createDoc(ann.id, 'Plan');
});
function join(name: string, since = 0) {
  const ws = new Socket(), site = `${ann.id}.${name}`, say = (m: unknown) => ws.emit('message', JSON.stringify(m));
  sync.connect(ws as any, ann, 'editor', doc); say({ t: 'hello', site, since });
  const op = (c: number, text: string): Op => ({ s: site, c, i: [null, text] });
  return { ws, say, op, type: (c: number, text: string) => say({ t: 'ops', ops: [op(c, text)] }), seqs: () => ws.got.filter((m) => m.t === 'ops').map((m) => m.ops.map((o: any) => o[0])), kinds: () => ws.got.map((m) => m.t) };
}
/** Lets waiting batches go out, then lets the room go quiet. */
const quiet = () => { mock.timers.tick(1000); clock += 1000; };

test('a lone edit goes out at once; edits close together share one message, in order', () => {
  const a = join('a'), b = join('b'); quiet();
  a.type(1, 'x'); assert.deepEqual(b.seqs(), [[1]]);
  b.type(2, 'y'); a.type(3, 'z'); a.type(4, 'w'); assert.deepEqual(b.seqs(), [[1]]);
  assert.equal(store.since(doc, 0).length, 4); // stored before anyone is told
  quiet(); assert.deepEqual(b.seqs(), [[1], [2, 3, 4]]); assert.deepEqual(a.seqs(), [[1], [2, 3, 4]]);
});

test('a busy server whose timers run late still sends', () => {
  const a = join('a'); quiet(); a.type(1, 'x'); a.type(2, 'y');
  clock += 500; // the clock moves but no timer has run, as in a flooded event loop
  a.type(3, 'z'); assert.deepEqual(a.seqs().flat(), [1, 2, 3]);
});

test('when sending is slow, batches grow instead of shrinking back to one edit each', () => {
  const all = Array.from({ length: 10 }, (_, k) => join(`p${k}`)), a = all[0]; quiet(); cost = 3; // one flush takes 30 ms, longer than a batch
  for (let c = 1; c <= 200; c++) { all[c % 10].type(c, 'x'); clock += 1; } // no timer ever runs: the worst case
  cost = 0; quiet(); mock.timers.tick(1000);
  assert.deepEqual(a.seqs().flat(), Array.from({ length: 200 }, (_, k) => k + 1));
  assert.ok(a.seqs().length <= 5, `${a.seqs().length} messages for 200 edits`);
});

test('someone joining in the middle of a batch gets every edit exactly once', () => {
  const a = join('a'); quiet(); a.type(1, 'x'); a.type(2, 'y');
  const fresh = join('b'), back = join('c', 1); a.type(3, 'z'); quiet();
  assert.equal(fresh.ws.got[0].seq, 2); assert.equal(Doc.from(fresh.ws.got[0].snapshot).text(), 'yx'); assert.deepEqual(fresh.seqs().flat(), [3]);
  assert.deepEqual(back.ws.got[0].ops.map((o: any) => o[0]), [2]); assert.deepEqual(back.seqs().flat(), [3]);
});

test('a refusal comes after the confirmation of earlier edits', () => {
  const a = join('a'); quiet(); a.type(1, 'x'); a.type(2, 'y'); a.type(3, '');
  assert.deepEqual(a.kinds().slice(-3), ['ops', 'ops', 'reject']); assert.deepEqual(a.seqs(), [[1], [2]]);
});

test('confirming a resend never skips over edits still waiting to go out', () => {
  const a = join('a'), b = join('b'); quiet(); a.type(1, 'x'); a.type(2, 'y'); b.type(3, 'z');
  b.say({ t: 'ops', ops: [b.op(3, 'z')] }); assert.deepEqual(b.seqs().slice(0, 2), [[1], [2, 3]]);
});

test('cursors are batched too, newest only, and after the text they point at', () => {
  const a = join('a'), b = join('b'); quiet(); a.type(1, 'x'); a.type(2, 'y');
  a.say({ t: 'cursor', a: null, h: null }); a.say({ t: 'cursor', a: [`${ann.id}.a`, 2], h: null }); quiet();
  assert.deepEqual(b.kinds().slice(-2), ['ops', 'cursors']); assert.deepEqual(b.ws.got.at(-1).peers.map((p: any) => p.a), [[`${ann.id}.a`, 2]]);
  a.type(3, 'z'); a.type(4, 'w'); a.say({ t: 'cursor', a: null, h: null }); a.ws.close(1000);
  assert.deepEqual(b.kinds().slice(-3), ['ops', 'cursors', 'leave']); quiet(); assert.equal(b.kinds().at(-1), 'leave');
});

test('losing access or closing the document cannot strand a batch', () => {
  const a = join('a'); quiet(); a.type(1, 'x'); a.type(2, 'y'); sync.refresh(doc, ann.id);
  assert.deepEqual(a.seqs(), [[1], [2]]); assert.equal(a.ws.code, 4001);
  const b = join('b'); quiet(); b.type(3, 'z'); b.type(4, 'w'); sync.drop(doc); quiet();
  assert.equal(b.ws.code, 4004); assert.deepEqual(sync.stats(), { rooms: 0, people: 0 });
  assert.equal(store.since(doc, 0).length, 4);
});
