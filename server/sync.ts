import type { WebSocket } from 'ws';
import type { Doc, Id, Op, Range } from '../shared/crdt.ts';
import { LIMITS, type ClientMsg, type Peer, type Role, type ServerMsg } from '../shared/protocol.ts';
import type { Store, User } from './store.ts';

type Conn = { ws: WebSocket; user: User; role: Role; peer: Peer | null; tokens: number; at: number };
type Room = { id: string; doc: Doc; seq: number; conns: Set<Conn> };

const int = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
const isId = (x: any): x is Id => Array.isArray(x) && x.length === 2 && typeof x[0] === 'string' && int(x[1]);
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
    if (!found) this.rooms.set(id, (found = { id, ...this.store.load(id), conns: new Set() }));
    const room = found;
    const conn: Conn = { ws, user, role, peer: null, tokens: 100, at: Date.now() };
    room.conns.add(conn);
    ws.on('message', (raw) => {
      if (this.rooms.get(id) !== room) return; // dropped: this socket is already closing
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
      if (conn.peer) this.tell(room, { t: 'leave', site: conn.peer.site });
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
  private tell(room: Room, m: ServerMsg, except?: Conn) {
    const raw = JSON.stringify(m);
    for (const c of room.conns) if (c !== except && c.peer) this.send(c, raw);
  }

  private handle(room: Room, conn: Conn, m: ClientMsg) {
    if (m?.t === 'hello') {
      if (conn.peer || typeof m.site !== 'string' || m.site.length > 64 || !m.site.startsWith(`${conn.user.id}.`)) return conn.ws.close(1008, 'bad hello');
      const since = Number.isSafeInteger(m.since) && m.since >= 0 ? m.since : 0;
      // Returning clients get only what they missed; new or far-behind ones get one compact snapshot.
      const tail = since > 0 && since <= room.seq && room.seq - since <= 1000;
      const peers = [...room.conns].flatMap((c) => (c.peer ? [c.peer] : []));
      this.send(conn, { t: 'init', role: conn.role, seq: room.seq, peers, ops: tail ? this.store.since(room.id, since) : [], ...(tail ? {} : { snapshot: room.doc.snapshot() }) });
      conn.peer = { site: m.site, uid: conn.user.id, name: conn.user.name, a: null, h: null };
      this.tell(room, { t: 'cursor', peer: conn.peer }, conn);
    } else if (!conn.peer) conn.ws.close(1008, 'say hello first');
    else if (m?.t === 'cursor') {
      if (!(m.a === null || isId(m.a)) || !(m.h === null || isId(m.h))) return;
      conn.peer = { ...conn.peer, a: m.a, h: m.h };
      this.tell(room, { t: 'cursor', peer: conn.peer }, conn);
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
    if (repeats.length) this.send(conn, { t: 'ops', ops: repeats });
    if (fresh.length) this.tell(room, { t: 'ops', ops: fresh });
    if (reason) this.send(conn, { t: 'reject', reason });
  }

  /** Cut someone off, so a changed or removed role takes effect immediately. */
  refresh(id: string, uid: string) { for (const c of this.rooms.get(id)?.conns ?? []) if (c.user.id === uid) { c.role = 'viewer'; c.ws.close(4001, 'access changed'); } }
  drop(id: string, code = 4004, why = 'document deleted') {
    const room = this.rooms.get(id); this.rooms.delete(id);
    for (const c of room?.conns ?? []) c.ws.close(code, why);
  }
}
