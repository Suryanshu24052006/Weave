import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { gzipSync } from 'node:zlib';
import { WebSocketServer, type WebSocket } from 'ws';
import { LIMITS } from '../shared/protocol.ts';
import { ACTIONS, Assist, type Gemini } from './assist.ts';
import { Store, type User } from './store.ts';
import { Sync } from './sync.ts';

export type Options = { dbPath: string; dist?: string; secure?: boolean; trustProxy?: boolean; authLimit?: number; gemini?: Gemini };
class Fail extends Error { status: number; constructor(status: number, message: string) { super(message); this.status = status; } }
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
};
const WELCOME = `Welcome to Weave.

Open this page in a second window and type in both. Every keystroke merges, and neither copy waits for the other.

Then try the hard case:
1. Press "Work offline" in one window.
2. Edit this same paragraph in both windows.
3. Go back online. Both windows settle on the same text, and nobody's words are lost.

Turn on "Show threads" to see who wrote what. Open "History" to replay the document from its first character.
`;

export function createApp(opt: Options) {
  const store = new Store(opt.dbPath), sync = new Sync(store), assist = opt.gemini && new Assist(opt.gemini);
  const hits = new Map<string, { n: number; until: number }>();

  const ip = (req: IncomingMessage) => {
    // Render sits behind Cloudflare, which sets its own header. Otherwise use the last hop: earlier ones can be forged.
    const fwd = opt.trustProxy ? String(req.headers['cf-connecting-ip'] ?? String(req.headers['x-forwarded-for'] ?? '').split(',').pop()).trim() : '';
    return fwd || req.socket.remoteAddress || '?';
  };
  const limit = (req: IncomingMessage, key = ip(req), max = opt.authLimit ?? 20) => {
    const now = Date.now();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.until < now) hits.delete(k);
    let h = hits.get(key);
    if (!h || h.until < now) hits.set(key, (h = { n: 0, until: now + 60_000 }));
    if (++h.n > max) throw new Fail(429, 'Too many requests. Try again in a minute.');
  };
  const token = (req: IncomingMessage) => /(?:^|;\s*)weave=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
  const cookie = (value: string, age: number) => `weave=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${opt.secure ? '; Secure' : ''}`;
  const sameOrigin = (req: IncomingMessage) => { try { return new URL(req.headers.origin ?? '').host === req.headers.host; } catch { return false; } };
  const text = (v: unknown, what: string, min: number, max: number) => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (s.length < min || s.length > max) throw new Fail(400, `${what} must be ${min} to ${max} characters.`);
    return s;
  };
  const body = async (req: IncomingMessage): Promise<any> => {
    const parts: Buffer[] = []; let size = 0;
    for await (const c of req) { size += c.length; if (size <= 16_384) parts.push(c); }
    if (size > 16_384) throw new Fail(413, 'Request is too large.');
    try { const v = JSON.parse(Buffer.concat(parts).toString() || '{}'); if (v && typeof v === 'object') return v; } catch { /* reported below */ }
    throw new Fail(400, 'Expected a JSON object.');
  };
  const signIn = (res: ServerResponse, user: User) => { res.setHeader('Set-Cookie', cookie(store.createSession(user.id), 14 * 86400)); return { user }; };

  async function api(req: IncomingMessage, res: ServerResponse, path: string[]): Promise<unknown> {
    const method = req.method ?? 'GET', [area, id, sub, arg] = path;
    if (area === 'health') return { ok: true, uptime: Math.round(process.uptime()), ...sync.stats() };
    if (method !== 'GET' && !sameOrigin(req)) throw new Fail(403, 'Cross-site request refused.');

    if (method === 'POST' && area === 'register') {
      limit(req); const b = await body(req);
      const name = text(b.name, 'Name', 1, 40), email = text(b.email, 'Email', 3, 200).toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email)) throw new Fail(400, 'Enter a valid email address.');
      if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 200) throw new Fail(400, 'Password must be 8 to 200 characters.');
      const user = await store.createUser(name, email, b.password);
      if (!user) throw new Fail(409, 'That email already has an account. Sign in instead.');
      return signIn(res, user);
    }
    if (method === 'POST' && area === 'login') {
      limit(req); const b = await body(req);
      const user = await store.checkPassword(String(b.email ?? '').trim().toLowerCase(), String(b.password ?? '').slice(0, 200));
      if (!user) throw new Fail(401, 'Email or password is wrong.');
      return signIn(res, user);
    }
    if (method === 'POST' && area === 'guest') {
      limit(req); const b = await body(req);
      const user = (await store.createUser(b.name ? text(b.name, 'Name', 1, 40) : `Guest ${Math.floor(1000 + Math.random() * 9000)}`, null))!;
      const doc = store.createDoc(user.id, 'Start here');
      store.append(doc, 1, user.id, { s: `${user.id}.welcome`, c: 1, i: [null, WELCOME] });
      return { ...signIn(res, user), doc };
    }

    const user = store.userFor(token(req));
    if (!user) throw new Fail(401, 'Sign in to continue.');
    limit(req, `user:${user.id}`, 600);
    if (area === 'me') return { user };
    if (area === 'logout' && method === 'POST') {
      const gone = token(req)!; store.endSession(gone);
      for (const ws of wss.clients) if (owner.get(ws)?.token === gone) ws.close(4001, 'signed out');
      res.setHeader('Set-Cookie', cookie('', 0)); return { ok: true };
    }
    if (area === 'join' && method === 'POST' && id) {
      const joined = store.acceptInvite(id, user.id);
      if (!joined) throw new Fail(404, 'This invite link is wrong or has expired.');
      if (joined.changed) sync.refresh(joined.doc, user.id);
      return { doc: joined.doc };
    }
    if (area !== 'docs') throw new Fail(404, 'Not found.');
    if (!id) {
      if (method === 'GET') return { docs: store.docsFor(user.id) };
      if (method === 'POST') return { id: store.createDoc(user.id, text((await body(req)).title ?? 'Untitled', 'Title', 1, 120)) };
      throw new Fail(405, 'Method not allowed.');
    }
    const role = store.role(id, user.id);
    // 404 rather than 403, so outsiders cannot learn which documents exist.
    if (!role) throw new Fail(404, 'Document not found.');
    const ownerOnly = () => { if (role !== 'owner') throw new Fail(403, 'Only the owner can do that.'); };
    if (!sub) {
      if (method === 'GET') return { ...store.docInfo(id), role, assist: !!assist };
      if (method === 'PATCH') { if (role === 'viewer') throw new Fail(403, 'Viewers cannot rename.'); store.rename(id, text((await body(req)).title, 'Title', 1, 120)); return { ok: true }; }
      if (method === 'DELETE') { ownerOnly(); store.deleteDoc(id); sync.drop(id); return { ok: true }; }
    }
    if (sub === 'history' && method === 'GET') {
      if (arg === undefined) return { history: store.history(id) };
      if (!/^\d{1,12}$/.test(arg)) throw new Fail(400, 'Version must be a number.');
      const v = store.load(id, Number(arg)); return { seq: v.seq, text: v.doc.text() };
    }
    if (sub === 'assist' && method === 'POST') {
      if (!assist) throw new Fail(404, 'The writing helper is not set up on this server.');
      if (role === 'viewer') throw new Fail(403, 'Viewers cannot use the writing helper.');
      const b = await body(req), action = String(b.action);
      if (!Object.hasOwn(ACTIONS, action)) throw new Fail(400, 'Unknown action.');
      if (typeof b.text !== 'string' || !b.text.trim() || b.text.length > LIMITS.assist) throw new Fail(400, `Text must be 1 to ${LIMITS.assist} characters.`);
      // Guest accounts are free to make, so the address is limited as well as the user.
      limit(req, `assist:${user.id}`, 8); limit(req, `assist:${ip(req)}`, 20);
      if (assist.full()) throw new Fail(429, 'The writing helper has reached its limit for today.');
      const out = await assist.ask(action, b.text);
      if (out === null) throw new Fail(502, 'Gemini did not answer. Try again in a moment.');
      return { text: out };
    }
    if (sub === 'invites' && method === 'POST') {
      ownerOnly(); const r = (await body(req)).role;
      if (r !== 'editor' && r !== 'viewer') throw new Fail(400, 'Role must be editor or viewer.');
      return { token: store.createInvite(id, r) };
    }
    if (sub === 'members' && arg && (method === 'PATCH' || method === 'DELETE')) {
      ownerOnly(); const r = method === 'DELETE' ? null : (await body(req)).role;
      if (r !== null && r !== 'editor' && r !== 'viewer') throw new Fail(400, 'Role must be editor or viewer.');
      if (!store.setRole(id, arg, r)) throw new Fail(404, 'That member cannot be changed.');
      sync.refresh(id, arg); return { ok: true };
    }
    throw new Fail(404, 'Not found.');
  }

  const files = new Map<string, { data: Buffer; gz: Buffer; type: string }>();
  async function page(req: IncomingMessage, res: ServerResponse, path: string) {
    if (!opt.dist) throw new Fail(404, 'Not found.');
    const root = normalize(opt.dist + sep); let file = normalize(join(root, path));
    if (!file.startsWith(root)) throw new Fail(403, 'Forbidden.');
    if (!extname(file)) file = join(root, 'index.html'); // routes belong to the client
    let f = files.get(file);
    if (!f) {
      const data = await readFile(file).catch(() => { throw new Fail(404, 'Not found.'); });
      files.set(file, (f = { data, gz: gzipSync(data), type: TYPES[extname(file)] ?? 'application/octet-stream' }));
    }
    const gz = /\bgzip\b/.test(String(req.headers['accept-encoding']));
    res.writeHead(200, { 'Content-Type': f.type, Vary: 'Accept-Encoding', 'Cache-Control': path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
    res.end(req.method === 'HEAD' ? undefined : gz ? f.gz : f.data);
  }

  const server = http.createServer(async (req, res) => {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    if (opt.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    try {
      let path: string;
      try { path = decodeURIComponent((req.url ?? '/').split('?')[0]); } catch { throw new Fail(400, 'Bad address.'); }
      if (!path.startsWith('/api/')) return await page(req, res, path);
      const out = await api(req, res, path.slice(5).split('/').filter(Boolean));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(out));
    } catch (e) {
      const status = e instanceof Fail ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong on our side.' : (e as Error).message }));
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.message });
  const alive = new WeakSet<WebSocket>(), owner = new WeakMap<WebSocket, { token: string; uid: string }>();
  server.on('upgrade', (req, socket, head) => {
    const no = (line: string) => { socket.write(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    // Browsers send cookies on cross-site sockets, so the origin has to be checked here too.
    if (!sameOrigin(req)) return no('403 Forbidden');
    const id = /^\/ws\/([\w-]+)$/.exec(req.url ?? '')?.[1], user = store.userFor(token(req)), role = id && user && store.role(id, user.id);
    if (!user) return no('401 Unauthorized');
    if (!role) return no('404 Not Found');
    let open = 0; for (const ws of wss.clients) if (owner.get(ws)?.uid === user.id) open++;
    if (open >= LIMITS.sockets) return no('429 Too Many Requests');
    wss.handleUpgrade(req, socket, head, (ws) => { alive.add(ws); owner.set(ws, { token: token(req)!, uid: user.id }); ws.on('pong', () => alive.add(ws)); sync.connect(ws, user, role, id!); });
  });
  const beat = setInterval(() => { for (const ws of wss.clients) { if (!alive.delete(ws)) ws.terminate(); else if (!store.userFor(owner.get(ws)?.token)) ws.close(4001, 'signed out'); else ws.ping(); } }, 30_000);
  beat.unref();

  return {
    server,
    listen: (port: number) => new Promise<number>((done) => server.listen(port, () => done((server.address() as { port: number }).port))),
    close: () => new Promise<void>((done) => {
      clearInterval(beat);
      for (const ws of wss.clients) ws.terminate();
      server.close(() => { store.close(); done(); }); server.closeAllConnections();
    }),
  };
}
