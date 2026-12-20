import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.ts';
import type { Op } from '../shared/crdt.ts';
import { Client, call, until } from './helpers.ts';

let app: ReturnType<typeof createApp>, base = '', dir = '', n = 0;
const start = async () => { app = createApp({ dbPath: join(dir, 'db'), authLimit: 1000 }); base = `http://localhost:${await app.listen(0)}`; };
before(async () => { dir = mkdtempSync(join(tmpdir(), 'weave-')); await start(); });
after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

async function person(name: string) {
  const r = await call(base, 'POST', '/register', { name, email: `${name}${++n}@example.com`, password: 'correct horse' });
  assert.equal(r.status, 200); return { cookie: r.cookie, id: r.body.user.id as string };
}
async function shared(role: 'editor' | 'viewer') {
  const ann = await person('Ann'), bob = await person('Bob');
  const id = (await call(base, 'POST', '/docs', { title: 'Plan' }, ann.cookie)).body.id as string;
  const { token } = (await call(base, 'POST', `/docs/${id}/invites`, { role }, ann.cookie)).body;
  assert.equal((await call(base, 'POST', `/join/${token}`, {}, bob.cookie)).body.doc, id);
  return { ann, bob, id };
}
const both = async (s: Awaited<ReturnType<typeof shared>>) => [await new Client(base, s.id, s.ann.cookie, `${s.ann.id}.1`).open(), await new Client(base, s.id, s.bob.cookie, `${s.bob.id}.1`).open()];

test('accounts: register, sign in, sign out, and reject bad input', async () => {
  const email = 'cy@example.com', password = 'long enough';
  const r = await call(base, 'POST', '/register', { name: 'Cy', email, password });
  assert.equal((await call(base, 'GET', '/me', undefined, r.cookie)).body.user.name, 'Cy');
  assert.equal((await call(base, 'POST', '/register', { name: 'Cy', email, password })).status, 409);
  assert.equal((await call(base, 'POST', '/register', { name: 'Cy', email: 'x@y.z', password: 'short' })).status, 400);
  assert.equal((await call(base, 'POST', '/login', { email, password: 'wrong' })).status, 401);
  assert.equal((await call(base, 'POST', '/login', { email, password })).status, 200);
  await call(base, 'POST', '/logout', {}, r.cookie);
  assert.equal((await call(base, 'GET', '/me', undefined, r.cookie)).status, 401);
});

test('requests from another site are refused', async () => {
  assert.equal((await call(base, 'POST', '/guest', {}, '', 'https://evil.example')).status, 403);
});

test('permissions: strangers see nothing, only the owner shares or deletes', async () => {
  const { ann, bob, id } = await shared('editor'); const eve = await person('Eve');
  assert.equal((await call(base, 'GET', `/docs/${id}`, undefined, eve.cookie)).status, 404);
  assert.equal((await call(base, 'GET', `/docs/${id}/history`, undefined, eve.cookie)).status, 404);
  assert.equal((await call(base, 'POST', `/docs/${id}/invites`, { role: 'editor' }, bob.cookie)).status, 403);
  assert.equal((await call(base, 'DELETE', `/docs/${id}`, undefined, bob.cookie)).status, 403);
  assert.equal((await call(base, 'DELETE', `/docs/${id}/members/${ann.id}`, undefined, ann.cookie)).status, 404);
  assert.notEqual((await new Client(base, id, eve.cookie, `${eve.id}.1`).open()).closed, 0);
});

test('two people editing at once end up with the same text', async () => {
  const [a, b] = await both(await shared('editor'));
  for (let k = 0; k < 30; k++) { a.edit(0, 0, `a${k} `); b.edit(b.doc.length >> 1, 0, `b${k} `); }
  await until(() => !a.pending.length && !b.pending.length && a.seq === 60 && b.seq === 60, 'converge');
  assert.equal(a.doc.text(), b.doc.text());
  a.ws.close(); b.ws.close();
});

test('offline edits on both sides merge on reconnect, and resending changes nothing', async () => {
  const [a, b] = await both(await shared('editor'));
  a.edit(0, 0, 'The cat sat.'); await until(() => b.doc.length === 12, 'first sync');
  await b.drop();
  const offline = b.edit(4, 3, 'dog'); a.edit(12, 0, ' It purred.'); await until(() => !a.pending.length, 'a saved');
  await b.open(); await until(() => !b.pending.length && a.doc.text() === b.doc.text(), 'merge');
  assert.equal(a.doc.text(), 'The dog sat. It purred.');
  const seq = a.seq;
  b.send({ t: 'ops', ops: offline }); // as after a lost acknowledgement
  b.edit(0, 0, '>'); await until(() => a.doc.text().startsWith('>'), 'marker');
  assert.equal(a.doc.text(), '>The dog sat. It purred.'); assert.equal(a.seq, seq + 1);
  a.ws.close(); b.ws.close();
});

test('viewers can read but not write, and removal takes effect at once', async () => {
  const s = await shared('viewer'); const [a, b] = await both(s);
  a.edit(0, 0, 'read me'); await until(() => b.doc.text() === 'read me', 'viewer receives');
  b.edit(0, 0, 'hacked '); await until(() => b.rejected.length === 1, 'reject');
  assert.equal(a.doc.text(), 'read me');
  await call(base, 'DELETE', `/docs/${s.id}/members/${s.bob.id}`, undefined, s.ann.cookie);
  await until(() => b.closed === 4001, 'cut off');
  a.ws.close();
});

test('forged and malformed operations are refused', async () => {
  const s = await shared('editor'); const [a, b] = await both(s); const me = b.site;
  a.edit(0, 0, 'safe'); await until(() => b.doc.length === 4, 'sync');
  const bad = [{ s: a.site, c: 99, i: [null, 'x'] }, { s: me, c: 9, i: [['ghost', 1], 'x'] }, { s: me, c: 9, i: [null, ''] }, { s: me, c: 1e9, i: [null, 'x'] }, { s: me, c: 1, i: [[a.site, 4], 'x'] }, { s: me, c: 9, d: [['ghost', 1, 1]] }, { s: me, c: 9, d: [] }, null, { s: me, c: -1, i: [null, 'x'] }];
  for (const op of bad) b.send({ t: 'ops', ops: [op] });
  await until(() => b.rejected.length === bad.length, 'all refused');
  assert.equal(a.doc.text(), 'safe'); assert.equal(a.closed, 0);
  a.ws.close(); b.ws.close();
});

test('everything survives a restart, and history replays any version', async () => {
  const ann = await person('Ann'); const id = (await call(base, 'POST', '/docs', {}, ann.cookie)).body.id;
  const a = await new Client(base, id, ann.cookie, `${ann.id}.1`).open();
  let model = ''; const versions = ['']; let batch: Op[] = [];
  for (let k = 0; k < 450; k++) {
    const t = String.fromCharCode(97 + (k % 26)), p = (k * 7) % (model.length + 1);
    batch.push(...a.edit(p, 0, t, false)); model = model.slice(0, p) + t + model.slice(p); versions.push(model);
    if (batch.length === 50) { a.send({ t: 'ops', ops: batch }); batch = []; }
  }
  await until(() => !a.pending.length, 'saved');
  await app.close(); await start();
  const b = await new Client(base, id, ann.cookie, `${ann.id}.2`).open();
  assert.equal(b.doc.text(), model); assert.equal(b.seq, 450);
  for (const v of [0, 1, 199, 200, 201, 333, 450]) assert.equal((await call(base, 'GET', `/docs/${id}/history/${v}`, undefined, ann.cookie)).body.text, versions[v], `version ${v}`);
  b.ws.close();
});

test('sign-in attempts are rate limited', async () => {
  const tight = createApp({ dbPath: ':memory:', authLimit: 3 }); const url = `http://localhost:${await tight.listen(0)}`;
  const codes: number[] = [];
  for (let k = 0; k < 5; k++) codes.push((await call(url, 'POST', '/login', { email: 'a@b.c', password: 'nope' })).status);
  await tight.close(); assert.deepEqual(codes, [401, 401, 401, 429, 429]);
});

test('one person cannot flood the API', async () => {
  const ann = await person('Ann'); const codes: number[] = [];
  for (let k = 0; k < 13; k++) codes.push(...await Promise.all(Array.from({ length: 50 }, async () => (await call(base, 'GET', '/me', undefined, ann.cookie)).status)));
  assert.equal(codes.filter((c) => c === 200).length, 600); assert.equal(codes.filter((c) => c === 429).length, 50);
  assert.equal((await person('Bob')).cookie.startsWith('weave='), true); // others are unaffected
});

test('a small message cannot order a huge amount of work, or reuse an id for new text', async () => {
  const [a, b] = await both(await shared('editor')); a.edit(0, 0, 'x'.repeat(20_000)); await until(() => b.doc.length === 20_000, 'sync');
  const began = Date.now(); b.send({ t: 'ops', ops: [{ s: b.site, c: 90_000, d: Array.from({ length: 1000 }, () => [a.site, 1, 20_000]) }] });
  await until(() => b.rejected.length === 1, 'refused'); assert.ok(Date.now() - began < 500); assert.equal(a.doc.length, 20_000);
  const [op] = b.edit(0, 0, 'real'); await until(() => !b.pending.length, 'saved');
  b.send({ t: 'ops', ops: [{ ...op, i: [null, 'fake'] }] }); await until(() => b.rejected.length === 2, 'refused again');
  a.ws.close(); b.ws.close();
});

test('writing helper: hidden without a key, editors only, and the key never leaves the server', async () => {
  const seen: any[] = []; let answer: unknown = { status: 'completed', steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'text', text: 'Fixed text.' }] }] };
  const fake = http.createServer(async (req, res) => { let s = ''; for await (const c of req) s += c; seen.push({ key: req.headers['x-goog-api-key'], ...JSON.parse(s) }); res.end(JSON.stringify(answer)); });
  await new Promise<void>((done) => fake.listen(0, done));
  const { ann, bob, id } = await shared('viewer'), plain = base;
  assert.equal((await call(plain, 'GET', `/docs/${id}`, undefined, ann.cookie)).body.assist, false);
  assert.equal((await call(plain, 'POST', `/docs/${id}/assist`, { action: 'fix', text: 'x' }, ann.cookie)).status, 404);
  await app.close();
  app = createApp({ dbPath: join(dir, 'db'), authLimit: 1000, gemini: { key: 'secret-test-key', url: `http://localhost:${(fake.address() as any).port}`, perDay: 2 } }); base = `http://localhost:${await app.listen(0)}`;
  const ask = (b: unknown, cookie = ann.cookie) => call(base, 'POST', `/docs/${id}/assist`, b, cookie);
  assert.equal((await ask({ action: 'fix', text: 'x' }, bob.cookie)).status, 403);
  assert.equal((await ask({ action: 'constructor', text: 'x' })).status, 400); assert.equal((await ask({ action: 'fix', text: 'x'.repeat(4001) })).status, 400);
  assert.equal(seen.length, 0);
  const ok = await ask({ action: 'fix', text: 'Fixd text.' });
  assert.deepEqual(ok.body, { text: 'Fixed text.' }); assert.equal(seen[0].key, 'secret-test-key'); assert.equal(seen[0].input, 'Fixd text.'); assert.equal(seen[0].store, false);
  answer = { status: 'incomplete', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Cut o' }] }] };
  const cut = await ask({ action: 'fix', text: 'x' }); assert.equal(cut.status, 502); assert.ok(!JSON.stringify(cut.body).includes('secret'));
  assert.equal((await ask({ action: 'fix', text: 'x' })).status, 429); assert.equal(seen.length, 2);
  await app.close(); await start(); fake.close(); fake.closeAllConnections();
});

test('a removed or demoted person cannot get back in with an old link', async () => {
  const { ann, bob, id } = await shared('editor');
  const link = async (role: string) => (await call(base, 'POST', `/docs/${id}/invites`, { role }, ann.cookie)).body.token as string;
  const use = async (token: string) => (await call(base, 'POST', `/join/${token}`, {}, bob.cookie)).status;
  const role = async () => (await call(base, 'GET', `/docs/${id}`, undefined, bob.cookie)).body.role;
  const edit = await link('editor'), view = await link('viewer');
  await call(base, 'PATCH', `/docs/${id}/members/${bob.id}`, { role: 'viewer' }, ann.cookie);
  assert.equal(await use(edit), 404); assert.equal(await role(), 'viewer'); assert.equal(await use(view), 200); assert.equal(await role(), 'viewer');
  await call(base, 'DELETE', `/docs/${id}/members/${bob.id}`, undefined, ann.cookie);
  assert.equal(await use(view), 404); assert.equal(await role(), undefined);
  assert.equal(await use(await link('editor')), 200); assert.equal(await role(), 'editor'); // a new link still works
});

test('signing out cuts off open documents, but only for that sign-in', async () => {
  const s = await shared('editor'), [a, b] = await both(s); b.edit(0, 0, 'hi'); await until(() => a.doc.text() === 'hi', 'sync');
  await call(base, 'POST', '/logout', {}, s.bob.cookie); b.edit(0, 0, 'late ');
  await until(() => b.closed === 4001, 'cut off'); a.edit(2, 0, '!'); await until(() => !a.pending.length, 'saved');
  assert.equal(a.doc.text(), 'hi!'); assert.equal(a.closed, 0); a.ws.close();
});

test('one person cannot open endless connections, or send huge cursors', async () => {
  const s = await shared('viewer'), [a, b] = await both(s); const more: Client[] = [];
  for (let k = 0; k < 25; k++) more.push(await new Client(base, s.id, s.bob.cookie, `${s.bob.id}.m${k}`).open());
  assert.equal(more.filter((c) => c.ready).length, 19); assert.equal(a.closed, 0);
  const seen: string[] = []; a.ws.on('message', (raw) => seen.push(String(raw)));
  b.send({ t: 'cursor', a: ['x'.repeat(100_000), 1], h: null }); b.send({ t: 'cursor', a: ['ok', 7], h: null });
  await until(() => seen.some((m) => m.includes('["ok",7]')), 'the good cursor'); assert.ok(seen.every((m) => m.length < 1000));
  for (const c of [a, b, ...more]) c.ws.close();
});
