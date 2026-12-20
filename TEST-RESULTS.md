# Test results

Run on 20 December 2026: Node 22.19, Windows 11 laptop (Intel i5-13450HX). Server and simulated people shared the laptop.

## Tests: 32 of 32 pass

`npm test`. Start with `test/samples.test.ts`: short worked examples of merging.

- a single replica behaves exactly like a string
- replicas converge when operations arrive shuffled, duplicated and late (500 random runs)
- text typed at the same spot by two people is never interleaved
- a snapshot restores the same document and keeps merging
- anchors follow the text when others edit before them
- diff finds the edit, using the caret when letters repeat
- restoring an old version leaves unchanged lines, and their authors, alone
- find treats symbols as plain text, and words are counted in any script
- sample: two people edit different words while apart
- sample: one person deletes a sentence while another adds to it
- sample: the same edit arriving twice counts once
- sample: both delete the same word
- sample: emoji and Hindi text survive a merge
- sample: restoring old text touches only the line that changed
- sample: find and word count
- accounts: register, sign in, sign out, and reject bad input
- requests from another site are refused
- permissions: strangers see nothing, only the owner shares or deletes
- two people editing at once end up with the same text
- offline edits on both sides merge on reconnect, and resending changes nothing
- viewers can read but not write, and removal takes effect at once
- forged and malformed operations are refused
- everything survives a restart, and history replays any version
- sign-in attempts are rate limited
- one person cannot flood the API
- a small message cannot order a huge amount of work, or reuse an id for new text
- writing helper: hidden without a key, editors only, and the key never leaves the server
- letters typed in a row travel as one operation
- undoing and redoing a very large delete still syncs
- undo keeps working back through a delete
- a crash between sending and saving loses nothing
- a refused edit is handed back, and the copy recovers

## Document speed

`npm run bench`

```
type 100000 characters in order                 258 ms       387,892 /s
100000 edits at random places, 1 in 5 a delete    538 ms       185,822 /s
replay the in-order log on another replica       64 ms     1,572,263 /s
replay the random log on another replica         61 ms     1,640,740 /s
load the random document from a snapshot         43 ms     1,880,548 /s
snapshot: in-order 98 KB against a 4080 KB log; random 1046 KB against 4023 KB
```

## Load: four runs in a row

`npm run loadtest`. Every copy ended identical in every run. Up to 25 people, speed was steady. **At 50 and 100 people it was not: in two of four runs each, the delay grew to seconds.** The cause is not known yet. It may be the server, or the laptop running both sides.

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          389 |    2.0 |    3.2 |    5.3 | yes
    25 |         800 |        2,427 |    2.2 |    4.2 |    6.1 | yes
    50 |        1600 |        9,688 |    1.8 |    5.9 |   20.7 | yes
   100 |        3200 |       17,020 |   50.5 | 10495.5 | 11569.0 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          388 |    2.6 |    4.8 |    7.6 | yes
    25 |         800 |        2,427 |    3.9 |   10.0 |   15.2 | yes
    50 |        1600 |        9,143 | 1047.4 | 3306.7 | 4185.1 | yes
   100 |        3200 |       38,761 |    9.6 |   46.1 |   64.7 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          389 |    2.4 |    4.4 |    8.7 | yes
    25 |         800 |        2,425 |    3.0 |    9.0 |   14.2 | yes
    50 |        1600 |        8,420 |  391.2 | 1942.3 | 2350.2 | yes
   100 |        3200 |       11,402 | 10650.6 | 21000.3 | 21998.1 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          389 |    2.1 |    3.0 |    4.3 | yes
    25 |         800 |        2,424 |    2.3 |    4.2 |   10.7 | yes
    50 |        1600 |        9,696 |    3.8 |   10.3 |   28.6 | yes
   100 |        3200 |       38,784 |    8.4 |   45.8 |   67.9 | yes
```
