import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const app = createApp({
  dbPath: process.env.DB_PATH ?? here('../data/weave.db'), dist: here('../dist'),
  secure: process.env.NODE_ENV === 'production', trustProxy: process.env.TRUST_PROXY === '1',
  gemini: process.env.GEMINI_API_KEY?.trim() ? { key: process.env.GEMINI_API_KEY.trim(), model: process.env.GEMINI_MODEL || undefined } : undefined,
});
console.log(`Weave is running at http://localhost:${await app.listen(Number(process.env.PORT ?? 4100))}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void app.close().then(() => process.exit(0)));
