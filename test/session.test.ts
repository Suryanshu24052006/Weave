// Runs the browser's own Session class against a real server, with small stand-ins for the browser features it uses.
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createApp } from '../server/app.ts';
import type { Session as SessionType } from '../client/src/session.ts';
import { Client, call, until } from './helpers.ts';

const disk = new Map<string, unknown>(), locks = new Set<string>();
let cookie = '', base = '', app: ReturnType<typeof createApp>, Session: typeof SessionType, open: SessionType[] = [];
const reply = (result?: unknown) => { const r: any = { result }; queueMicrotask(() => r.onsuccess?.()); return r; };
const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

before(async () => {
  app = createApp({ dbPath: ':memory:', authLimit: 1000 }); base = `http://localhost:${await app.listen(0)}`;
  define('location', { origin: base }); define('addEventListener', () => {}); define('removeEventListener', () => {});
  define('indexedDB', { open: () => reply({ transaction: () => ({ objectStore: () => ({
    get: (k: string) => reply(structuredClone(disk.get(k))), put: (v: unknown, k: string) => { disk.set(k, structuredClone(v)); return reply(); }, delete: (k: string) => { disk.delete(k); return reply(); },
  }) }) }) });
  define('navigator', { locks: { request: async (name: string, _: unknown, run: (lock: unknown) => unknown) => { if (locks.has(name)) return run(null); locks.add(name); await run({}); locks.delete(name); } } });
  define('WebSocket', class extends WebSocket { constructor(url: string) { super(url, { headers: { cookie, origin: base } }); this.on('error', () => {}); } });
  const real = fetch; define('fetch', (path: string, o: RequestInit = {}) => real(path.startsWith('/') ? base + path : path, path.startsWith('/') ? { ...o, headers: { ...o.headers, cookie, origin: base } } : o));
  ({ Session } = await import('../client/src/session.ts'));
});
afterEach(async () => { open.forEach((s) => s.close()); open = []; await until(() => !locks.size, 'locks released'); disk.clear(); });
after(() => app.close());

const start = async (id: string, uid: string) => { const s = new Session(id, uid); open.push(s); await until(() => s.status === 'live', 'session live'); return s; };
async function fresh() {
  const g = await call(base, 'POST', '/guest', { name: 'Ann' }); cookie = g.cookie; const uid = g.body.user.id as string;
  const id = (await call(base, 'POST', '/docs', {}, cookie)).body.id as string;
  return { id, uid, s: await start(id, uid), saved: async () => (await call(base, 'GET', `/docs/${id}/history/999999`, undefined, g.cookie)).body.text as string };
}
const settled = (s: SessionType) => until(() => s.status === 'live' && !s.pending.length, 'everything confirmed', 8000);
const pause = () => new Promise((r) => setTimeout(r, 720)); // longer than one undo step

test('letters typed in a row travel as one operation', async () => {
  const { s, saved } = await fresh(); s.setOffline(true);
  [...'hello'].forEach((ch, k) => s.edit(k, 0, ch)); assert.equal(s.pending.length, 1);
  s.setOffline(false); await settled(s); assert.equal(await saved(), 'hello');
  s.edit(5, 0, '!'); await settled(s); assert.equal(await saved(), 'hello!');
});

test('undoing and redoing a very large delete still syncs', async () => {
  const { s, saved } = await fresh(); const text = 'abcdefgh'.repeat(2500);
  s.edit(0, 0, text); await settled(s); await pause();
  s.edit(0, text.length, ''); s.undo(); assert.equal(s.doc.text(), text);
  s.undo(true); s.edit(0, 0, 'after'); await settled(s); assert.equal(await saved(), 'after');
});

test('undo keeps working back through a delete', async () => {
  const { s, saved } = await fresh();
  s.edit(0, 0, 'hello'); await pause(); s.edit(1, 3, ''); assert.equal(s.doc.text(), 'ho');
  s.undo(); assert.equal(s.doc.text(), 'hello'); s.undo(); assert.equal(s.doc.text(), '');
  s.undo(true); s.undo(true); assert.equal(s.doc.text(), 'ho');
  await settled(s); assert.equal(await saved(), 'ho');
});

test('a crash between sending and saving loses nothing', async () => {
  const { id, uid, s, saved } = await fresh();
  s.edit(0, 0, 'one '); await settled(s); await new Promise((r) => setTimeout(r, 500));
  const before = structuredClone([...disk]); // what the device had when the tab died
  s.edit(4, 0, 'two '); await settled(s);
  s.close(); await until(() => !locks.size, 'closed'); await new Promise((r) => setTimeout(r, 20));
  disk.clear(); for (const [k, v] of before) disk.set(k, v);
  const t = new Session(id, uid); open.push(t); await until(() => t.loaded, 'opened from disk');
  t.edit(0, 0, 'zero '); await settled(t);
  assert.equal(t.doc.text(), await saved()); for (const w of ['zero', 'one', 'two']) assert.ok((await saved()).includes(w), w);
});

test('a refused edit is handed back, and the copy recovers', async () => {
  const { id, uid, s } = await fresh(); const ann = cookie; s.edit(0, 0, 'shared'); await settled(s);
  const { token } = (await call(base, 'POST', `/docs/${id}/invites`, { role: 'editor' }, ann)).body;
  const bob = await call(base, 'POST', '/guest', { name: 'Bob' }); await call(base, 'POST', `/join/${token}`, {}, bob.cookie);
  cookie = bob.cookie; const b = await start(id, bob.body.user.id);
  b.setOffline(true); b.edit(6, 0, ' and my long paragraph');
  await call(base, 'PATCH', `/docs/${id}/members/${bob.body.user.id}`, { role: 'viewer' }, ann);
  b.pause(true); b.setOffline(false); // refusal and later edits arrive together, as during composition
  const a = await new Client(base, id, ann, `${uid}.x`).open(); await new Promise((r) => setTimeout(r, 150)); a.edit(0, 0, 'still '); await new Promise((r) => setTimeout(r, 100));
  b.pause(false); await until(() => !!b.notice, 'notice');
  assert.equal(b.rescued, ' and my long paragraph');
  await until(() => b.status === 'live' && b.doc.text() === 'still shared', 'recovered');
  b.dismiss(); assert.equal(b.notice, ''); assert.equal(b.status, 'live'); a.ws.close();
});
