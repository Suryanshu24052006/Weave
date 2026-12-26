# Weave

[![CI](https://github.com/Suryanshu24052006/Weave/actions/workflows/ci.yml/badge.svg)](https://github.com/Suryanshu24052006/Weave/actions/workflows/ci.yml)

**A collaborative editor that keeps working offline, built on a CRDT written from scratch.**

**[Open the live site](https://weave-majb.onrender.com)**. It sleeps when nobody is using it, so the first visit can take about a minute.

Several people can edit one document at once. Anyone can lose their connection, reload, keep typing, and merge back later with no conflict to resolve.

![Landing page with a live merge demo](docs/landing.png)

![Three people's threads in one document](docs/editor.png)

| | |
|---|---|
| **Status** | Version 1.0, complete and deployed. 51 tests pass on every push |
| **Stack** | TypeScript, React, Node.js, WebSockets, SQLite, IndexedDB |
| **Runtime dependencies** | `react`, `react-dom`, `ws`. No CRDT or editor library |
| **Correctness** | 500 random runs of four replicas with shuffled, duplicated and delayed operations all converge. 51 tests in total |
| **Load** | 100 people typing in one document: 39,500 deliveries/s, p95 under 200 ms in ten runs out of ten, every copy identical (local test). [All runs, good and bad](TEST-RESULTS.md) |

## Try it

Needs Node.js 22.18 or newer.

```bash
git clone https://github.com/Suryanshu24052006/Weave.git && cd Weave
npm install
npm run dev        # http://localhost:4100
```

Press **Try it without an account**, then open the same address in a second window. Press **Work offline** in one, edit the same line in both, and go back online.

## What it does

- **A live demo on the landing page**: two real copies you can disconnect, edit and merge.
- **Live editing** with named carets that stay attached to the text, not to an index.
- **Offline work** stored in IndexedDB. A service worker keeps the app itself, so documents you have opened before open and stay editable with no connection.
- **Threads** show who wrote what. Text that returns through undo is credited to whoever brought it back.
- **Everyday tools**: templates, Markdown formatting and preview, focus mode, dark theme, find and replace, word count, opening text files, and download as `.txt` or `.md`.
- **Writing helper** (optional, uses Google Gemini): fix grammar, shorten, continue, summarise, or list to-dos. You see the suggestion first. Accepting it is an ordinary edit, so it merges and undoes like typing.
- **History** replays the document at any edit, and can restore it. Lines that did not change keep their authors.
- **Undo** reverses only your own edits, even after others have typed inside them.
- **Accounts and sharing** with owner, editor and viewer roles, invite links, and immediate removal, which also turns off old links.

| Templates | Dark theme |
|---|---|
| ![Documents page with templates](docs/home.png) | ![Markdown preview in the dark theme](docs/dark.png) |

![Find and replace](docs/find.png)

![Writing helper showing a suggestion before it is accepted](docs/helper.png)

| History | Mobile |
|---|---|
| ![History slider](docs/history.png) | <img src="docs/mobile.png" width="260" alt="Editor on a phone"> |

## How it works

[![Animated 3D diagram of how Weave works](docs/how-it-works-3d.webp)](https://suryanshu24052006.github.io/Suryanshu24052006/#weave)

<sub>Click the diagram to rotate it in 3D.</sub>

```mermaid
flowchart LR
  subgraph Browser
    UI[React editor] --> S[Session<br/>outbox, undo, reconnect]
    S <--> C1[CRDT replica]
    S <--> I[(IndexedDB)]
  end
  subgraph Server
    H[HTTP API<br/>accounts, sharing, history] --> D[(SQLite)]
    R[Room<br/>validate, order, broadcast] --> D
    R <--> C2[CRDT replica]
  end
  S <-->|WebSocket: operations| R
  UI --> H
```

The same [`shared/crdt.ts`](shared/crdt.ts) runs on both sides.

### The merge

Every character gets a permanent id: a Lamport counter plus the id of the tab that typed it. An insert says "after character X", never "at position 12", so it means the same thing on every copy. Deleting leaves a tombstone, so later inserts can still find their neighbour.

An id is always greater than the id it was inserted after. When two people type at the same spot, a new character skips any that follow with a greater id. That rule gives the same order however the operations arrive.

### Losing the connection

```mermaid
sequenceDiagram
  participant A as Ann (offline)
  participant S as Server
  participant B as Bob
  A->>A: edit locally, save to IndexedDB
  B->>S: ops
  S->>S: validate, append to log
  S->>B: confirmed, seq 41
  A->>S: hello, I have seq 40
  S->>A: op 41
  A->>S: ops from the outbox
  S->>A: confirmed, seq 42
  S->>B: op 42
```

If a confirmation is lost, the client sends again. The server recognises the operation by its id and never stores it twice.

If the server refuses an edit, for example because the author was made a viewer while offline, the copy resets to the server's version and the unsent text is offered for copying.

### The hardest bug

Edits are sent after 40 ms but saved to the device after 400 ms. If the tab crashed in between, it came back from an older copy with the same site id and an old counter. The next character typed reused an id the server already had, the server took it for a resend, and **the new text vanished without an error**.

The fix has two halves. Each load now writes under a new site id, so ids are never reused. The server also compares a resend with what it stored, and refuses it if the text differs. The test is "a crash between sending and saving loses nothing" in [`test/session.test.ts`](test/session.test.ts).

### Decisions and trade-offs

| Decision | Why | Cost |
|---|---|---|
| CRDT, not operational transformation | Merging needs no central transform step, so offline edits are ordinary edits | Each character carries an id, and tombstones are kept |
| Chunks of 512 to 1,024 characters | Finding a position skips whole chunks | Still linear in the number of chunks. A balanced tree would scale further |
| Edits in a busy room are sent in batches | One socket write per edit per person overwhelmed the server at 50 people | Up to a few tens of milliseconds of extra delay in a busy room, none in a quiet one |
| Append-only log, with a snapshot each time the log outgrows the last one | Recovery and history use the same data, and snapshots cannot outpace edits | Storage grows with every edit ever made |
| One server process | Each document has a single order, with no coordination | To scale out, documents must be routed to processes by id |
| Plain text | Keeps the merge easy to verify | No rich formatting |

### Known limits

- A document can hold 500,000 characters over its whole life, **deleted ones included**. After that it accepts no new text. Fixing this needs a way to drop old tombstones safely.
- Two people who each type *backwards* at the same spot, always inserting in front of their last letter, can get their letters mixed. Normal typing does not do this.
- Guest accounts and their documents are never cleaned up.
- Registering with an address that already has an account says so, which reveals that the account exists.
- The interface has no automated browser tests.

### Security

- Passwords use scrypt. Session and invite tokens are stored only as hashes.
- Cookies are `HttpOnly` and `SameSite=Strict`. The origin is checked on writes and on WebSocket upgrades.
- The server checks every operation: shape, size, authorship, and that it refers to real text. Nobody can write as someone else.
- Sign-in attempts, API requests and socket messages are rate limited, one person can hold at most 20 connections, and slow readers are disconnected.
- Signing out closes that sign-in's open documents on the server.

## Measurements

Windows 11 laptop, Node 22.19. The load generator and the server share the machine, so there is no real network latency in these numbers.

`npm run loadtest`: everyone types 4 edits per second into **one** document for 8 seconds.

| People | Edits saved | Deliveries/s | p50 | p95 | p99 | Same text |
|---:|---:|---:|---:|---:|---:|:---:|
| 10 | 320 | 400 | 2.8 ms | 15.5 ms | 21.0 ms | yes |
| 25 | 800 | 2,488 | 18.8 ms | 61.1 ms | 217.9 ms | yes |
| 50 | 1,600 | 9,900 | 33.0 ms | 66.9 ms | 97.1 ms | yes |
| 100 | 3,200 | 39,582 | 60.9 ms | 113.6 ms | 157.2 ms | yes |

Each cell is the **worst** of five runs in a row. Before the server batched its messages, 100 people pushed the delay to a minute. The cause, the fix and every run are in [TEST-RESULTS.md](TEST-RESULTS.md).

`npm run bench`: the CRDT alone.

| Work | Time |
|---|---:|
| 100,000 characters typed in order | 237 ms |
| 100,000 edits at random places | 543 ms |
| Replay those random edits on another replica | 61 ms |
| Load that document from a snapshot | 40 ms |

## Tests

```bash
npm test           # 51 tests
npm run typecheck
```

They cover convergence, batching, offline merging, lost confirmations, forged operations, permissions, restart recovery, history and rate limits. `test/session.test.ts` runs the browser's own sync code against a real server, including crashes, undo, signing out and refused edits. The visual interface was checked in a real browser but has no automated tests yet.

## Code map

| Path | What is there |
|---|---|
| `shared/crdt.ts` | The CRDT: insert, delete, merge, snapshot, anchors |
| `server/sync.ts` | Rooms, validation, ordering, broadcast |
| `server/store.ts` | SQLite: log, snapshots, accounts, sharing |
| `client/src/session.ts` | Offline outbox, reconnect, undo |
| `client/src/editor.tsx` | Editor, carets, history, sharing |
| `server/assist.ts` | The Gemini writing helper and its daily cap |
| `client/src/demo.tsx` | The live merge demo on the landing page |

## Deploy

To turn on the writing helper, set `GEMINI_API_KEY` on the server. The key is never sent to the browser. Requests are limited per person, per address and per day, and the editor says that the text goes to Google. `GEMINI_MODEL` picks a different model.

`render.yaml` is a Render blueprint. Free instances have no permanent disk, so accounts and documents there are cleared on every restart or deploy. To keep them, attach a disk and point `DB_PATH` at it.

## License

[MIT](LICENSE)
