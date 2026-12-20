# Test results

Run on 20 December 2026: Node 22.19, Windows 11 laptop (Intel i5-13450HX). Server and simulated people shared the laptop.

## Tests: 51 of 51 pass

`npm test`. Start with `test/samples.test.ts`: short worked examples of merging.

- a lone edit goes out at once; edits close together share one message, in order
- a busy server whose timers run late still sends
- when sending is slow, batches grow instead of shrinking back to one edit each
- someone joining in the middle of a batch gets every edit exactly once
- a refusal comes after the confirmation of earlier edits
- confirming a resend never skips over edits still waiting to go out
- cursors are batched too, newest only, and after the text they point at
- losing access or closing the document cannot strand a batch
- a single replica behaves exactly like a string
- replicas converge when operations arrive shuffled, duplicated and late (500 random runs)
- two words typed at the same spot are never mixed together
- a snapshot restores the same document and keeps merging
- anchors follow the text when others edit before them
- diff finds the edit, using the caret when letters repeat
- restoring an old version leaves unchanged lines, and their authors, alone
- find treats symbols as plain text, and words are counted in any script
- replacing one emoji with another never leaves half a character behind
- restoring a long document still touches only the lines that changed
- a line format starts at the line holding the caret, even an empty first one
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
- a removed or demoted person cannot get back in with an old link
- signing out cuts off open documents, but only for that sign-in
- one person cannot open endless connections, or send huge cursors
- letters typed in a row travel as one operation
- undoing and redoing a very large delete still syncs
- undo keeps working back through a delete
- a crash between sending and saving loses nothing
- a refused edit is handed back, and the copy recovers
- each person sees the other's caret where it was put, and never their own
- signing out forgets this device's copies, and what is written afterwards is still kept
- replacing thousands of matches is quick, and one undo puts them back
- losing access while offline hands back the unsent text, and says which kind of loss it was
- undo pressed while viewing only does not use up the step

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

## Load: what was slow, and the fix

`npm run loadtest`: everyone types 4 edits a second into **one** document for 8 seconds. Nothing else ran on the laptop.

**Cause.** The server made one socket write per edit per person. That is 40,000 writes a second for 100 people, and on this laptop one write takes about 0.09 ms, so it ran out at about 11,000 a second. Measured at 50 and 100 people, the server was busy 100% of the time, about two thirds of it inside the operating system, and its timers did not run for 10 to 23 seconds at a stretch. Edits arrived faster than they left, so the queue only grew. The old load generator was one thread, and it was full at 100 people too.

**Fix.**

1. Edits close together in a busy room now share one message. A quiet room still sends at once.
2. The gap between batches grows with how long the last batch took to send. A first version had a fixed 10 ms gap and fell over again at 100 people (p95 50 s): sending took about as long as the gap, so every edit went out alone.
3. The load generator is split over four threads, with one clock.

**Cost.** Waiting for a batch adds delay in a medium-sized room: at 25 people the median went from about 3 ms to about 18 ms.

### After: five runs in a row on the released code

Every copy was identical in every run. The 100 people are spread over five accounts, because one account may hold at most 20 connections.

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    2.7 |    4.9 |   16.8 | yes
    25 |         800 |        2,495 |   18.8 |   49.8 |   63.7 | yes
    50 |        1600 |        9,973 |   33.0 |   66.9 |   97.1 | yes
   100 |        3200 |       39,703 |   60.9 |  113.6 |  157.2 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    2.8 |    4.5 |    9.5 | yes
    25 |         800 |        2,496 |   17.8 |   41.2 |   51.1 | yes
    50 |        1600 |        9,968 |   31.0 |   62.9 |   78.3 | yes
   100 |        3200 |       39,582 |   50.1 |   94.6 |  123.6 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    2.7 |    5.7 |   21.0 | yes
    25 |         800 |        2,492 |   18.5 |   49.6 |   56.4 | yes
    50 |        1600 |        9,900 |   31.3 |   65.3 |   80.7 | yes
   100 |        3200 |       39,747 |   57.6 |  103.1 |  126.3 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          400 |    2.8 |   15.5 |   18.2 | yes
    25 |         800 |        2,493 |   18.7 |   61.1 |  217.9 | yes
    50 |        1600 |        9,952 |   32.2 |   66.2 |   90.2 | yes
   100 |        3200 |       39,810 |   58.1 |  110.4 |  136.5 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          400 |    2.7 |    4.9 |   16.9 | yes
    25 |         800 |        2,488 |   17.9 |   48.5 |   55.4 | yes
    50 |        1600 |        9,944 |   32.1 |   65.8 |   86.0 | yes
   100 |        3200 |       39,657 |   53.5 |   97.3 |  121.2 | yes
```

### After: five earlier runs with the same batching

All 100 people used one account. Every copy was identical in every run.

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          400 |    2.8 |    5.5 |   17.8 | yes
    25 |         800 |        2,496 |   18.1 |   48.8 |   56.1 | yes
    50 |        1600 |        9,959 |   31.1 |   62.3 |   81.4 | yes
   100 |        3200 |       39,822 |   56.7 |  181.6 |  294.5 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    2.7 |    4.9 |   17.0 | yes
    25 |         800 |        2,487 |   18.7 |   50.2 |   57.1 | yes
    50 |        1600 |        9,977 |   28.5 |   57.3 |   71.2 | yes
   100 |        3200 |       39,672 |   53.2 |  104.0 |  140.5 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    3.1 |    5.5 |   36.5 | yes
    25 |         800 |        2,498 |   18.1 |   39.4 |   49.9 | yes
    50 |        1600 |        9,956 |   32.6 |   68.2 |   84.3 | yes
   100 |        3200 |       39,803 |   55.5 |  103.4 |  129.9 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    2.8 |    4.6 |   16.5 | yes
    25 |         800 |        2,495 |   18.8 |   50.2 |   62.3 | yes
    50 |        1600 |        9,938 |   31.6 |   54.4 |   75.9 | yes
   100 |        3200 |       39,556 |   51.6 |  100.6 |  133.7 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    2.7 |    4.8 |   18.1 | yes
    25 |         800 |        2,489 |   17.9 |   48.4 |   54.2 | yes
    50 |        1600 |        9,933 |   32.0 |   66.5 |   94.9 | yes
   100 |        3200 |       39,602 |   56.6 |  101.3 |  127.9 | yes
```

### Before: the old server with the same new generator, five runs, taken in turn with the ones above

Two of the five did not finish.

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    2.7 |    4.6 |    8.9 | yes
    25 |         800 |        2,502 |    3.4 |   29.4 |   41.6 | yes
    50 |        1600 |        4,471 | 4630.6 | 12504.8 | 13949.3 | yes
   100 |        3200 |        4,832 | 28990.4 | 59149.7 | 62279.2 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          400 |    2.7 |    4.7 |    6.8 | yes
    25 |         800 |        2,499 |    3.0 |   12.5 |   17.7 | yes
    50 |        1600 |        4,577 | 4817.5 | 11622.4 | 13040.0 | yes
   100 | gave up: not every edit had reached everyone 60 s after the typing stopped
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          400 |    2.7 |    4.7 |    7.5 | yes
    25 |         800 |        2,500 |    3.0 |   11.2 |   14.9 | yes
    50 |        1600 |        4,306 | 4551.9 | 11484.3 | 12244.3 | yes
   100 | gave up: not every edit had reached everyone 60 s after the typing stopped
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          400 |    2.7 |    4.3 |    6.9 | yes
    25 |         800 |        2,502 |    3.3 |   21.7 |   33.9 | yes
    50 |        1600 |        4,377 | 3989.1 | 11975.7 | 13146.5 | yes
   100 |        3200 |        4,981 | 29083.5 | 57281.6 | 60070.6 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          401 |    2.7 |    4.3 |    6.2 | yes
    25 |         800 |        2,500 |    2.9 |   11.9 |   17.6 | yes
    50 |        1600 |        4,245 | 4417.8 | 11584.8 | 12363.7 | yes
   100 |        3200 |        4,785 | 28940.2 | 59445.0 | 62461.8 | yes
```

### Before: the old server with the old one-thread generator, five runs

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          389 |    2.5 |    4.8 |    7.1 | yes
    25 |         800 |        2,423 |    2.9 |    9.9 |   15.1 | yes
    50 |        1600 |        5,971 | 3246.8 | 7041.4 | 8282.3 | yes
   100 |        3200 |       10,998 | 10879.0 | 23232.5 | 24879.7 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          389 |    2.5 |    4.7 |    6.6 | yes
    25 |         800 |        2,425 |    2.9 |   11.0 |   18.0 | yes
    50 |        1600 |        5,928 | 3013.1 | 8302.5 | 9009.6 | yes
   100 |        3200 |       10,985 | 11235.4 | 23317.0 | 24970.5 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          389 |    2.5 |    4.7 |    7.9 | yes
    25 |         800 |        2,423 |    2.9 |    8.2 |   11.9 | yes
    50 |        1600 |        6,427 | 2934.5 | 6109.7 | 6895.1 | yes
   100 |        3200 |       10,664 | 11655.1 | 24849.6 | 26713.0 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          388 |    2.6 |    4.7 |    6.8 | yes
    25 |         800 |        2,423 |    3.1 |    9.6 |   22.9 | yes
    50 |        1600 |        5,610 | 3614.8 | 8030.3 | 9343.8 | yes
   100 |        3200 |       10,779 | 12317.3 | 24278.9 | 26337.2 | yes
```

```
people | edits saved | deliveries/s | p50 ms | p95 ms | p99 ms | same text
    10 |         320 |          389 |    2.5 |    4.9 |    6.8 | yes
    25 |         800 |        2,426 |    3.1 |    9.2 |   13.3 | yes
    50 |        1600 |        6,117 | 2002.1 | 6443.2 | 7180.2 | yes
   100 |        3200 |       10,410 | 12145.4 | 25193.6 | 27123.5 | yes
```

### Earlier the same day: the first four runs that showed the problem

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
