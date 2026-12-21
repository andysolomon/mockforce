-------------------------- MODULE PostgresDelivery --------------------------
\* One Pub/Sub Subscribe stream on one topic of one org, with PostgresStore. Producers write
\* change events to the same topic (emitCdcEvent). Each store call is a round trip to Postgres,
\* so a call, the query it runs and its reply are separate steps, and replies come back in any order.
\* The stream reads events from the store: a publish on the bus only rings its bell.
\* Events are named 1, 2, 3 in the order their INSERT runs; rid[e] is the replay id it took.
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS MaxEvents, MaxResets, Batch, MaxAsks, After, Presets

Events == 1..MaxEvents
Min(a, b) == IF a < b THEN a ELSE b
Max(a, b) == IF a > b THEN a ELSE b
Range(s) == {s[i] : i \in DOMAIN s}

VARIABLES
  nextId,      \* the next value of the BIGSERIAL behind mockforce_events.replay_id
  rid,         \* rid[e]: the replay id event e took, 0 before its INSERT ran
  made,        \* how many INSERTs have run
  log,         \* the org's rows in mockforce_events, in replay-id order
  unpublished, \* inserted, but the reply has not reached the producer, so it has not called eventBus.publish
  resets,      \* how many times the org was reset
  phase,       \* the stream: "idle", "marking" (LATEST reads where to start), "live" (the bell is on)
  preset,      \* the replay preset of the first FetchRequest, "none" before it
  started,     \* the stream has its replay point: at the first FetchRequest, or for LATEST when its read runs
  owed,        \* events the stream owes the client: after the replay point, or in the store past it then
  read,        \* the store.listEvents in flight: "none", "sent", or "ran" (its SELECT ran)
  rows,        \* what that SELECT returned
  again,       \* the handler's readAgain: a bell rang during the read
  seen,        \* events the stream has read into its backlog
  lastQueued,  \* the handler's lastQueuedReplayId
  backlog,     \* the handler's backlog
  lastSent,    \* the handler's lastSentReplayId
  remaining,   \* the handler's remainingRequested
  asks,        \* FetchRequests sent after the first
  writes       \* every FetchResponse written to the stream: [events, latest, pending]

vars == <<nextId, rid, made, log, unpublished, resets, phase, preset, started, owed, read, rows, again, seen, lastQueued, backlog, lastSent, remaining, asks, writes>>

RECURSIVE Flat(_)
Flat(ws) == IF ws = <<>> THEN <<>> ELSE Head(ws).events \o Flat(Tail(ws))
Delivered == Flat(writes)

Init ==
  /\ nextId = 1 /\ rid = [e \in Events |-> 0] /\ made = 0 /\ log = <<>>
  /\ unpublished = {} /\ resets = 0
  /\ phase = "idle" /\ preset = "none" /\ started = FALSE /\ owed = {}
  /\ read = "none" /\ rows = <<>> /\ again = FALSE /\ seen = {} /\ lastQueued = 0
  /\ backlog = <<>> /\ lastSent = 0 /\ remaining = 0 /\ asks = 0 /\ writes = <<>>

\* flush(): send as much of the backlog as the client asked for, in one FetchResponse.
Flush(bl, rem, ls) ==
  IF rem <= 0 \/ bl = <<>> THEN [bl |-> bl, rem |-> rem, ls |-> ls, ws |-> writes]
  ELSE LET n == Min(rem, Len(bl))
           batch == SubSeq(bl, 1, n)
           nls == Max(ls, rid[batch[n]])
       IN [bl |-> SubSeq(bl, n + 1, Len(bl)), rem |-> rem - n, ls |-> nls,
           ws |-> Append(writes, [events |-> batch, latest |-> nls, pending |-> rem - n])]

SetFlushed(f) ==
  /\ backlog' = f.bl /\ remaining' = f.rem /\ lastSent' = f.ls /\ writes' = f.ws

\* Producers -------------------------------------------------------------------
\* The INSERT ... RETURNING replay_id of store.appendEvent runs: the row takes the next replay id
\* and other connections can read it.
Insert ==
  /\ made < MaxEvents
  /\ LET e == made + 1 IN
     /\ made' = e
     /\ rid' = [rid EXCEPT ![e] = nextId]
     /\ nextId' = nextId + 1
     /\ log' = Append(log, e)
     /\ unpublished' = unpublished \cup {e}
     /\ owed' = IF started THEN owed \cup {e} ELSE owed
  /\ UNCHANGED <<resets, phase, preset, started, read, rows, again, seen, lastQueued, backlog, lastSent, remaining, asks, writes>>

\* The INSERT's reply reaches emitCdcEvent, which calls eventBus.publish. Replies from the pool's
\* connections arrive in any order. Once the bell is on, it starts a read, or asks for one more
\* after the read in flight.
Publish(e) ==
  /\ e \in unpublished
  /\ unpublished' = unpublished \ {e}
  /\ IF phase # "live" THEN UNCHANGED <<read, again>>
     ELSE IF read = "none" THEN read' = "sent" /\ again' = again
     ELSE again' = TRUE /\ read' = read
  /\ UNCHANGED <<nextId, rid, made, log, resets, phase, preset, started, owed, rows, seen, lastQueued, backlog, lastSent, remaining, asks, writes>>

\* POST /admin/orgs/:slug/reset: store.resetOrg deletes the org's rows. The sequence goes on.
\* Open streams are not told.
Reset ==
  /\ resets < MaxResets
  /\ resets' = resets + 1
  /\ log' = <<>>
  /\ UNCHANGED <<nextId, rid, made, unpublished, phase, preset, started, owed, read, rows, again, seen, lastQueued, backlog, lastSent, remaining, asks, writes>>

\* The stream ------------------------------------------------------------------
\* The first FetchRequest, once resolveOrgSlug and schemaForTopic are done. EARLIEST and CUSTOM
\* know where to start: the bell goes on and the first read is sent. LATEST sends a read to find
\* the newest replay id. A client resumes (CUSTOM) only from a replay id it was given, so that row is in the table.
Listen(p) ==
  /\ phase = "idle"
  /\ p = "CUSTOM" => \E i \in DOMAIN log : rid[log[i]] = After
  /\ preset' = p
  /\ remaining' = remaining + Batch
  /\ read' = "sent"
  /\ IF p = "LATEST"
       THEN /\ phase' = "marking"
            /\ UNCHANGED <<started, owed, lastQueued, lastSent>>
       ELSE LET start == IF p = "CUSTOM" THEN After ELSE 0 IN
            /\ phase' = "live"
            /\ started' = TRUE
            /\ owed' = {log[i] : i \in {j \in DOMAIN log : rid[log[j]] > start}}
            /\ lastQueued' = start
            /\ lastSent' = IF p = "CUSTOM" THEN After ELSE lastSent
  /\ UNCHANGED <<nextId, rid, made, log, unpublished, resets, rows, again, seen, backlog, asks, writes>>

\* The SELECT of the read in flight runs: the rows after lastQueuedReplayId, or for LATEST's
\* first read every row. That moment is LATEST's replay point.
Read ==
  /\ read = "sent"
  /\ read' = "ran"
  /\ rows' = IF phase = "marking" THEN log ELSE SelectSeq(log, LAMBDA e : rid[e] > lastQueued)
  /\ started' = TRUE
  /\ UNCHANGED <<nextId, rid, made, log, unpublished, resets, phase, preset, owed, again, seen, lastQueued, backlog, lastSent, remaining, asks, writes>>

\* Its reply reaches the handler. LATEST's first: start after the newest row, turn the bell on
\* and send the first read. Every other: queue the rows, flush(), and read again if a bell rang.
ReadReply ==
  /\ read = "ran"
  /\ rows' = <<>>
  /\ IF phase = "marking"
       THEN LET mark == IF rows = <<>> THEN 0 ELSE rid[rows[Len(rows)]] IN
            /\ phase' = "live"
            /\ lastQueued' = mark
            /\ lastSent' = mark
            /\ read' = "sent"
            /\ again' = FALSE
            /\ UNCHANGED <<seen, backlog, remaining, writes>>
       ELSE LET fresh == SelectSeq(rows, LAMBDA e : rid[e] > lastQueued) IN
            /\ lastQueued' = IF fresh = <<>> THEN lastQueued ELSE rid[fresh[Len(fresh)]]
            /\ seen' = seen \cup Range(fresh)
            /\ SetFlushed(Flush(backlog \o fresh, remaining, lastSent))
            /\ read' = IF again THEN "sent" ELSE "none"
            /\ again' = FALSE
            /\ UNCHANGED phase
  /\ UNCHANGED <<nextId, rid, made, log, unpublished, resets, preset, started, owed, asks>>

\* A later FetchRequest asks for more events. Then flush().
Ask ==
  /\ phase # "idle" /\ asks < MaxAsks
  /\ asks' = asks + 1
  /\ SetFlushed(Flush(backlog, remaining + Batch, lastSent))
  /\ UNCHANGED <<nextId, rid, made, log, unpublished, resets, phase, preset, started, owed, read, rows, again, seen, lastQueued>>

Next ==
  \/ Insert
  \/ \E e \in Events : Publish(e)
  \/ Reset
  \/ \E p \in Presets : Listen(p)
  \/ Read
  \/ ReadReply
  \/ Ask

Spec == Init /\ [][Next]_vars

\* What the subscriber is owed: the events after its replay point, except one whose row a reset
\* deleted before the stream read it, since the reset wiped the org.
Due == {e \in owed : e \in seen \/ \E i \in DOMAIN log : log[i] = e}
\* Nothing is in flight: the stream is live, no read is out, every producer has published, nothing is queued.
CaughtUp == phase = "live" /\ read = "none" /\ unpublished = {} /\ backlog = <<>>

\* Promises ----------------------------------------------------------------------
\* The subscriber never receives the same event twice.
NoDuplicates == \A i, j \in DOMAIN Delivered : i # j => Delivered[i] # Delivered[j]
\* The subscriber receives events in increasing replay-id order, so its saved replay id never goes back.
InOrder == \A i, j \in DOMAIN Delivered : i < j /\ Delivered[i] # Delivered[j] => rid[Delivered[i]] < rid[Delivered[j]]
\* Once the subscriber has caught up, it has received every event due to it.
NoneMissed == CaughtUp => Due \subseteq Range(Delivered)
=============================================================================
