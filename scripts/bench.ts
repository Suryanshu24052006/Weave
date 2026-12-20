// How fast the CRDT itself is, with no network or disk. Run: npm run bench
import { Doc } from '../shared/crdt.ts';
const time = <T>(name: string, n: number, fn: () => T) => { const t = performance.now(); const r = fn(); const ms = performance.now() - t; console.log(`${name.padEnd(44)} ${ms.toFixed(0).padStart(6)} ms  ${Math.round(n / (ms / 1000)).toLocaleString('en').padStart(12)} /s`); return r; };
const N = 100_000;
const typed = new Doc();
const log = time(`type ${N} characters in order`, N, () => { const ops = []; for (let k = 0; k < N; k++) ops.push(...typed.edit('a', k, 0, 'x')); return ops; });
const rand = new Doc(); let seed = 7; const next = (m: number) => (seed = (seed * 48271) % 2147483647) % m;
const mixed = time(`${N} edits at random places, 1 in 5 a delete`, N, () => { const ops = []; for (let k = 0; k < N; k++) ops.push(...(k % 5 === 4 ? rand.edit('a', next(rand.length), 1, '') : rand.edit('a', next(rand.length + 1), 0, 'y'))); return ops; });
time('replay the in-order log on another replica', N, () => { const d = new Doc(); for (const o of log) d.apply(o); });
const copy = time('replay the random log on another replica', N, () => { const d = new Doc(); for (const o of mixed) d.apply(o); return d; });
if (copy.text() !== rand.text()) throw new Error('replicas differ');
const raw = JSON.stringify(rand.snapshot()); time('load the random document from a snapshot', rand.size, () => Doc.from(JSON.parse(raw)));
console.log(`snapshot: in-order ${(JSON.stringify(typed.snapshot()).length / 1024).toFixed(0)} KB against a ${(JSON.stringify(log).length / 1024).toFixed(0)} KB log; random ${(raw.length / 1024).toFixed(0)} KB against ${(JSON.stringify(mixed).length / 1024).toFixed(0)} KB`);
