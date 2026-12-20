// Many people typing in ONE document, the worst case for fan-out. The server runs in its own process and the
// people are split over several threads, so that the thing being measured is the server and not this script.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { opKey } from '../shared/crdt.ts';
import { LIMITS } from '../shared/protocol.ts';
import { Client, call, until } from '../test/helpers.ts';

const RATE = 4, SECONDS = 8, PORT = 4199, THREADS = 4, base = `http://localhost:${PORT}`;
type Guest = { cookie: string; uid: string };
/** One account may only open so many connections, so the people are spread over several. */
type Job = { id: string; guests: Guest[]; people: number; mine: number[] };
/** `sent` and each row of `got` hold a time for every edit, by its place in the document's order. Zero means never. */
type Result = { sent: Float64Array; got: Float64Array[]; texts: string[]; extra: number };
/** One clock for every thread. */
const now = () => Number(process.hrtime.bigint()) / 1e6;

async function type({ id, guests, people, mine }: Job): Promise<Result> {
  const edits = people * RATE * SECONDS, sent = new Float64Array(edits + 1), at = new Map<string, number>(); let extra = 0;
  const all = await Promise.all(mine.map((k) => { const g = guests[Math.floor(k / LIMITS.sockets)]; return new Client(base, id, g.cookie, `${g.uid}.load${k}`).open(); }));
  const got = all.map((c) => {
    const row = new Float64Array(edits + 1);
    c.onOps = (ops) => { const t = now(); for (const [seq, op] of ops) { if (row[seq]) extra++; row[seq] = t; if (op.s === c.site) sent[seq] = at.get(opKey(op))!; } };
    return row;
  });
  parentPort!.postMessage('ready');
  const began = await new Promise<number>((go) => parentPort!.once('message', go));
  await Promise.all(all.map(async (c, i) => {
    for (let n = 0; n < RATE * SECONDS; n++) {
      await new Promise((r) => setTimeout(r, Math.max(0, began + (n + mine[i] / people) * (1000 / RATE) - now())));
      const ops = c.edit(Math.floor(Math.random() * (c.doc.length + 1)), 0, 'ab ', false);
      for (const op of ops) at.set(opKey(op), now());
      c.send({ t: 'ops', ops });
    }
  }));
  await until(() => all.every((c) => c.seq === edits && !c.pending.length), 'every edit to reach everyone', 60_000);
  for (const c of all) c.ws.close();
  return { sent, got, texts: all.map((c) => c.doc.text()), extra };
}

async function run(people: number, guests: Guest[]) {
  const id = (await call(base, 'POST', '/docs', { title: 'load' }, guests[0].cookie)).body.id as string;
  const { token } = (await call(base, 'POST', `/docs/${id}/invites`, { role: 'editor' }, guests[0].cookie)).body;
  for (const g of guests.slice(1)) await call(base, 'POST', `/join/${token}`, {}, g.cookie);
  const workers = Array.from({ length: THREADS }, (_, t) => new Worker(new URL(import.meta.url), {
    workerData: { id, guests, people, mine: Array.from({ length: people }, (_, k) => k).filter((k) => k % THREADS === t) } satisfies Job,
  }));
  try {
    const next = <T>() => Promise.all(workers.map((w) => new Promise<T>((ok, no) => { w.once('message', ok); w.once('error', no); })));
    await next(); const done = next<Result>(), began = now() + 100;
    for (const w of workers) w.postMessage(began);
    const results = await done, edits = people * RATE * SECONDS, lag: number[] = [];
    let last = 0, missing = 0;
    for (let seq = 1; seq <= edits; seq++) {
      const sent = results.find((r) => r.sent[seq])?.sent[seq];
      for (const r of results) for (const row of r.got) if (sent && row[seq]) { lag.push(row[seq] - sent); last = Math.max(last, row[seq]); } else missing++;
    }
    lag.sort((a, b) => a - b);
    const ok = !missing && results.every((r) => !r.extra && r.texts.every((t) => t === results[0].texts[0]));
    const pct = (p: number) => lag[Math.min(lag.length - 1, Math.floor(lag.length * p))].toFixed(1).padStart(6);
    console.log(`${String(people).padStart(6)} | ${String(edits).padStart(11)} | ${Math.round(lag.length / ((last - began) / 1000)).toLocaleString('en').padStart(12)} | ${pct(.5)} | ${pct(.95)} | ${pct(.99)} | ${ok ? 'yes' : 'NO'}`);
    return ok;
  } finally { await Promise.all(workers.map((w) => w.terminate())); }
}

if (!isMainThread) parentPort!.postMessage(await type(workerData));
else {
  const dir = mkdtempSync(join(tmpdir(), 'weave-load-'));
  const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], { env: { ...process.env, PORT: String(PORT), DB_PATH: join(dir, 'db'), NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((ok) => server.stdout.once('data', () => ok()));
  let ok = true;
  try {
    const sizes = [10, 25, 50, 100], guests: Guest[] = [];
    while (guests.length * LIMITS.sockets < Math.max(...sizes)) { const g = await call(base, 'POST', '/guest', {}); guests.push({ cookie: g.cookie, uid: g.body.user.id }); }
    console.log(`${RATE} edits/s each for ${SECONDS}s, all in one document\n\npeople | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text`);
    for (const people of sizes) ok = (await run(people, guests)) && ok;
  } finally { const gone = new Promise((r) => server.once('exit', r)); server.kill(); await gone; rmSync(dir, { recursive: true, force: true }); }
  process.exit(ok ? 0 : 1);
}
