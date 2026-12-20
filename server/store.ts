import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Doc, type Op } from '../shared/crdt.ts';
import type { Role } from '../shared/protocol.ts';

const hashKey = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const newId = (bytes = 9) => randomBytes(bytes).toString('base64url');
const SESSION_MS = 14 * 864e5;
const SNAPSHOT_EVERY = 200;
export type User = { id: string; name: string; email: string | null };

/** All persistence. Operations are only ever appended, so history and recovery come from the same log. */
export class Store {
  private db: DatabaseSync;
  private cache = new Map<string, ReturnType<DatabaseSync['prepare']>>();

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE, salt BLOB, hash BLOB, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users ON DELETE CASCADE, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, title TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS members (doc TEXT NOT NULL REFERENCES docs ON DELETE CASCADE, uid TEXT NOT NULL REFERENCES users, role TEXT NOT NULL CHECK (role IN ('owner','editor','viewer')), PRIMARY KEY (doc, uid));
      CREATE INDEX IF NOT EXISTS members_uid ON members (uid);
      CREATE TABLE IF NOT EXISTS invites (token TEXT PRIMARY KEY, doc TEXT NOT NULL REFERENCES docs ON DELETE CASCADE, role TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS ops (doc TEXT NOT NULL REFERENCES docs ON DELETE CASCADE, seq INTEGER NOT NULL, site TEXT NOT NULL, c INTEGER NOT NULL, uid TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (doc, seq), UNIQUE (doc, site, c)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS snapshots (doc TEXT NOT NULL REFERENCES docs ON DELETE CASCADE, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (doc, seq)) WITHOUT ROWID;
    `);
  }
  private q(sql: string) {
    let s = this.cache.get(sql);
    if (!s) this.cache.set(sql, (s = this.db.prepare(sql)));
    return s;
  }
  private one<T>(sql: string, ...a: any[]) { return this.q(sql).get(...a) as T | undefined; }
  private all<T>(sql: string, ...a: any[]) { return this.q(sql).all(...a) as T[]; }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  close() { this.db.close(); }

  // --- people ---
  async createUser(name: string, email: string | null, password?: string): Promise<User | null> {
    const salt = password ? randomBytes(16) : null;
    const hash = password ? await hashKey(password, salt!, 32) : null;
    const id = newId();
    const r = this.q('INSERT INTO users VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING').run(id, name, email, salt, hash, Date.now());
    return r.changes ? { id, name, email } : null;
  }
  async checkPassword(email: string, password: string): Promise<User | null> {
    const u = this.one<User & { salt: Uint8Array; hash: Uint8Array }>('SELECT * FROM users WHERE email = ?', email);
    // Hash even for an unknown address, so response time does not reveal who has an account.
    const got = await hashKey(password, Buffer.from(u?.salt ?? Buffer.alloc(16)), 32);
    return u?.hash && timingSafeEqual(got, Buffer.from(u.hash)) ? { id: u.id, name: u.name, email: u.email } : null;
  }
  createSession(uid: string) {
    const token = newId(32);
    this.q('DELETE FROM sessions WHERE expires < ?').run(Date.now());
    this.q('INSERT INTO sessions VALUES (?,?,?)').run(sha(token), uid, Date.now() + SESSION_MS);
    return token;
  }
  userFor(token: string | undefined) {
    if (!token) return undefined;
    return this.one<User>('SELECT u.id, u.name, u.email FROM sessions s JOIN users u ON u.id = s.uid WHERE s.token = ? AND s.expires > ?', sha(token), Date.now());
  }
  endSession(token: string) { this.q('DELETE FROM sessions WHERE token = ?').run(sha(token)); }

  // --- documents ---
  createDoc(uid: string, title: string) {
    const id = newId(), now = Date.now();
    this.transaction(() => {
      this.q('INSERT INTO docs VALUES (?,?,?,?)').run(id, title, now, now);
      this.q("INSERT INTO members VALUES (?,?,'owner')").run(id, uid);
    });
    return id;
  }
  docsFor(uid: string) {
    return this.all('SELECT d.id, d.title, d.updated, m.role, (SELECT COUNT(*) FROM members x WHERE x.doc = d.id) AS people FROM members m JOIN docs d ON d.id = m.doc WHERE m.uid = ? ORDER BY d.updated DESC', uid);
  }
  role(doc: string, uid: string) { return this.one<{ role: Role }>('SELECT role FROM members WHERE doc = ? AND uid = ?', doc, uid)?.role; }
  docInfo(doc: string) {
    return {
      ...this.one<{ id: string; title: string }>('SELECT id, title FROM docs WHERE id = ?', doc)!,
      members: this.all('SELECT u.id, u.name, m.role FROM members m JOIN users u ON u.id = m.uid WHERE m.doc = ? ORDER BY m.rowid', doc),
      authors: this.all('SELECT id, name FROM users WHERE id IN (SELECT DISTINCT uid FROM ops WHERE doc = ?)', doc),
    };
  }
  rename(doc: string, title: string) { this.q('UPDATE docs SET title = ?, updated = ? WHERE id = ?').run(title, Date.now(), doc); }
  deleteDoc(doc: string) { this.q('DELETE FROM docs WHERE id = ?').run(doc); }
  setRole(doc: string, uid: string, role: Role | null) {
    return this.transaction(() => {
      // Links can be used many times, so an old one would let a removed person back in, or a demoted one back up.
      if (role !== 'editor') this.q("DELETE FROM invites WHERE doc = ? AND (? IS NULL OR role = 'editor')").run(doc, role);
      // The owner can never be demoted or removed, so a document always has one.
      const r = role
        ? this.q("UPDATE members SET role = ? WHERE doc = ? AND uid = ? AND role <> 'owner'").run(role, doc, uid)
        : this.q("DELETE FROM members WHERE doc = ? AND uid = ? AND role <> 'owner'").run(doc, uid);
      return r.changes > 0;
    });
  }
  createInvite(doc: string, role: Role) {
    const token = newId(18);
    this.q('DELETE FROM invites WHERE expires < ?').run(Date.now());
    this.q('INSERT INTO invites VALUES (?,?,?,?)').run(sha(token), doc, role, Date.now() + 7 * 864e5);
    return token;
  }
  acceptInvite(token: string, uid: string) {
    const inv = this.one<{ doc: string; role: Role }>('SELECT doc, role FROM invites WHERE token = ? AND expires > ?', sha(token), Date.now());
    if (!inv) return null;
    // A viewer opening an editor link is upgraded; nobody is ever downgraded by a link.
    const r = this.q("INSERT INTO members VALUES (?,?,?) ON CONFLICT DO UPDATE SET role = excluded.role WHERE members.role = 'viewer'").run(inv.doc, uid, inv.role);
    return { doc: inv.doc, changed: r.changes > 0 };
  }

  // --- operation log ---
  load(doc: string, at = Number.MAX_SAFE_INTEGER): { doc: Doc; seq: number } {
    const snap = this.one<{ seq: number; body: string }>('SELECT seq, body FROM snapshots WHERE doc = ? AND seq <= ? ORDER BY seq DESC LIMIT 1', doc, at);
    const d = snap ? Doc.from(JSON.parse(snap.body)) : new Doc();
    let seq = snap?.seq ?? 0;
    for (const r of this.all<{ seq: number; body: string }>('SELECT seq, body FROM ops WHERE doc = ? AND seq > ? AND seq <= ? ORDER BY seq', doc, seq, at)) {
      d.apply(JSON.parse(r.body)); seq = r.seq;
    }
    return { doc: d, seq };
  }
  append(doc: string, seq: number, uid: string, op: Op) {
    this.q('INSERT INTO ops VALUES (?,?,?,?,?,?,?)').run(doc, seq, op.s, op.c, uid, Date.now(), JSON.stringify(op));
  }
  stored(doc: string, op: Op): { seq: number; op: Op } | undefined {
    const r = this.one<{ seq: number; body: string }>('SELECT seq, body FROM ops WHERE doc = ? AND site = ? AND c = ?', doc, op.s, op.c);
    return r && { seq: r.seq, op: JSON.parse(r.body) };
  }
  since(doc: string, seq: number): [number, Op][] {
    return this.all<{ seq: number; body: string }>('SELECT seq, body FROM ops WHERE doc = ? AND seq > ? ORDER BY seq', doc, seq).map((r) => [r.seq, JSON.parse(r.body)]);
  }
  touched(id: string, doc: Doc, from: number, to: number) {
    this.q('UPDATE docs SET updated = ? WHERE id = ?').run(Date.now(), id);
    if (Math.floor(from / SNAPSHOT_EVERY) === Math.floor(to / SNAPSHOT_EVERY)) return;
    // Only once the log has outgrown the last snapshot, so snapshots of a big document cannot pile up faster than its edits.
    const last = this.one<{ seq: number; size: number }>('SELECT seq, LENGTH(body) AS size FROM snapshots WHERE doc = ? ORDER BY seq DESC LIMIT 1', id);
    const since = this.one<{ size: number }>('SELECT SUM(LENGTH(body)) AS size FROM ops WHERE doc = ? AND seq > ?', id, last?.seq ?? 0)!.size;
    if (!last || since >= last.size)
      this.q('INSERT OR REPLACE INTO snapshots VALUES (?,?,?)').run(id, to, JSON.stringify(doc.snapshot()));
  }
  /** The log folded into sittings: consecutive edits by one person without a minute's pause. */
  history(doc: string) {
    const out: { from: number; to: number; at: number; uid: string }[] = [];
    for (const r of this.all<{ seq: number; at: number; uid: string }>('SELECT seq, at, uid FROM ops WHERE doc = ? ORDER BY seq', doc)) {
      const last = out[out.length - 1];
      if (last && last.uid === r.uid && r.at - last.at < 60_000) { last.to = r.seq; last.at = r.at; }
      else out.push({ from: r.seq, to: r.seq, at: r.at, uid: r.uid });
    }
    return out;
  }
}
