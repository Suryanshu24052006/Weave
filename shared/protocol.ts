import type { Id, Op, Snapshot } from './crdt.ts';
export type Role = 'owner' | 'editor' | 'viewer';
export type Peer = { site: string; uid: string; name: string; a: Id | null; h: Id | null };
export type ClientMsg =
  | { t: 'hello'; site: string; since: number }
  | { t: 'ops'; ops: Op[] }
  | { t: 'cursor'; a: Id | null; h: Id | null };
export type ServerMsg =
  | { t: 'init'; role: Role; seq: number; snapshot?: Snapshot; ops: [number, Op][]; peers: Peer[] }
  | { t: 'ops'; ops: [number, Op][] }
  | { t: 'reject'; reason: string }
  | { t: 'cursors'; peers: Peer[] }
  | { t: 'leave'; site: string };
/** Operations per message, characters per insert, characters a document may ever hold, bytes per message, open connections per person. */
export const LIMITS = { batch: 200, insert: 20_000, assist: 4000, size: 500_000, message: 512 * 1024, sockets: 20 };
