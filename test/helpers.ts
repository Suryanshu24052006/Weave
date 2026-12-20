import WebSocket from 'ws';
import { Doc, opKey, type Op } from '../shared/crdt.ts';
import type { ServerMsg } from '../shared/protocol.ts';

export async function call(base: string, method: string, path: string, body?: unknown, cookie = '', origin = base) {
  const r = await fetch(`${base}/api${path}`, { method, headers: { cookie, origin, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as any, cookie: r.headers.get('set-cookie')?.split(';')[0] ?? '' };
}
export async function until(check: () => boolean, what: string, ms = 5000) {
  for (const end = Date.now() + ms; !check();) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise((r) => setTimeout(r, 5)); }
}

/** A minimal client: the same document code the browser runs, without the interface. */
export class Client {
  doc = new Doc(); seq = 0; pending: Op[] = []; rejected: string[] = []; role = ''; ready = false; closed = 0;
  ws!: WebSocket; site: string; base: string; id: string; cookie: string;
  onOps?: (ops: [number, Op][]) => void;
  constructor(base: string, id: string, cookie: string, site: string) { this.base = base; this.id = id; this.cookie = cookie; this.site = site; }
  async open() {
    this.ready = false; this.closed = 0;
    this.ws = new WebSocket(`${this.base.replace('http', 'ws')}/ws/${this.id}`, { headers: { cookie: this.cookie, origin: this.base } });
    this.ws.on('error', () => {}); this.ws.on('close', (code) => { this.closed = code; });
    this.ws.on('open', () => this.send({ t: 'hello', site: this.site, since: this.seq }));
    this.ws.on('message', (raw) => {
      const m = JSON.parse(String(raw)) as ServerMsg;
      if (m.t === 'init') {
        if (m.snapshot) { this.doc = Doc.from(m.snapshot); this.pending.forEach((o) => this.doc.apply(o)); }
        this.role = m.role; this.take(m.ops); this.seq = m.seq; this.ready = true;
        if (this.pending.length) this.send({ t: 'ops', ops: this.pending });
      } else if (m.t === 'ops') { this.take(m.ops); this.onOps?.(m.ops); }
      else if (m.t === 'reject') this.rejected.push(m.reason);
    });
    await until(() => this.ready || !!this.closed, 'connect');
    return this;
  }
  take(ops: [number, Op][]) {
    for (const [seq, op] of ops) { this.doc.apply(op); this.seq = Math.max(this.seq, seq); this.pending = this.pending.filter((p) => opKey(p) !== opKey(op)); }
  }
  send(m: unknown) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m)); }
  edit(pos: number, del: number, text: string, send = true) {
    const ops = this.doc.edit(this.site, pos, del, text); this.pending.push(...ops);
    if (send) this.send({ t: 'ops', ops });
    return ops;
  }
  async drop() { this.ws.terminate(); await until(() => !!this.closed, 'drop'); }
}
