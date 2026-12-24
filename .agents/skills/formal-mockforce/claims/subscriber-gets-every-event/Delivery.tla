------------------------------- MODULE Delivery -------------------------------
\* One Pub/Sub Subscribe stream on one topic of one org, records created through REST
\* (each emits a change event on the topic), and the admin reset, all on MemoryStore.
\* Events are named 1, 2, 3 in the order they are written; rid[e] is the replay id the
\* store gave event e. The stream is EventStream in pubsub-grpc.ts.
\*
\* MemoryStore answers every call without I/O, so the awaits in a request's chain return
\* before Node takes the next socket event: a write appends, rings the stream's bell and the
\* stream reads the new rows, in one step; the first FetchRequest turns the bell on, finds where
\* to start and reads the history, in one step.
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS MaxEvents, MaxResets, Batch, MaxAsks, After, Presets

Events == 1..MaxEvents
Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b
Range(s) == {s[i] : i \in DOMAIN s}

VARIABLES
  nextId,    \* MemoryStore's nextReplayId for the org
  rid,       \* rid[e]: the replay id event e was given, 0 before it is written
  made,      \* how many events have been written
  log,       \* the events the store holds for the org, in write order
  resets,    \* how many times the org was reset
  live,      \* the stream's bell is on and its history is read
  preset,    \* the replay preset of the first FetchRequest, "none" before it
  late,      \* events written after the stream went live
  history,   \* the events store.listEvents read for the stream's history
  lastQueued, \* the stream's lastQueuedReplayId
  backlog,   \* the stream's backlog
  lastSent,  \* the stream's lastSentReplayId
  remaining, \* the stream's remaining
  asks,      \* FetchRequests sent after the first
  writes     \* every FetchResponse written to the stream: [events, latest, pending]

vars == <<nextId, rid, made, log, resets, live, preset, late, history, lastQueued, backlog, lastSent, remaining, asks, writes>>

RECURSIVE Flat(_)
Flat(ws) == IF ws = <<>> THEN <<>> ELSE Head(ws).events \o Flat(Tail(ws))
Delivered == Flat(writes)

Init ==
  /\ nextId = 1 /\ rid = [e \in Events |-> 0] /\ made = 0 /\ log = <<>> /\ resets = 0
  /\ live = FALSE /\ preset = "none" /\ late = {} /\ history = <<>> /\ lastQueued = 0
  /\ backlog = <<>> /\ lastSent = 0 /\ remaining = 0 /\ asks = 0 /\ writes = <<>>

\* flush(): send as much of the backlog as the client asked for, in one FetchResponse.
Flush(bl, rem, ls, r) ==
  IF rem <= 0 \/ bl = <<>> THEN [bl |-> bl, rem |-> rem, ls |-> ls, ws |-> writes]
  ELSE LET n == Min(rem, Len(bl))
           batch == SubSeq(bl, 1, n)
           nls == Max(ls, r[batch[n]])
       IN [bl |-> SubSeq(bl, n + 1, Len(bl)), rem |-> rem - n, ls |-> nls,
           ws |-> Append(writes, [events |-> batch, latest |-> nls, pending |-> rem - n])]

SetFlushed(f) ==
  /\ backlog' = f.bl /\ remaining' = f.rem /\ lastSent' = f.ls /\ writes' = f.ws

\* A record is created: store.appendEvent gives the next replay id, then eventBus.publish rings
\* the stream's bell, and the stream reads the rows after lastQueuedReplayId and queues them.
Write ==
  /\ made < MaxEvents
  /\ LET e == made + 1
         r == [rid EXCEPT ![e] = nextId]
         l == Append(log, e)
         fresh == SelectSeq(l, LAMBDA x : r[x] > lastQueued)
     IN /\ made' = e
        /\ rid' = r
        /\ nextId' = nextId + 1
        /\ log' = l
        /\ late' = IF live THEN late \cup {e} ELSE late
        /\ IF ~live
             THEN UNCHANGED <<lastQueued, backlog, lastSent, remaining, writes>>
             ELSE /\ lastQueued' = IF fresh = <<>> THEN lastQueued ELSE r[fresh[Len(fresh)]]
                  /\ SetFlushed(Flush(backlog \o fresh, remaining, lastSent, r))
  /\ UNCHANGED <<resets, live, preset, history, asks>>

\* POST /admin/orgs/:slug/reset: store.resetOrg empties the org's events and keeps its
\* nextReplayId, so replay ids never go back. Open streams are not told.
Reset ==
  /\ resets < MaxResets
  /\ resets' = resets + 1
  /\ log' = <<>>
  /\ nextId' = nextId
  /\ UNCHANGED <<rid, made, live, preset, late, history, lastQueued, backlog, lastSent, remaining, asks, writes>>

\* The first FetchRequest: the stream turns the bell on, finds where to start (0, the CUSTOM replay
\* id, or LATEST's newest row), reads the rows after it, then flush(). For LATEST there are none.
\* A client resumes (CUSTOM) only from a replay id it was given, so that event is in the store.
Listen(p) ==
  /\ ~live
  /\ p = "CUSTOM" => \E i \in DOMAIN log : rid[log[i]] = After
  /\ live' = TRUE
  /\ preset' = p
  /\ LET start == IF p = "CUSTOM" THEN After ELSE IF p = "LATEST" /\ log # <<>> THEN rid[log[Len(log)]] ELSE 0
         read == SelectSeq(log, LAMBDA e : rid[e] > start)
         ls == IF p = "EARLIEST" THEN 0 ELSE start
     IN /\ history' = read
        /\ lastQueued' = IF read = <<>> THEN start ELSE rid[read[Len(read)]]
        /\ SetFlushed(Flush(read, remaining + Batch, ls, rid))
  /\ UNCHANGED <<nextId, rid, made, log, resets, late, asks>>

\* A later FetchRequest asks for more events. Then flush().
Ask ==
  /\ live /\ asks < MaxAsks
  /\ asks' = asks + 1
  /\ SetFlushed(Flush(backlog, remaining + Batch, lastSent, rid))
  /\ UNCHANGED <<nextId, rid, made, log, resets, live, preset, late, history, lastQueued>>

Next ==
  \/ Write
  \/ Reset
  \/ \E p \in Presets : Listen(p)
  \/ Ask

Spec == Init /\ [][Next]_vars

\* What the subscriber is owed: every event written after it went live, and, for EARLIEST
\* and CUSTOM, the history that was read for it.
Due == late \cup (IF preset \in {"EARLIEST", "CUSTOM"} THEN Range(history) ELSE {})
\* The stream is live and has sent everything it holds.
CaughtUp == live /\ backlog = <<>>

\* Promises ------------------------------------------------------------------------
\* The subscriber never receives the same event twice.
NoDuplicates == \A i, j \in DOMAIN Delivered : i # j => Delivered[i] # Delivered[j]
\* The subscriber receives events in increasing replay-id order, so its saved replay id never goes back.
InOrder == \A i, j \in DOMAIN Delivered : i < j /\ Delivered[i] # Delivered[j] => rid[Delivered[i]] < rid[Delivered[j]]
\* Once the subscriber has caught up, it has received every event due to it.
NoneMissed == CaughtUp => Due \subseteq Range(Delivered)
=============================================================================
