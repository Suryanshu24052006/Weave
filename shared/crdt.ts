/**
 * A sequence CRDT (replicated growable array) for plain text.
 *
 * Every character has a permanent id: a Lamport counter plus the site that typed it.
 * An insert names the character it goes after, never an index, so it means the same
 * thing on every replica. Deletes leave a tombstone so later inserts can still find
 * their neighbour.
 *
 * Why replicas converge: an id is always greater than the id it was inserted after.
 * Skipping every following id greater than the new one therefore lands on the same
 * spot whatever order operations arrive in. test/crdt.test.ts checks this by fuzzing.
 */
export type Id = [site: string, counter: number];
export type Range = [site: string, start: number, length: number];
export type InsertOp = { s: string; c: number; i: [left: Id | null, text: string] };
export type DeleteOp = { s: string; c: number; d: Range[] };
export type Op = InsertOp | DeleteOp;
/** Runs in document order. A string is live text; a number is that many tombstones. */
export type Snapshot = { clock: number; sites: string[]; runs: [site: number, start: number, body: string | number][] };

interface Item { s: string; c: number; ch: string; dead: boolean; chunk: Chunk }
interface Chunk { items: Item[]; live: number }

const CHUNK = 512;
/** Most ranges one delete may carry, so an operation always fits in a message. */
const RANGES = 2000;
function extend(to: Range[], s: string, c: number) {
  const r = to[to.length - 1];
  if (r && r[0] === s && r[1] + r[2] === c) r[2]++; else to.push([s, c, 1]);
}
const after = (a: Item, s: string, c: number) => a.c > c || (a.c === c && a.s > s);
export const opLength = (op: Op) => ('i' in op ? op.i[1].length : 1);
export const opKey = (op: Op) => `${op.s}:${op.c}`;

export class Doc {
  clock = 0;
  /** Characters ever inserted, tombstones included. */
  size = 0;
  private chunks: Chunk[] = [{ items: [], live: 0 }];
  private sites = new Map<string, Map<number, Item>>();
  private waiting: Op[] = [];

  private find(s: string, c: number) { return this.sites.get(s)?.get(c); }
  has(id: Id) { return !!this.find(id[0], id[1]); }
  get length() { return this.chunks.reduce((n, k) => n + k.live, 0); }
  get buffered() { return this.waiting.length; }

  text() {
    let out = '';
    for (const k of this.chunks) for (const it of k.items) if (!it.dead) out += it.ch;
    return out;
  }

  /** Live text grouped by the site that wrote it. */
  spans(): { s: string; text: string }[] {
    const out: { s: string; text: string }[] = [];
    for (const k of this.chunks) for (const it of k.items) {
      if (it.dead) continue;
      const last = out[out.length - 1];
      if (last?.s === it.s) last.text += it.ch; else out.push({ s: it.s, text: it.ch });
    }
    return out;
  }

  private register(it: Item) {
    let m = this.sites.get(it.s);
    if (!m) this.sites.set(it.s, (m = new Map()));
    m.set(it.c, it);
    this.size++;
  }

  private place(left: Item | null, s: string, c: number, ch: string): Item {
    let ci = left ? this.chunks.indexOf(left.chunk) : 0;
    let k = left ? left.chunk.items.indexOf(left) + 1 : 0;
    for (;;) {
      const items = this.chunks[ci].items;
      if (k >= items.length) {
        if (ci + 1 >= this.chunks.length) break;
        ci++; k = 0;
      } else if (after(items[k], s, c)) k++;
      else break;
    }
    const chunk = this.chunks[ci];
    const it: Item = { s, c, ch, dead: false, chunk };
    chunk.items.splice(k, 0, it);
    chunk.live++;
    this.register(it);
    if (chunk.items.length > CHUNK * 2) this.split(ci);
    return it;
  }

  private split(ci: number) {
    const chunk = this.chunks[ci];
    const next: Chunk = { items: chunk.items.splice(CHUNK), live: 0 };
    for (const it of next.items) { it.chunk = next; if (!it.dead) next.live++; }
    chunk.live -= next.live;
    this.chunks.splice(ci + 1, 0, next);
  }

  /** True when everything this operation refers to is already here. */
  ready(op: Op) {
    if ('i' in op) return !op.i[0] || this.has(op.i[0]);
    return op.d.every(([s, c, n]) => { for (let k = 0; k < n; k++) if (!this.find(s, c + k)) return false; return true; });
  }

  /** Applies an operation. Duplicates are ignored; operations that arrive early wait for what they need. */
  apply(op: Op) {
    if (!this.ready(op)) { this.waiting.push(op); return; }
    this.run(op);
    for (let moved = this.waiting.length > 0; moved;) {
      moved = false;
      const queue = this.waiting; this.waiting = [];
      for (const w of queue) if (this.ready(w)) { this.run(w); moved = true; } else this.waiting.push(w);
    }
  }

  private run(op: Op) {
    this.clock = Math.max(this.clock, op.c + opLength(op) - 1);
    if ('i' in op) {
      let left = op.i[0] ? this.find(...op.i[0])! : null;
      for (let k = 0; k < op.i[1].length; k++)
        left = this.find(op.s, op.c + k) ?? this.place(left, op.s, op.c + k, op.i[1][k]);
    } else for (const [s, c, n] of op.d) for (let k = 0; k < n; k++) {
      const it = this.find(s, c + k)!;
      if (!it.dead) { it.dead = true; it.ch = ''; it.chunk.live--; }
    }
  }

  private liveFrom(pos: number, count: number): Item[] {
    const out: Item[] = [];
    for (const k of this.chunks) {
      if (out.length >= count) break;
      if (pos >= k.live) { pos -= k.live; continue; }
      for (const it of k.items) {
        if (it.dead) continue;
        if (pos > 0) { pos--; continue; }
        if (out.push(it) >= count) break;
      }
    }
    return out;
  }

  /** Replaces `del` characters at `pos` with `text`, applies it locally and returns the operations to send. */
  edit(site: string, pos: number, del: number, text: string): Op[] {
    const ops: Op[] = [];
    const left = this.anchor(pos);
    if (del > 0) {
      const d: Range[] = [];
      for (const it of this.liveFrom(pos, del)) extend(d, it.s, it.c);
      ops.push(...this.remove(site, d));
    }
    if (text) ops.push(this.commit({ s: site, c: this.clock + 1, i: [left, text] }));
    return ops;
  }

  remove(site: string, ranges: Range[]): DeleteOp[] {
    const ops: DeleteOp[] = [];
    for (let k = 0; k < ranges.length; k += RANGES) ops.push(this.commit({ s: site, c: this.clock + 1, d: ranges.slice(k, k + RANGES) }));
    return ops;
  }

  commit<T extends Op>(op: T): T { this.run(op); return op; }

  /** The live characters of some ranges, with where they start. Used to undo a delete. */
  read(ranges: Range[]): { live: Range[]; text: string; left: Id | null } {
    const live: Range[] = []; let text = ''; let first = Infinity;
    for (const [s, c, n] of ranges) for (let k = 0; k < n; k++) {
      const it = this.find(s, c + k);
      if (!it || it.dead) continue;
      extend(live, s, c + k); text += it.ch;
      first = Math.min(first, this.position([s, c + k]) - 1);
    }
    return { live, text, left: live.length ? this.anchor(first) : null };
  }

  /** A position that survives other people's edits: the id of the character before it. */
  anchor(pos: number): Id | null {
    const it = pos > 0 ? this.liveFrom(pos - 1, 1)[0] : undefined;
    return it ? [it.s, it.c] : null;
  }

  /** Where an anchor is now, as an index into text(). */
  position(id: Id | null): number {
    const it = id && this.find(...id);
    if (!it) return 0;
    let n = 0;
    for (const k of this.chunks) { if (k === it.chunk) break; n += k.live; }
    for (const x of it.chunk.items) { if (!x.dead) n++; if (x === it) break; }
    return n;
  }

  snapshot(): Snapshot {
    const index = new Map<string, number>(); const runs: Snapshot['runs'] = [];
    let end = -1;
    for (const k of this.chunks) for (const it of k.items) {
      let s = index.get(it.s);
      if (s === undefined) index.set(it.s, (s = index.size));
      const r = runs[runs.length - 1];
      if (r && r[0] === s && end === it.c && (typeof r[2] === 'number') === it.dead) {
        if (it.dead) r[2] = (r[2] as number) + 1; else r[2] = (r[2] as string) + it.ch;
      } else runs.push([s, it.c, it.dead ? 1 : it.ch]);
      end = it.c + 1;
    }
    return { clock: this.clock, sites: [...index.keys()], runs };
  }

  static from(snap: Snapshot): Doc {
    const doc = new Doc(); doc.clock = snap.clock; doc.chunks = [];
    let chunk: Chunk = { items: [], live: 0 }; doc.chunks.push(chunk);
    for (const [s, start, body] of snap.runs) {
      const dead = typeof body === 'number'; const n = dead ? body : body.length;
      for (let k = 0; k < n; k++) {
        if (chunk.items.length >= CHUNK) doc.chunks.push((chunk = { items: [], live: 0 }));
        const it: Item = { s: snap.sites[s], c: start + k, ch: dead ? '' : body[k], dead, chunk };
        chunk.items.push(it); if (!dead) chunk.live++;
        doc.register(it);
      }
    }
    return doc;
  }
}

export type Edit = { pos: number; del: number; text: string };
const opens = (c: number) => c >= 0xd800 && c <= 0xdbff, closes = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/**
 * The single replacement that turns `a` into `b`. `caret` settles ambiguous cases such as typing "l" in "hello".
 * It never cuts an emoji in half: if two people each swapped one half, the merge would be left with a broken character.
 */
export function diff(a: string, b: string, caret = b.length): Edit {
  const max = Math.min(a.length, b.length);
  let end = 0;
  while (end < max && end < b.length - caret && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  let start = 0;
  while (start < max - end && a[start] === b[start]) start++;
  while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  if (start && opens(a.charCodeAt(start - 1))) start--;
  if (end && closes(a.charCodeAt(a.length - end))) end--;
  return { pos: start, del: a.length - start - end, text: b.slice(start, b.length - end) };
}

/** Line-by-line replacements that turn `a` into `b`, last first so earlier positions stay valid. Unchanged lines keep their authors. */
export function diffLines(a: string, b: string): Edit[] {
  const x = a.split(/(?<=\n)/), y = b.split(/(?<=\n)/); let pos = 0;
  // Lines shared at the start and end need no table, which matters in a long document.
  while (x.length && y.length && x[x.length - 1] === y[y.length - 1]) { x.pop(); y.pop(); }
  let head = 0; while (head < x.length && head < y.length && x[head] === y[head]) pos += x[head++].length;
  x.splice(0, head); y.splice(0, head);
  const w = y.length + 1;
  if (x.length * y.length > 25_000_000) return [diff(a, b)];
  // same[i * w + j] is the most lines that x from i and y from j have in common.
  const same = new Uint16Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--)
    same[i * w + j] = x[i] === y[j] ? same[(i + 1) * w + j + 1] + 1 : Math.max(same[(i + 1) * w + j], same[i * w + j + 1]);
  const out: Edit[] = [];
  let i = 0, j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { pos += x[i].length; i++; j++; continue; }
    let cut = '', add = '';
    while ((i < x.length || j < y.length) && !(i < x.length && j < y.length && x[i] === y[j])) {
      if (j >= y.length || (i < x.length && same[(i + 1) * w + j] >= same[i * w + j + 1])) cut += x[i++]; else add += y[j++];
    }
    const d = diff(cut, add); out.push({ ...d, pos: pos + d.pos }); pos += cut.length;
  }
  return out.reverse();
}
