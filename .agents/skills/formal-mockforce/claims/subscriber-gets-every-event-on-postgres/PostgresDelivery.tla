-------------------------- MODULE PostgresDelivery --------------------------
\* One Pub/Sub Subscribe stream on one topic of one org, with PostgresStore. Producers write
\* change events to the same topic (emitCdcEvent). Each store call is a round trip to Postgres,
\* so a call, the query it runs and its reply are separate steps, and replies come back in any order.
\* An INSERT takes its replay id, and other connections see its row only when it commits.
\* The stream (EventStream in pubsub-grpc.ts) reads events from the store: a publish on the bus
\* only rings its bell. It does one thing at a time: a bell or a FetchRequest that comes during a
\* read waits on its chain.
\* Events are named 1, 2, 3 in the order their INSERTs are sent; rid[e] is the replay id it took.
EXTENDS Naturals, Sequences, FiniteSets
CONSTANTS MaxEvents, MaxResets, Batch, MaxAsks, After, Presets

Events == 1..MaxEvents
Min(a, b) == IF a < b THEN a ELSE b
Range(s) == {s[i] : i \in DOMAIN s}

VARIABLES
  nextId,      \* the next value of the BIGSERIAL behind mockforce_events.replay_id
  rid,         \* rid[e]: the replay id event e took, 0 before
  made,        \* how many INSERTs were sent
  open,        \* INSERTs that took their replay id and have not committed
  waiting,     \* INSERTs waiting for the org's advisory lock, in the order they asked
  log,         \* the org's committed rows in mockforce_events, in replay-id order
  unpublished, \* committed, but the reply has not reached the producer, so it has not called eventBus.publish
  resets,      \* how many times the org was reset
  phase,       \* the stream: "idle", "marking" (LATEST reads where to start), "opening" (EARLIEST or CUSTOM reads its history), "live"
  preset,      \* the replay preset of the first FetchRequest, "none" before it
  started,     \* the stream has its replay point: at the first FetchRequest, or for LATEST when its read runs
  owed,        \* events the stream owes the client: after the replay point, or in the store past it then
  read,        \* the store.listEvents in flight: "none", "sent", or "ran" (its SELECT ran)
  rows,        \* what that SELECT returned
  chain,       \* what waits behind it on the stream's chain: "read" for a bell, "ask" for a FetchRequest
  seen,        \* events the stream has read into its backlog
  lastQueued,  \* the stream's lastQueuedReplayId
  backlog,     \* the stream's backlog
  remaining,   \* the stream's remaining
  asks,        \* FetchRequests sent after the first
  writes       \* every FetchResponse written to the stream: [events, latest, pending]

producers == <<nextId, rid, made, open, waiting, log, unpublished>>
stream == <<phase, preset, read, rows, chain, seen, lastQueued, backlog, remaining, writes>>
vars == <<producers, resets, started, owed, asks, stream>>

RECURSIVE Flat(_)
Flat(ws) == IF ws = <<>> THEN <<>> ELSE Head(ws).events \o Flat(Tail(ws))
Delivered == Flat(writes)

Init ==
  /\ nextId = 1 /\ rid = [e \in Events |-> 0] /\ made = 0 /\ open = {} /\ waiting = <<>>
  /\ log = <<>> /\ unpublished = {} /\ resets = 0
  /\ phase = "idle" /\ preset = "none" /\ started = FALSE /\ owed = {}
  /\ read = "none" /\ rows = <<>> /\ chain = <<>> /\ seen = {} /\ lastQueued = 0
  /\ backlog = <<>> /\ remaining = 0 /\ asks = 0 /\ writes = <<>>

\* Producers -------------------------------------------------------------------
\* emitCdcEvent sends store.appendEvent's INSERT. It takes the org's advisory lock before its replay
\* id, and holds it until it commits, so an INSERT sent meanwhile waits and has no id yet.
Insert ==
  /\ made < MaxEvents
  /\ LET e == made + 1 IN
     /\ made' = e
     /\ IF open = {}
          THEN /\ open' = open \cup {e}
               /\ rid' = [rid EXCEPT ![e] = nextId]
               /\ nextId' = nextId + 1
               /\ waiting' = waiting
          ELSE /\ waiting' = Append(waiting, e)
               /\ UNCHANGED <<open, rid, nextId>>
  /\ UNCHANGED <<log, unpublished, resets, started, owed, asks, stream>>

\* An INSERT commits: other connections can read its row, and the next INSERT in line gets the lock
\* and takes its replay id.
Commit(e) ==
  /\ e \in open
  /\ log' = SelectSeq([x \in Events |-> x], LAMBDA x : x = e \/ x \in Range(log))
  /\ unpublished' = unpublished \cup {e}
  /\ owed' = IF started THEN owed \cup {e} ELSE owed
  /\ IF waiting = <<>>
       THEN open' = open \ {e} /\ UNCHANGED <<rid, nextId, waiting>>
       ELSE LET n == Head(waiting) IN
            /\ open' = (open \ {e}) \cup {n}
            /\ rid' = [rid EXCEPT ![n] = nextId]
            /\ nextId' = nextId + 1
            /\ waiting' = Tail(waiting)
  /\ UNCHANGED <<made, resets, started, asks, stream>>

\* The INSERT's reply reaches emitCdcEvent, which calls eventBus.publish. Replies from the pool's
\* connections arrive in any order. Once the bell is on, it sends a read, or puts one on the chain
\* behind the read in flight, unless one is waiting there already.
Publish(e) ==
  /\ e \in unpublished
  /\ unpublished' = unpublished \ {e}
  /\ IF phase = "idle" THEN UNCHANGED <<read, chain>>
     ELSE IF read = "none" THEN read' = "sent" /\ chain' = chain
     ELSE read' = read /\ chain' = IF "read" \in Range(chain) THEN chain ELSE Append(chain, "read")
  /\ UNCHANGED <<nextId, rid, made, open, waiting, log, resets, started, owed, asks, phase, preset, rows, seen, lastQueued, backlog, remaining, writes>>

\* POST /admin/orgs/:slug/reset: store.resetOrg deletes the org's rows. The sequence goes on.
\* Open streams are not told. The reset locks the org's row, which an open INSERT holds, so it
\* waits until none is open.
Reset ==
  /\ resets < MaxResets
  /\ open = {}
  /\ resets' = resets + 1
  /\ log' = <<>>
  /\ UNCHANGED <<nextId, rid, made, open, waiting, unpublished, started, owed, asks, stream>>

\* The stream ------------------------------------------------------------------
\* flush(): send as much of the backlog as the client asked for, in one FetchResponse.
Flush(st) ==
  IF st.rem <= 0 \/ st.bl = <<>> THEN st
  ELSE LET n == Min(st.rem, Len(st.bl)) IN
       [st EXCEPT !.bl = SubSeq(st.bl, n + 1, Len(st.bl)), !.rem = st.rem - n,
                  !.ws = Append(st.ws, [events |-> SubSeq(st.bl, 1, n), latest |-> rid[st.bl[n]], pending |-> st.rem - n])]

\* request(): add what a FetchRequest asks for, then flush().
Request(st) == Flush([st EXCEPT !.rem = st.rem + Batch])

\* Run what waits on the chain, up to the next read.
RECURSIVE Work(_)
Work(st) ==
  IF st.ch = <<>> THEN [st EXCEPT !.rd = "none"]
  ELSE IF Head(st.ch) = "read" THEN [st EXCEPT !.ch = Tail(st.ch), !.rd = "sent"]
  ELSE Work(Request([st EXCEPT !.ch = Tail(st.ch)]))

Set(st) ==
  /\ backlog' = st.bl /\ remaining' = st.rem /\ writes' = st.ws /\ chain' = st.ch /\ read' = st.rd

\* The first FetchRequest, once authenticate and schemaForTopic are done. The bell goes on and a read
\* is sent: for EARLIEST and CUSTOM the history, for LATEST every row, to find the newest replay id.
\* A client resumes (CUSTOM) only from a replay id it was given, so that row is in the table.
Listen(p) ==
  /\ phase = "idle"
  /\ p = "CUSTOM" => \E i \in DOMAIN log : rid[log[i]] = After
  /\ preset' = p
  /\ read' = "sent"
  /\ IF p = "LATEST"
       THEN /\ phase' = "marking"
            /\ UNCHANGED <<started, owed, lastQueued>>
       ELSE LET start == IF p = "CUSTOM" THEN After ELSE 0 IN
            /\ phase' = "opening"
            /\ started' = TRUE
            /\ owed' = {log[i] : i \in {j \in DOMAIN log : rid[log[j]] > start}}
            /\ lastQueued' = start
  /\ UNCHANGED <<producers, resets, asks, rows, chain, seen, backlog, remaining, writes>>

\* The SELECT of the read in flight runs: the committed rows after lastQueuedReplayId, or for LATEST's
\* first read every committed row. That moment is LATEST's replay point.
Read ==
  /\ read = "sent"
  /\ read' = "ran"
  /\ rows' = IF phase = "marking" THEN log ELSE SelectSeq(log, LAMBDA e : rid[e] > lastQueued)
  /\ started' = TRUE
  /\ UNCHANGED <<producers, resets, owed, asks, phase, preset, chain, seen, lastQueued, backlog, remaining, writes>>

\* Its reply reaches the stream. LATEST's first: start after the newest row. Every other: queue the
\* rows. The first read also ends the first FetchRequest, which asks for Batch events. Then flush(),
\* and run what waits on the chain.
ReadReply ==
  /\ read = "ran"
  /\ rows' = <<>>
  /\ phase' = "live"
  /\ LET st == [bl |-> IF phase = "marking" THEN backlog ELSE backlog \o rows,
                rem |-> remaining, ws |-> writes, ch |-> chain, rd |-> "none"]
     IN Set(Work(IF phase = "live" THEN Flush(st) ELSE Request(st)))
  /\ lastQueued' = IF rows = <<>> THEN lastQueued ELSE rid[rows[Len(rows)]]
  /\ seen' = IF phase = "marking" THEN seen ELSE seen \cup Range(rows)
  /\ UNCHANGED <<producers, resets, started, owed, asks, preset>>

\* A later FetchRequest asks for more events: at once, or behind the read in flight.
Ask ==
  /\ phase # "idle" /\ asks < MaxAsks
  /\ asks' = asks + 1
  /\ LET st == [bl |-> backlog, rem |-> remaining, ws |-> writes, ch |-> chain, rd |-> read]
     IN Set(IF read = "none" THEN Request(st) ELSE [st EXCEPT !.ch = Append(chain, "ask")])
  /\ UNCHANGED <<producers, resets, started, owed, phase, preset, rows, seen, lastQueued>>

Next ==
  \/ Insert
  \/ \E e \in Events : Commit(e)
  \/ \E e \in Events : Publish(e)
  \/ Reset
  \/ \E p \in Presets : Listen(p)
  \/ Read
  \/ ReadReply
  \/ Ask

Spec == Init /\ [][Next]_vars

\* What the subscriber is owed: the events after its replay point, except one whose row a reset
\* deleted before the stream read it, since the reset wiped the org.
Due == {e \in owed : e \in seen \/ e \in Range(log)}
\* Nothing is in flight: the stream is live, no read is out, every producer has published, nothing is queued.
CaughtUp == phase = "live" /\ read = "none" /\ open = {} /\ unpublished = {} /\ backlog = <<>>

\* Promises ----------------------------------------------------------------------
\* The subscriber never receives the same event twice.
NoDuplicates == \A i, j \in DOMAIN Delivered : i # j => Delivered[i] # Delivered[j]
\* The subscriber receives events in increasing replay-id order, so its saved replay id never goes back.
InOrder == \A i, j \in DOMAIN Delivered : i < j /\ Delivered[i] # Delivered[j] => rid[Delivered[i]] < rid[Delivered[j]]
\* Once the subscriber has caught up, it has received every event due to it.
NoneMissed == CaughtUp => Due \subseteq Range(Delivered)
=============================================================================
