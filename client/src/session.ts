import { Doc, opKey, type Edit, type Id, type Op, type Range, type Snapshot } from '../../shared/crdt.ts';
import { LIMITS, type ClientMsg, type Peer, type Role, type ServerMsg } from '../../shared/protocol.ts';
import { api, HttpError } from './api.ts';

type Saved = { role: Role; seq: number; snapshot: Snapshot; pending: Op[] };
type Inverse = { ranges: Range[] } | { left: Id | null; text: string; ids: Range[] };
export type Status = 'connecting' | 'live' | 'offline' | 'gone';

// --- one small IndexedDB table, so unsent work survives a closed tab or a crash ---
const database = new Promise<IDBDatabase | null>((done) => {
  try {
    const r = indexedDB.open('weave', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('docs');
    r.onsuccess = () => done(r.result); r.onerror = () => done(null);
  } catch { done(null); }
});
async function table<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | undefined> {
  const db = await database; if (!db) return undefined;
  return new Promise((done) => { const r = run(db.transaction('docs', mode).objectStore('docs')); r.onsuccess = () => done(r.result); r.onerror = () => done(undefined); });
}
/** How many edits on this device no server has confirmed yet. */
export async function unsentEdits() { return ((await table<Saved[]>('readonly', (s) => s.getAll())) ?? []).reduce((n, d) => n + d.pending.length, 0); }
/** Empties the table. Deleting the whole database would wait for this tab to close, and then take later work with it. */
export const forget = () => table('readwrite', (s) => s.clear());
/** Holds a named lock for the life of the tab. Resolves to a release function, or null if another tab has it. */
const hold = (name: string) => new Promise<(() => void) | null>((done) => {
  if (!navigator.locks) return done(null);
  void navigator.locks.request(name, { ifAvailable: true }, (lock) => lock ? new Promise<void>((release) => done(release)) : done(null));
});

/** One open document: the local copy, the outbox, and the connection that keeps them in step with the server. */
export class Session {
  doc = new Doc(); seq = 0; pending: Op[] = []; peers = new Map<string, Peer>();
  role: Role = 'viewer'; status: Status = 'connecting'; notice = ''; rescued = ''; loaded = false; manual = false; signedOut = false; version = 0;
  selection: { a: Id | null; h: Id | null } = { a: null, h: null };
  site: string;
  private id: string; private uid: string;
  private ws: WebSocket | null = null; private unsent: Op[] = []; private inbox: ServerMsg[] = []; private sent = new WeakSet<Op>(); private paused = false;
  private listeners = new Set<() => void>(); private undoStack: Inverse[][] = []; private redoStack: Inverse[][] = [];
  private alias = new Map<string, Id>(); private lastEdit = 0; private tries = 0; private closed = false; private key = ''; private release: (() => void) | null = null;
  private timers: Record<string, ReturnType<typeof setTimeout> | undefined> = {};

  constructor(id: string, uid: string) {
    this.id = id; this.uid = uid; this.site = `${uid}.${crypto.randomUUID().slice(0, 8)}`;
    void this.start();
  }
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getVersion = () => this.version;
  private changed() { this.version++; for (const fn of this.listeners) fn(); }
  /** Runs `fn` at most once per `ms`, always with the latest state. */
  private soon(name: string, ms: number, fn: () => void) { this.timers[name] ??= setTimeout(() => { this.timers[name] = undefined; fn(); }, ms); }

  private async start() {
    // Each tab claims its own storage slot. The site id is new on every load: after a crash, the server may hold
    // edits this device never saved, and reusing the old id could give two different characters the same one.
    for (let slot = 0; slot < 8 && !this.release; slot++) {
      const key = `${this.uid}/${this.id}/${slot}`;
      this.release = await hold(key); if (this.release) this.key = key;
    }
    const saved = this.key ? await table<Saved>('readonly', (s) => s.get(this.key)) : undefined;
    if (saved) { this.role = saved.role; this.seq = saved.seq; this.doc = Doc.from(saved.snapshot); this.pending = saved.pending; this.pending.forEach((op) => this.sent.add(op)); this.loaded = saved.seq > 0; }
    await this.adopt();
    if (this.closed) return this.release?.();
    addEventListener('online', this.connect); addEventListener('pagehide', this.save);
    this.changed(); this.connect();
  }
  /** Picks up edits stranded in slots whose tabs were closed while offline. */
  private async adopt() {
    for (let slot = 0; slot < 8 && this.key; slot++) {
      const key = `${this.uid}/${this.id}/${slot}`; if (key === this.key) continue;
      const release = await hold(key); if (!release) continue;
      const other = await table<Saved>('readonly', (s) => s.get(key));
      if (other?.pending.length) {
        for (const op of other.pending) { this.doc.apply(op); this.pending.push(op); }
        await this.save(); await table('readwrite', (s) => s.delete(key));
      }
      release();
    }
  }
  private save = async () => {
    if (this.key) await table('readwrite', (s) => s.put({ role: this.role, seq: this.seq, snapshot: this.doc.snapshot(), pending: this.pending } satisfies Saved, this.key));
  };

  private connect = () => {
    if (this.closed || this.manual || this.ws || this.status === 'gone') return;
    clearTimeout(this.timers.retry); this.timers.retry = undefined;
    const ws = (this.ws = new WebSocket(`${location.origin.replace('http', 'ws')}/ws/${this.id}`));
    ws.onopen = () => this.send({ t: 'hello', site: this.site, since: this.seq });
    ws.onmessage = (e) => { if (this.ws !== ws) return; this.inbox.push(JSON.parse(e.data)); this.drain(); };
    ws.onclose = () => { if (this.ws !== ws) return; this.ws = null; this.peers.clear(); this.unsent = []; void this.retry(); };
  };
  private async retry() {
    if (this.closed) return;
    this.status = 'offline'; this.changed();
    if (this.manual) return;
    try { await api('GET', `/docs/${this.id}`); } catch (e) {
      // The server answered and said no: access is gone, so trying again would never help.
      if (e instanceof HttpError && (e.status === 404 || e.status === 401)) {
        this.status = 'gone'; this.signedOut = e.status === 401; this.rescued = this.unsentText(); return this.changed();
      }
    }
    // Spread reconnects out, so a restarted server is not hit by everyone at once.
    this.soon('retry', Math.min(15_000, 400 * 2 ** this.tries++) * (0.5 + Math.random()), this.connect);
  }
  setOffline(on: boolean) {
    this.manual = on;
    if (on) { const ws = this.ws; this.ws = null; ws?.close(); this.peers.clear(); this.unsent = []; this.status = 'offline'; }
    else { this.tries = 0; this.status = 'connecting'; this.connect(); }
    this.changed();
  }
  close() {
    this.closed = true; void this.save().then(() => this.release?.());
    removeEventListener('online', this.connect); removeEventListener('pagehide', this.save);
    for (const t of Object.values(this.timers)) clearTimeout(t);
    this.ws?.close(); this.ws = null; this.listeners.clear();
  }
  private send(m: ClientMsg) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); }

  /** While an input method is composing, the text box must not change under it. Messages wait here. */
  pause(on: boolean) { this.paused = on; if (!on) this.drain(); }
  private drain() {
    if (this.paused || !this.inbox.length) return;
    for (const m of this.inbox.splice(0)) {
      if (m.t === 'reject') { this.refused(m.reason); break; } // anything after this was meant for the copy just dropped
      this.receive(m);
    }
    this.changed(); this.soon('save', 400, () => void this.save());
  }
  private receive(m: ServerMsg) {
    if (m.t === 'init') {
      if (m.snapshot) { this.doc = Doc.from(m.snapshot); for (const op of this.pending) this.doc.apply(op); }
      this.take(m.ops); this.seq = m.seq; this.role = m.role; this.status = 'live'; this.loaded = true; this.tries = 0;
      this.peers = new Map(m.peers.map((p) => [p.site, p]));
      this.unsent = [...this.pending]; this.flush(); this.send({ t: 'cursor', ...this.selection });
    } else if (m.t === 'ops') this.take(m.ops);
    else if (m.t === 'cursors') { for (const p of m.peers) if (p.site !== this.site) this.peers.set(p.site, p); }
    else if (m.t === 'leave') this.peers.delete(m.site);
  }
  private unsentText() { return this.pending.map((op) => ('i' in op ? op.i[1] : '')).join(''); }
  /** The server refused an edit, so this copy can no longer be trusted. Hand back the unsent text and start again from the server's. */
  private refused(reason: string) {
    this.notice = `Some edits were not accepted: ${reason}`;
    this.rescued = this.unsentText();
    this.pending = []; this.unsent = []; this.undoStack = []; this.redoStack = []; this.alias.clear(); this.seq = 0; this.doc = new Doc(); this.loaded = false;
    const ws = this.ws; this.ws = null; ws?.close(); this.peers.clear(); this.status = 'connecting'; this.soon('retry', 100, this.connect);
  }
  dismiss() { this.notice = ''; this.rescued = ''; this.changed(); }
  private take(ops: [number, Op][]) {
    const acked = new Set<string>();
    for (const [seq, op] of ops) { this.doc.apply(op); this.seq = Math.max(this.seq, seq); acked.add(opKey(op)); }
    if (this.pending.length) this.pending = this.pending.filter((p) => !acked.has(opKey(p)));
  }
  private flush = () => {
    if (this.status !== 'live') return;
    const ops: Op[] = []; let size = 0;
    while (this.unsent.length && ops.length < LIMITS.batch) {
      const op = this.unsent[0]; size += 'i' in op ? op.i[1].length : op.d.length * 30;
      if (ops.length && size > 60_000) break;
      ops.push(this.unsent.shift()!);
    }
    for (const op of ops) this.sent.add(op);
    if (ops.length) this.send({ t: 'ops', ops });
    if (this.unsent.length) this.soon('flush', 40, this.flush);
  };
  private queue(ops: Op[]) {
    for (const op of ops) {
      // Letters typed in a row join into one operation. Never one that may have been sent: the server could already hold the short version.
      const last = this.pending[this.pending.length - 1];
      if (last && 'i' in last && 'i' in op && !this.sent.has(last) && last.s === op.s && last.c + last.i[1].length === op.c
        && op.i[0]?.[0] === last.s && op.i[0][1] === op.c - 1 && last.i[1].length + op.i[1].length <= 10_000) { last.i[1] += op.i[1]; continue; }
      this.pending.push(op); if (this.status === 'live') this.unsent.push(op);
    }
    this.soon('flush', 40, this.flush); this.soon('save', 400, () => void this.save()); this.changed();
  }

  get canEdit() { return this.loaded && this.role !== 'viewer' && this.status !== 'gone'; }
  edit(pos: number, del: number, text: string) { this.editAll([{ pos, del, text }]); }
  /** Many replacements as one step. They run from the end of the text to the start, so no edit moves the ones still to come. */
  editAll(edits: Edit[]) {
    if (!this.canEdit) return;
    const whole = this.doc.text(), undo: Inverse[] = [], ops: Op[] = [];
    for (const { pos, del, text } of edits) {
      const left = this.doc.anchor(pos);
      if (del) { const cut = this.doc.edit(this.site, pos, del, ''); ops.push(...cut); undo.push({ left, text: whole.slice(pos, pos + del), ids: cut.flatMap((op) => ('d' in op ? op.d : [])) }); }
      for (let at = 0; at < text.length; at += 10_000) {
        const part = text.slice(at, at + 10_000), op = this.doc.edit(this.site, pos + at, 0, part);
        ops.push(...op); undo.push({ ranges: [[this.site, op[0].c, part.length]] });
      }
    }
    if (!ops.length) return;
    // Typing without a pause is undone as one step.
    if (Date.now() - this.lastEdit < 700 && this.undoStack.length) this.undoStack[this.undoStack.length - 1].push(...undo); else this.undoStack.push(undo);
    this.lastEdit = Date.now(); this.redoStack = []; this.queue(ops);
  }
  private current(ranges: Range[]): Range[] {
    if (!this.alias.size) return ranges;
    return ranges.flatMap(([s, c, n]) => Array.from({ length: n }, (_, k): Range => {
      let id: Id = [s, c + k]; for (let next; (next = this.alias.get(`${id[0]}:${id[1]}`));) id = next;
      return [id[0], id[1], 1];
    }));
  }
  /** Undoes only your own edits. Other people's text stays, even where it sits inside yours. */
  undo(redo = false) {
    const step = this.canEdit && (redo ? this.redoStack : this.undoStack).pop(); if (!step) return;
    const back: Inverse[] = [], ops: Op[] = []; let caret: Id | null = null;
    for (const inv of step.reverse()) {
      if ('ranges' in inv) {
        const { live, text, left } = this.doc.read(this.current(inv.ranges)); if (!live.length) continue;
        ops.push(...this.doc.remove(this.site, live)); back.push({ left, text, ids: live }); caret = left;
      } else {
        const start = this.doc.clock + 1; let left = inv.left, k = 0;
        for (let at = 0; at < inv.text.length; at += 10_000) {
          const part = inv.text.slice(at, at + 10_000), op: Op = this.doc.commit({ s: this.site, c: this.doc.clock + 1, i: [left, part] });
          ops.push(op); left = [this.site, op.c + part.length - 1];
        }
        // Text that comes back gets new ids. Remember which old ones they replace, so earlier undo steps still find it.
        for (const [s, c, n] of inv.ids) for (let j = 0; j < n; j++) this.alias.set(`${s}:${c + j}`, [this.site, start + k++]);
        back.push({ ranges: [[this.site, start, inv.text.length]] }); caret = left;
      }
    }
    (redo ? this.undoStack : this.redoStack).push(back); this.lastEdit = 0; this.selection = { a: caret, h: caret }; this.queue(ops);
  }
  select(start: number, end: number) {
    this.selection = { a: this.doc.anchor(start), h: this.doc.anchor(end) };
    this.soon('cursor', 80, () => this.status === 'live' && this.send({ t: 'cursor', ...this.selection }));
  }
}
