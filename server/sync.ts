import type { WebSocket } from 'ws';
import type { Doc, Id, Op, Range } from '../shared/crdt.ts';
import { LIMITS, type ClientMsg, type Peer, type Role, type ServerMsg } from '../shared/protocol.ts';
import type { Store, User } from './store.ts';

type Conn = { ws: WebSocket; user: User; role: Role; peer: Peer | null; tokens: number; at: number };
/** `ops` and `moved` wait for the next flush, which may not happen before `next`. */
type Room = { id: string; doc: Doc; seq: number; conns: Set<Conn>; ops: [number, Op][]; moved: Map<string, Peer>; next: number; timer?: ReturnType<typeof setTimeout> };

/**
 * In a busy room, edits close together share one message. Otherwise 100 people typing means 40,000 socket writes a second.
 * The gap between batches is at least BATCH_MS, and at least REST times what the last batch took to send. With a fixed gap,
 * sending to a big room can outlast the gap. Every edit then goes out alone again, and the server falls further and further behind.
 */
const BATCH_MS = 10, REST = 3;

const int = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const isId = (x: any): x is Id => Array.isArray(x) && x.length === 2 && typeof x[0] === 'string' && x[0].length <= 64 && int(x[1]);
const isRange = (x: any): x is Range => Array.isArray(x) && x.length === 3 && typeof x[0] === 'string' && int(x[1]) && int(x[2]) && x[2] <= LIMITS.size;

/** Why an operation must be refused, or null. The server never trusts a client to be well behaved. */
function refuse(op: any, doc: Doc, uid: string): string | null {
  if (!op || typeof op !== 'object' || typeof op.s !== 'string' || op.s.length > 64 || !int(op.c)) return 'malformed operation';
  if (!op.s.startsWith(`${uid}.`)) return 'operation signed as someone else';
  if (op.c > doc.clock + 1_000_000) return 'clock too far ahead';
  if ('i' in op) {
    if (!Array.isArray(op.i) || !(op.i[0] === null || isId(op.i[0])) || typeof op.i[1] !== 'string' || !op.i[1]) return 'malformed insert';
    if (op.i[1].length > LIMITS.insert) return 'insert too large';
    if (doc.size + op.i[1].length > LIMITS.size) return 'document is full';
    if (op.i[0] && op.i[0][1] >= op.c) return 'insert is older than the text it follows';
    for (let k = 0; k < op.i[1].length; k++) if (doc.has([op.s, op.c + k])) return 'character id already used';
  } else if (!Array.isArray(op.d) || !op.d.length || op.d.length > LIMITS.insert || !op.d.every(isRange)) return 'malformed delete';
  // Nobody can delete more characters than exist. Without this, a short message could ask for hours of work.
  else if (op.d.reduce((n: number, r: Range) => n + r[2], 0) > doc.size) return 'delete is larger than the document';
  return doc.ready(op) ? null : 'refers to text the server has never seen';
}

/** One room per open document. The server orders operations, stores them, then tells everyone. */
export class Sync {
  private rooms = new Map<string, Room>();
  private store: Store;
  constructor(store: Store) { this.store = store; }

  stats() { let people = 0; for (const r of this.rooms.values()) people += r.conns.size; return { rooms: this.rooms.size, people }; }

  connect(ws: WebSocket, user: User, role: Role, id: string) {
    let found = this.rooms.get(id);
    if (!found) this.rooms.set(id, (found = { id, ...this.store.load(id), conns: new Set(), ops: [], moved: new Map(), next: 0 }));
    const room = found;
    const conn: Conn = { ws, user, role, peer: null, tokens: 100, at: Date.now() };
    room.conns.add(conn);
    ws.on('message', (raw) => {
      if (this.rooms.get(id) !== room || ws.readyState !== ws.OPEN) return; // already cut off, so nothing more counts
      let m: ClientMsg;
      try { m = JSON.parse(String(raw)); } catch { return ws.close(1007, 'bad json'); }
      if (!this.allow(conn)) return ws.close(1013, 'slow down');
      try { this.handle(room, conn, m); } catch (e) {
        // Memory may now be ahead of disk, so drop the room; clients reconnect to what was really saved.
        console.error('sync failed', e);
        this.drop(id, 1011, 'server error');
      }
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      room.conns.delete(conn);
      if (conn.peer) { this.flush(room); this.tell(room, { t: 'leave', site: conn.peer.site }); }
      if (!room.conns.size && this.rooms.get(id) === room) this.rooms.delete(id);
    });
  }

  private allow(c: Conn) {
    const now = Date.now();
    c.tokens = Math.min(100, c.tokens + ((now - c.at) / 1000) * 40); c.at = now;
    return --c.tokens >= 0;
  }
  private send(c: Conn, m: ServerMsg | string) {
    if (c.ws.readyState !== c.ws.OPEN) return;
    // A reader this far behind would only eat memory. It can reconnect and catch up from the log.
    if (c.ws.bufferedAmount > 8 * 1024 * 1024) return c.ws.terminate();
    c.ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  }
  private tell(room: Room, m: ServerMsg) {
    const raw = JSON.stringify(m);
    for (const c of room.conns) if (c.peer) this.send(c, raw);
  }
  /** Sends at once if the room has been quiet, otherwise with the next batch. Checking the clock here means a late timer cannot hold edits back. */
  private soon(room: Room) {
    const wait = room.next - performance.now();
    if (wait <= 0) this.flush(room);
    else room.timer ??= setTimeout(() => this.flush(room), wait);
  }
  /** Sends everything waiting. Anything that must arrive after those edits calls this first. */
  private flush(room: Room) {
    clearTimeout(room.timer); room.timer = undefined;
    if (!room.ops.length && !room.moved.size) return;
    const ops = room.ops, peers = [...room.moved.values()];
    room.ops = []; room.moved = new Map();
    const began = performance.now();
    if (ops.length) this.tell(room, { t: 'ops', ops });
    if (peers.length) this.tell(room, { t: 'cursors', peers }); // after the text they point at
    const done = performance.now(); room.next = done + Math.max(BATCH_MS, (done - began) * REST);
  }

  private handle(room: Room, conn: Conn, m: ClientMsg) {
    if (m?.t === 'hello') {
      if (conn.peer || typeof m.site !== 'string' || m.site.length > 64 || !m.site.startsWith(`${conn.user.id}.`)) return conn.ws.close(1008, 'bad hello');
      this.flush(room); // whatever is waiting is already in the snapshot below
      const since = Number.isSafeInteger(m.since) && m.since >= 0 ? m.since : 0;
      // Returning clients get only what they missed; new or far-behind ones get one compact snapshot.
      const tail = since > 0 && since <= room.seq && room.seq - since <= 1000;
      const peers = [...room.conns].flatMap((c) => (c.peer ? [c.peer] : []));
      this.send(conn, { t: 'init', role: conn.role, seq: room.seq, peers, ops: tail ? this.store.since(room.id, since) : [], ...(tail ? {} : { snapshot: room.doc.snapshot() }) });
      conn.peer = { site: m.site, uid: conn.user.id, name: conn.user.name, a: null, h: null };
      room.moved.set(m.site, conn.peer); this.soon(room);
    } else if (!conn.peer) conn.ws.close(1008, 'say hello first');
    else if (m?.t === 'cursor') {
      if (!(m.a === null || isId(m.a)) || !(m.h === null || isId(m.h))) return;
      conn.peer = { ...conn.peer, a: m.a, h: m.h };
      room.moved.set(conn.peer.site, conn.peer); this.soon(room);
    } else if (m?.t === 'ops' && Array.isArray(m.ops) && m.ops.length <= LIMITS.batch) this.accept(room, conn, m.ops);
    else conn.ws.close(1008, 'unknown message');
  }

  private accept(room: Room, conn: Conn, ops: Op[]) {
    if (conn.role === 'viewer') return this.send(conn, { t: 'reject', reason: 'You can view this document but not edit it.' });
    const fresh: [number, Op][] = [], repeats: [number, Op][] = [];
    const from = room.seq;
    const reason = this.store.transaction(() => {
      let why: string | null = null;
      for (const op of ops) {
        // A client that lost the acknowledgement sends again. Confirm it; never store it twice.
        const known = op && typeof op.s === 'string' && int(op.c) && op.s.startsWith(`${conn.user.id}.`) ? this.store.stored(room.id, op) : undefined;
        if (known) {
          // Send back what was stored. After a crash the client may remember only the start of what it sent.
          const was = known.op, same = 'i' in was && 'i' in op ? Array.isArray(op.i) && typeof op.i[1] === 'string' && was.i[1].startsWith(op.i[1]) && String(was.i[0]) === String(op.i[0]) : JSON.stringify(was) === JSON.stringify({ s: op.s, c: op.c, d: (op as any).d });
          if (!same) { why = 'operation id already used for a different edit'; break; }
          repeats.push([known.seq, was]); continue;
        }
        if ((why = refuse(op, room.doc, conn.user.id))) break;
        if ('d' in op) conn.tokens -= op.d.reduce((n, r) => n + r[2], 0) / 10_000; // big deletes use up more of the allowance
        if (conn.tokens < -100) { why = 'too much work at once'; break; }
        const clean: Op = 'i' in op ? { s: op.s, c: op.c, i: [op.i[0], op.i[1]] } : { s: op.s, c: op.c, d: op.d };
        this.store.append(room.id, ++room.seq, conn.user.id, clean);
        room.doc.apply(clean);
        fresh.push([room.seq, clean]);
      }
      if (fresh.length) this.store.touched(room.id, room.doc, from, room.seq);
      return why;
    });
    // A repeat may carry a later number than edits still waiting. Send those first, or a client that drops now would never ask for them.
    if (repeats.length) { this.flush(room); this.send(conn, { t: 'ops', ops: repeats }); }
    if (fresh.length) { room.ops.push(...fresh); this.soon(room); }
    if (reason) { this.flush(room); this.send(conn, { t: 'reject', reason }); }
  }

  /** Cut someone off, so a changed or removed role takes effect immediately. */
  refresh(id: string, uid: string) {
    const room = this.rooms.get(id); if (!room) return;
    this.flush(room); // so they hear that their last edits were saved
    for (const c of room.conns) if (c.user.id === uid) c.ws.close(4001, 'access changed');
  }
  drop(id: string, code = 4004, why = 'document deleted') {
    const room = this.rooms.get(id); this.rooms.delete(id); clearTimeout(room?.timer);
    for (const c of room?.conns ?? []) c.ws.close(code, why);
  }
}
