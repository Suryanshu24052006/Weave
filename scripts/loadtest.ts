// Many people typing in ONE document, the worst case for fan-out. The server runs in its own process.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { opKey } from '../shared/crdt.ts';
import { Client, call, until } from '../test/helpers.ts';
const RATE = 4, SECONDS = 8, PORT = 4199, base = `http://localhost:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), 'weave-load-'));
const server = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.ts'], { env: { ...process.env, PORT: String(PORT), DB_PATH: join(dir, 'db'), NODE_ENV: 'test' }, stdio: ['ignore', 'pipe', 'inherit'] });
await new Promise<void>((ok) => server.stdout.once('data', () => ok()));
const pct = (a: number[], p: number) => a[Math.min(a.length - 1, Math.floor(a.length * p))]?.toFixed(1);
let failed = false;
try {
  const { cookie, body } = await call(base, 'POST', '/guest', {}); const uid = body.user.id;
  console.log(`${RATE} edits/s each for ${SECONDS}s, all in one document\n\npeople | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text`);
  for (const people of [10, 25, 50, 100]) {
    const id = (await call(base, 'POST', '/docs', { title: 'load' }, cookie)).body.id as string;
    const all = await Promise.all(Array.from({ length: people }, (_, k) => new Client(base, id, cookie, `${uid}.load${k}`).open()));
    const sent = new Map<string, number>(), lag: number[] = [];
    for (const c of all) c.onOps = (ops) => { const now = performance.now(); for (const [, op] of ops) lag.push(now - sent.get(opKey(op))!); };
    const began = performance.now(); let edits = 0;
    await Promise.all(all.map(async (c, k) => {
      await new Promise((r) => setTimeout(r, (k / people) * (1000 / RATE)));
      for (let n = 0; n < RATE * SECONDS; n++) {
        const ops = c.edit(Math.floor(Math.random() * (c.doc.length + 1)), 0, 'ab ', false);
        for (const op of ops) sent.set(opKey(op), performance.now()); c.send({ t: 'ops', ops }); edits++;
        await new Promise((r) => setTimeout(r, Math.max(0, began + (n + 1 + k / people) * (1000 / RATE) - performance.now())));
      }
    }));
    await until(() => all.every((c) => c.seq === edits && !c.pending.length), 'every edit to reach everyone', 30_000);
    const secs = (performance.now() - began) / 1000, same = all.every((c) => c.doc.text() === all[0].doc.text()); lag.sort((a, b) => a - b);
    const complete = same && lag.length === edits * people; failed ||= !complete;
    console.log(`${String(people).padStart(6)} | ${String(edits).padStart(11)} | ${Math.round(lag.length / secs).toLocaleString('en').padStart(12)} | ${pct(lag, .5)!.padStart(6)} | ${pct(lag, .95)!.padStart(6)} | ${pct(lag, .99)!.padStart(6)} | ${complete ? 'yes' : 'NO'}`);
    for (const c of all) c.ws.close();
  }
} finally { const gone = new Promise((r) => server.once('exit', r)); server.kill(); await gone; rmSync(dir, { recursive: true, force: true }); }
process.exit(failed ? 1 : 0);
