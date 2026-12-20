// -*- mode: Bluespec; -*-
//
// Plugin-to-service sync for Cukup: outbox -> ingest -> aggregation.
//
// What each part mirrors in the code:
//   - Plugin outbox            plugin/store.ts   (#record, pendingEvents, applyDeliveryResults,
//                                                pendingThreadSessions, markThreadSessionsLinked)
//   - Sync cycle               plugin/sync.ts    (SyncEngine.#runCycle)
//   - Service ingest           service/store.ts  (ingest, linkThreadSessions)
//   - Batch endpoint           service/app.ts    (/v1/events:batch: one transaction per event,
//                                                no batch atomicity)
//   - Aggregation              service/aggregation.ts (buildSessionIntervals: a session counts from
//                                                its first start; it is closed by a later end)
//
// See formal/README.md for what is abstracted away and how to run the checks.
module cukupSync {
  // ------------------------------------------------------------------
  // Parameters
  // ------------------------------------------------------------------

  const INSTALLS: Set[str]     // installations (one plugin state.sqlite and source instance each)
  const PROCS: Set[int]        // Amp processes that share one installation's state.sqlite
  const MAX_EVENTS: int        // events each installation records
  const BATCH: int             // OUTBOX_BATCH_SIZE (50 in plugin/sync.ts)
  const SKEW: bool             // allow future-dated evidence (service rejects it as clock_skew)
  const PLUGIN_RESTORE: bool   // fault: plugin state.sqlite goes back to an older copy
  const SERVICE_RESTORE: bool  // fault: service database goes back to an older backup

  // ------------------------------------------------------------------
  // Types
  // ------------------------------------------------------------------

  type Kind = Start | End

  // OutboxEvent / WorkEvent. Attribution (schema version, project slug) is pinned per session by
  // turn_sessions, so it cannot differ between a start and its end and is left out.
  type Event = {
    id: int,         // event_id (uuidv7, fresh per record)
    inst: str,       // source_instance_id
    seq: int,        // source_sequence
    session: int,    // session_id
    kind: Kind,
    skewed: bool,    // occurred_at is more than MAX_CLOCK_SKEW_MS ahead of the service clock
  }

  // outbox.delivery_state; the rejected state is split by reason so the checks can tell them apart.
  type DeliveryState = Pending | Conflict | RejectedOrder | RejectedSkew

  // IngestOutcome as mapped by batchResult in service/protocol.ts.
  type Outcome = Accepted | Duplicate | Conflicted | RejectOrder | RejectSkew

  type Entry = { ev: Event, st: DeliveryState }

  // Durable plugin state (one state.sqlite).
  type Plugin = {
    nextSeq: int,            // settings.next-source-sequence
    local: Set[Event],       // events + legacy_migrations
    outbox: int -> Entry,    // outbox, keyed by event_id
    open: Set[int],          // sessions with a start and no end yet
    linked: Set[int],        // thread_session_links
  }

  type Result = { id: int, outcome: Outcome }

  // An HTTP request in flight. cursor = how many events the service has already committed.
  type Request = { reqId: int, inst: str, proc: int, batch: List[Event], cursor: int, results: List[Result] }
  type Response = { reqId: int, inst: str, proc: int, results: List[Result] }

  // What aggregation keeps of a session: it counts, and it is closed or runs to the crash cap.
  type Counted = { inst: str, session: int, closed: bool }

  type Net = {
    requests: Set[Request],
    responses: Set[Response],
    inflight: (str, int) -> int,   // request a process is awaiting; 0 = none
    nextReq: int,
  }

  type Service = { events: Set[Event], snapshot: Set[Event], rev: int }

  type Caches = { summary: str -> Set[Counted], rev: str -> int }  // rev -1 = nothing cached

  type Ghost = {
    recorded: Set[Event],   // every event ever recorded, never rolled back
    nextEventId: int,
    nextSession: int,
    linkFailures: int,      // /v1/thread-sessions:batch answered 409 session_link_conflict
  }

  type Step = { name: str, inst: str, proc: int }

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------

  var plugins: str -> Plugin
  var snapshots: str -> Plugin
  var net: Net
  var svc: Service
  var caches: Caches
  var ghost: Ghost
  var lastStep: Step

  // ------------------------------------------------------------------
  // Pure functions that mirror the code
  // ------------------------------------------------------------------

  pure val emptyPlugin: Plugin = { nextSeq: 1, local: Set(), outbox: Map(), open: Set(), linked: Set() }

  pure def without(m: int -> Entry, k: int): int -> Entry =
    m.keys().exclude(Set(k)).mapBy(x => m.get(x))

  // pendingEvents(limit): pending rows ORDER BY source_sequence LIMIT n.
  pure def pendingBatch(p: Plugin, n: int): List[Event] =
    range(1, MAX_EVENTS + 1).foldl(List(), (acc, s) =>
      p.outbox.keys()
        .filter(k => p.outbox.get(k).st == Pending and p.outbox.get(k).ev.seq == s)
        .fold(acc, (a, k) => if (a.length() < n) a.append(p.outbox.get(k).ev) else a))

  pure def latestSeq(store: Set[Event], inst: str): int =
    store.filter(x => x.inst == inst).fold(0, (m, x) => if (x.seq > m) x.seq else m)

  // WorkHoursServiceStore.ingest, in the same order of checks. Source ownership and the executor
  // profile check are left out: the model has one bearer token per installation, bound up front.
  pure def ingest(store: Set[Event], e: Event): { store: Set[Event], outcome: Outcome } =
    val byId = store.filter(x => x.id == e.id)
    val bySeq = store.filter(x => x.inst == e.inst and x.seq == e.seq)
    if (byId != Set())
      { store: store, outcome: if (byId.contains(e)) Duplicate else Conflicted }
    else if (bySeq != Set())
      { store: store, outcome: if (bySeq.contains(e)) Duplicate else Conflicted }
    else if (e.seq < latestSeq(store, e.inst))
      { store: store, outcome: RejectOrder }
    else if (e.skewed)
      { store: store, outcome: RejectSkew }
    else
      { store: store.union(Set(e)), outcome: Accepted }

  pure def markIfPending(p: Plugin, id: int, st: DeliveryState): Plugin =
    if (p.outbox.get(id).st == Pending)
      { ...p, outbox: p.outbox.set(id, { ...p.outbox.get(id), st: st }) }
    else p

  // applyDeliveryResults: accepted/duplicate delete the row whatever its state; the others mark a
  // pending row.
  pure def applyResults(p: Plugin, results: List[Result]): Plugin =
    results.foldl(p, (q, r) =>
      if (not(q.outbox.keys().contains(r.id))) q
      else match r.outcome {
        | Accepted => { ...q, outbox: without(q.outbox, r.id) }
        | Duplicate => { ...q, outbox: without(q.outbox, r.id) }
        | Conflicted => markIfPending(q, r.id, Conflict)
        | RejectOrder => markIfPending(q, r.id, RejectedOrder)
        | RejectSkew => markIfPending(q, r.id, RejectedSkew)
      })

  // buildSessionIntervals, reduced to which sessions count and whether each is closed.
  pure def summarize(store: Set[Event]): Set[Counted] =
    store.filter(e => e.kind == Start).map(s => {
      inst: s.inst,
      session: s.session,
      closed: store.exists(e => e.kind == End and e.inst == s.inst and e.session == s.session and e.seq > s.seq),
    })

  // pendingThreadSessions: starts whose outbox row is gone and that are not linked yet.
  pure def linkable(p: Plugin): Set[Event] =
    p.local.filter(e => e.kind == Start and not(p.outbox.keys().contains(e.id)) and not(p.linked.contains(e.session)))

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------

  action init = all {
    plugins' = INSTALLS.mapBy(_ => emptyPlugin),
    snapshots' = INSTALLS.mapBy(_ => emptyPlugin),
    net' = { requests: Set(), responses: Set(), inflight: tuples(INSTALLS, PROCS).mapBy(_ => 0), nextReq: 1 },
    svc' = { events: Set(), snapshot: Set(), rev: 0 },
    caches' = { summary: INSTALLS.mapBy(_ => Set()), rev: INSTALLS.mapBy(_ => -1) },
    ghost' = { recorded: Set(), nextEventId: 1, nextSession: 1, linkFailures: 0 },
    lastStep' = { name: "init", inst: "", proc: 0 },
  }

  // WorkHoursStore.record: one transaction writes events, outbox and the next sequence.
  action record(i: str, kind: Kind, session: int, skewed: bool): bool =
    val p = plugins.get(i)
    val e = { id: ghost.nextEventId, inst: i, seq: p.nextSeq, session: session, kind: kind, skewed: skewed }
    all {
      ghost.recorded.filter(x => x.inst == i).size() < MAX_EVENTS,
      plugins' = plugins.set(i, {
        ...p,
        nextSeq: p.nextSeq + 1,
        local: p.local.union(Set(e)),
        outbox: p.outbox.put(e.id, { ev: e, st: Pending }),
        open: if (kind == Start) p.open.union(Set(session)) else p.open.exclude(Set(session)),
      }),
      snapshots' = snapshots,
      net' = net,
      svc' = svc,
      caches' = caches,
      ghost' = {
        ...ghost,
        recorded: ghost.recorded.union(Set(e)),
        nextEventId: ghost.nextEventId + 1,
        nextSession: if (kind == Start) ghost.nextSession + 1 else ghost.nextSession,
      },
      lastStep' = { name: if (kind == Start) "recordStart" else "recordEnd", inst: i, proc: 0 },
    }

  action recordStart(i: str, skewed: bool): bool = record(i, Start, ghost.nextSession, skewed)

  // recordEndIfStarted: an end is only recorded when its start is in the local events table.
  action recordEnd(i: str, skewed: bool): bool = all {
    plugins.get(i).open != Set(),
    nondet s = plugins.get(i).open.oneOf()
    record(i, End, s, skewed),
  }

  // #runCycle upload: one request per process at a time.
  action send(i: str, pr: int): bool =
    val b = pendingBatch(plugins.get(i), BATCH)
    all {
      net.inflight.get((i, pr)) == 0,
      b.length() > 0,
      net' = {
        ...net,
        requests: net.requests.union(Set({ reqId: net.nextReq, inst: i, proc: pr, batch: b, cursor: 0, results: List() })),
        inflight: net.inflight.set((i, pr), net.nextReq),
        nextReq: net.nextReq + 1,
      },
      plugins' = plugins, snapshots' = snapshots, svc' = svc, caches' = caches, ghost' = ghost,
      lastStep' = { name: "send", inst: i, proc: pr },
    }

  // The service commits one event (its own transaction). When the batch is done it answers.
  action serverStep(c: Request): bool =
    val e = c.batch[c.cursor]
    val r = ingest(svc.events, e)
    val c2 = { ...c, cursor: c.cursor + 1, results: c.results.append({ id: e.id, outcome: r.outcome }) }
    val done = c2.cursor == c2.batch.length()
    all {
      net' = {
        ...net,
        requests: if (done) net.requests.exclude(Set(c)) else net.requests.exclude(Set(c)).union(Set(c2)),
        responses:
          if (done) net.responses.union(Set({ reqId: c.reqId, inst: c.inst, proc: c.proc, results: c2.results }))
          else net.responses,
      },
      svc' = { ...svc, events: r.store, rev: if (r.store != svc.events) svc.rev + 1 else svc.rev },
      plugins' = plugins, snapshots' = snapshots, caches' = caches, ghost' = ghost,
      lastStep' = { name: "serverStep", inst: c.inst, proc: c.proc },
    }

  // A proxy or load balancer delivers the same HTTP request again.
  action redeliver(c: Request): bool = all {
    net' = { ...net, requests: net.requests.union(Set({ ...c, cursor: 0, results: List() })) },
    plugins' = plugins, snapshots' = snapshots, svc' = svc, caches' = caches, ghost' = ghost,
    lastStep' = { name: "redeliver", inst: c.inst, proc: c.proc },
  }

  // The request is lost, or the service crashes part way through it. Events before the cursor
  // stay committed.
  action dropRequest(c: Request): bool = all {
    net' = { ...net, requests: net.requests.exclude(Set(c)) },
    plugins' = plugins, snapshots' = snapshots, svc' = svc, caches' = caches, ghost' = ghost,
    lastStep' = { name: "dropRequest", inst: c.inst, proc: c.proc },
  }

  // The response reaches the plugin. Only the process still awaiting that request applies it.
  action deliver(resp: Response): bool =
    val live = net.inflight.get((resp.inst, resp.proc)) == resp.reqId
    all {
      plugins' = if (live) plugins.set(resp.inst, applyResults(plugins.get(resp.inst), resp.results)) else plugins,
      net' = {
        ...net,
        responses: net.responses.exclude(Set(resp)),
        inflight: if (live) net.inflight.set((resp.inst, resp.proc), 0) else net.inflight,
      },
      snapshots' = snapshots, svc' = svc, caches' = caches, ghost' = ghost,
      lastStep' = { name: if (live) "deliver" else "discardStale", inst: resp.inst, proc: resp.proc },
    }

  action dropResponse(resp: Response): bool = all {
    net' = { ...net, responses: net.responses.exclude(Set(resp)) },
    plugins' = plugins, snapshots' = snapshots, svc' = svc, caches' = caches, ghost' = ghost,
    lastStep' = { name: "dropResponse", inst: resp.inst, proc: resp.proc },
  }

  // REQUEST_TIMEOUT_MS fires, or the Amp process restarts. The request may still be processed.
  action timeout(i: str, pr: int): bool = all {
    net.inflight.get((i, pr)) != 0,
    net' = { ...net, inflight: net.inflight.set((i, pr), 0) },
    plugins' = plugins, snapshots' = snapshots, svc' = svc, caches' = caches, ghost' = ghost,
    lastStep' = { name: "timeout", inst: i, proc: pr },
  }

  // fetchSummary + cacheSummary.
  action fetch(i: str, pr: int): bool = all {
    net.inflight.get((i, pr)) == 0,
    caches' = { summary: caches.summary.set(i, summarize(svc.events)), rev: caches.rev.set(i, svc.rev) },
    plugins' = plugins, snapshots' = snapshots, net' = net, svc' = svc, ghost' = ghost,
    lastStep' = { name: "fetch", inst: i, proc: pr },
  }

  // linkThreadSessions: the service validates the whole batch and answers 409 if any start is
  // missing. The plugin then records a non-retryable protocol failure and skips fetchSummary.
  action link(i: str, pr: int): bool =
    val p = plugins.get(i)
    val cand = linkable(p)
    val ok = cand.forall(s => svc.events.exists(x => x.inst == s.inst and x.session == s.session and x.kind == Start))
    all {
      net.inflight.get((i, pr)) == 0,
      cand != Set(),
      plugins' = if (ok) plugins.set(i, { ...p, linked: p.linked.union(cand.map(s => s.session)) }) else plugins,
      ghost' = if (ok) ghost else { ...ghost, linkFailures: ghost.linkFailures + 1 },
      snapshots' = snapshots, net' = net, svc' = svc, caches' = caches,
      lastStep' = { name: if (ok) "link" else "linkConflict409", inst: i, proc: pr },
    }

  // Fault: copy of state.sqlite (Time Machine, disk image, dotfiles sync) ...
  action pluginBackup(i: str): bool = all {
    PLUGIN_RESTORE,
    snapshots' = snapshots.set(i, plugins.get(i)),
    plugins' = plugins, net' = net, svc' = svc, caches' = caches, ghost' = ghost,
    lastStep' = { name: "pluginBackup", inst: i, proc: 0 },
  }

  // ... later put back. Every process of that installation restarts.
  action pluginRestore(i: str): bool = all {
    PLUGIN_RESTORE,
    plugins' = plugins.set(i, snapshots.get(i)),
    net' = { ...net, inflight: net.inflight.keys().mapBy(k => if (k._1 == i) 0 else net.inflight.get(k)) },
    snapshots' = snapshots, svc' = svc, caches' = caches, ghost' = ghost,
    lastStep' = { name: "pluginRestore", inst: i, proc: 0 },
  }

  // Fault: service backup (database-ops backup) and restore after losing the volume.
  action serviceBackup: bool = all {
    SERVICE_RESTORE,
    svc' = { ...svc, snapshot: svc.events },
    plugins' = plugins, snapshots' = snapshots, net' = net, caches' = caches, ghost' = ghost,
    lastStep' = { name: "serviceBackup", inst: "", proc: 0 },
  }

  // The restored service is a new process, so requests it was in the middle of are gone.
  // Responses already on the wire can still arrive.
  action serviceRestore: bool = all {
    SERVICE_RESTORE,
    svc' = { ...svc, events: svc.snapshot, rev: svc.rev + 1 },
    net' = { ...net, requests: Set() },
    plugins' = plugins, snapshots' = snapshots, caches' = caches, ghost' = ghost,
    lastStep' = { name: "serviceRestore", inst: "", proc: 0 },
  }

  // Shortcuts for the scripted runs below: act on the only request or response in flight.
  action serveAny: bool = all { net.requests != Set(), nondet c = net.requests.oneOf() serverStep(c) }
  action deliverAny: bool = all { net.responses != Set(), nondet r = net.responses.oneOf() deliver(r) }
  action dropAnyResponse: bool = all { net.responses != Set(), nondet r = net.responses.oneOf() dropResponse(r) }

  action step = {
    nondet i = INSTALLS.oneOf()
    nondet pr = PROCS.oneOf()
    any {
      recordStart(i, false),
      all { SKEW, recordStart(i, true) },
      recordEnd(i, false),
      all { SKEW, recordEnd(i, true) },
      send(i, pr),
      all { net.requests != Set(), nondet c = net.requests.oneOf() serverStep(c) },
      all { net.requests != Set(), nondet c = net.requests.oneOf() redeliver(c) },
      all { net.requests != Set(), nondet c = net.requests.oneOf() dropRequest(c) },
      all { net.responses != Set(), nondet r = net.responses.oneOf() deliver(r) },
      all { net.responses != Set(), nondet r = net.responses.oneOf() dropResponse(r) },
      timeout(i, pr),
      fetch(i, pr),
      link(i, pr),
      pluginBackup(i),
      pluginRestore(i),
      serviceBackup,
      serviceRestore,
    }
  }

  // ------------------------------------------------------------------
  // Invariants
  // ------------------------------------------------------------------

  // Counted at most once: one stored row per event_id ...
  val AtMostOncePerEventId =
    svc.events.forall(a => svc.events.forall(b => a.id == b.id implies a == b))

  // ... and per (source_instance, source_sequence).
  val AtMostOncePerSequence =
    svc.events.forall(a => svc.events.forall(b => (a.inst == b.inst and a.seq == b.seq) implies a == b))

  // The service stores only what a plugin recorded, unchanged.
  val NoPhantomEvents = svc.events.subseteq(ghost.recorded)

  // The plugin deletes an outbox row only after the service has stored that event.
  val AckImpliesStored = INSTALLS.forall(i =>
    val p = plugins.get(i)
    p.local.forall(e => p.outbox.keys().contains(e.id) or svc.events.contains(e)))

  // Counted at least once: every recorded event is stored, still pending in an outbox (so it will
  // be retried), or was future-dated.
  val NoLostEvents = ghost.recorded.forall(e =>
    val ob = plugins.get(e.inst).outbox
    or {
      svc.events.contains(e),
      ob.keys().contains(e.id) and ob.get(e.id).st == Pending,
      e.skewed,
    })

  // No outbox row ends in conflict.
  val NoConflicts = INSTALLS.forall(i =>
    val p = plugins.get(i)
    p.outbox.keys().forall(k => p.outbox.get(k).st != Conflict))

  // Only future-dated evidence is ever rejected. It can come back as source_sequence_order instead
  // of clock_skew: if the response to its first attempt is lost, a later event from the same batch
  // is already stored when it is retried. Both reasons end as delivery_state 'rejected'.
  val OnlySkewedRejected = INSTALLS.forall(i =>
    val p = plugins.get(i)
    p.outbox.keys().forall(k =>
      or(p.outbox.get(k).st == RejectedSkew, p.outbox.get(k).st == RejectedOrder).implies(p.outbox.get(k).ev.skewed)))

  // Thread linking never hits the 409 that wedges every later sync cycle.
  val LinksNeverConflict = ghost.linkFailures == 0

  // Two installations that read the same service revision show the same summary.
  val SameRevisionSameSummary = INSTALLS.forall(i => INSTALLS.forall(j =>
    (caches.rev.get(i) == caches.rev.get(j)) implies caches.summary.get(i) == caches.summary.get(j)))

  // Nothing in flight, nothing pending, and every installation has read the latest revision.
  val Quiescent = and {
    net.requests == Set(),
    net.responses == Set(),
    INSTALLS.forall(i => plugins.get(i).outbox.keys().forall(k => plugins.get(i).outbox.get(k).st != Pending)),
    INSTALLS.forall(i => caches.rev.get(i) == svc.rev),
  }

  // Once things are quiet, every installation shows the summary of everything that was recorded,
  // minus future-dated evidence.
  val ConvergesWhenQuiet = Quiescent implies INSTALLS.forall(i =>
    caches.summary.get(i) == summarize(ghost.recorded.filter(e => not(e.skewed))))

  // All the safety properties that hold with no restore faults.
  val SyncSafety = and {
    AtMostOncePerEventId,
    AtMostOncePerSequence,
    NoPhantomEvents,
    AckImpliesStored,
    NoLostEvents,
    NoConflicts,
    OnlySkewedRejected,
    LinksNeverConflict,
    SameRevisionSameSummary,
    ConvergesWhenQuiet,
  }

  // What still holds when a plugin state.sqlite is restored from an older copy. NoConflicts,
  // NoLostEvents and ConvergesWhenQuiet do not (see restoredPluginStrandsNewTurnTest).
  val PluginRestoreSafety = and {
    AtMostOncePerEventId,
    AtMostOncePerSequence,
    NoPhantomEvents,
    AckImpliesStored,
    OnlySkewedRejected,
    LinksNeverConflict,
    SameRevisionSameSummary,
  }

  // What still holds when the service database is restored from an older backup.
  // AckImpliesStored, NoLostEvents, LinksNeverConflict and ConvergesWhenQuiet do not
  // (see restoredServiceWedgesLinkingTest).
  val ServiceRestoreSafety = and {
    AtMostOncePerEventId,
    AtMostOncePerSequence,
    NoPhantomEvents,
    NoConflicts,
    OnlySkewedRejected,
    SameRevisionSameSummary,
  }

  // Witness (expected to be violated): a quiet state after every installation recorded all its
  // events, with at least one closed session. Its violation shows ConvergesWhenQuiet is not vacuous.
  val QuietAfterWorkUnreachable = not(and {
    Quiescent,
    ghost.recorded.size() == MAX_EVENTS * INSTALLS.size(),
    INSTALLS.forall(i => caches.summary.get(i).exists(c => c.closed)),
  })
}

// ----------------------------------------------------------------------
// Configurations
// ----------------------------------------------------------------------

// Redelivery, lost requests and responses, partial batches, timeouts, process restarts, two
// processes per installation, future-dated evidence. No restore faults.
module safe {
  import cukupSync(
    INSTALLS = Set("A", "B"),
    PROCS = Set(1, 2),
    MAX_EVENTS = 4,
    BATCH = 2,
    SKEW = true,
    PLUGIN_RESTORE = false,
    SERVICE_RESTORE = false,
  ).*

  // Two installations each record one turn and sync; both show the same two closed sessions.
  run convergenceTest =
    init
      .then(recordStart("A", false)).then(record("A", End, 1, false))
      .then(recordStart("B", false)).then(record("B", End, 2, false))
      .then(send("A", 1)).then(serveAny).then(serveAny).then(deliverAny)
      .then(send("B", 2)).then(serveAny).then(serveAny).then(deliverAny)
      .then(fetch("A", 1)).then(fetch("B", 1))
      .expect(and {
        Quiescent,
        ConvergesWhenQuiet,
        caches.summary.get("A") == Set({ inst: "A", session: 1, closed: true }, { inst: "B", session: 2, closed: true }),
        caches.summary.get("A") == caches.summary.get("B"),
      })

  // The response is lost after the service stored both events; the retry gets duplicates and
  // each event is still stored once.
  run lostResponseTest =
    init
      .then(recordStart("A", false)).then(record("A", End, 1, false))
      .then(send("A", 1)).then(serveAny).then(serveAny).then(dropAnyResponse).then(timeout("A", 1))
      .then(send("A", 1)).then(serveAny).then(serveAny)
      .expect(net.responses.forall(r => r.results.foldl(true, (ok, x) => ok and x.outcome == Duplicate)))
      .then(deliverAny).then(fetch("A", 1)).then(fetch("B", 1))
      .expect(and { svc.events.size() == 2, Quiescent, SyncSafety })

  // Two Amp processes on one state.sqlite upload the same batch; the slower one gets duplicates.
  run twoProcessesTest =
    init
      .then(recordStart("A", false)).then(record("A", End, 1, false))
      .then(send("A", 1)).then(send("A", 2))
      .then(serveAny).then(serveAny).then(serveAny).then(serveAny)
      .then(deliverAny).then(deliverAny).then(fetch("A", 1)).then(fetch("B", 1))
      .expect(and { svc.events.size() == 2, Quiescent, SyncSafety })
}

// Same, plus a plugin state.sqlite going back to an older copy.
module pluginRestore {
  import cukupSync(
    INSTALLS = Set("A"),
    PROCS = Set(1),
    MAX_EVENTS = 4,
    BATCH = 2,
    SKEW = false,
    PLUGIN_RESTORE = true,
    SERVICE_RESTORE = false,
  ).*

  // state.sqlite is copied while empty, one turn starts and syncs, then the copy is put back.
  // The next turn reuses source_sequence 1, which the service already holds for another event,
  // so it ends as a permanent conflict and is never counted.
  run restoredPluginStrandsNewTurnTest =
    init
      .then(pluginBackup("A"))
      .then(recordStart("A", false))
      .then(send("A", 1)).then(serveAny).then(deliverAny)
      .then(pluginRestore("A"))
      .then(recordStart("A", false))
      .then(send("A", 1)).then(serveAny).then(deliverAny)
      .expect(and {
        plugins.get("A").outbox.keys().exists(k => plugins.get("A").outbox.get(k).st == Conflict),
        not(NoConflicts),
        not(NoLostEvents),
      })
}

// Same, plus the service database going back to an older backup.
module serviceRestore {
  import cukupSync(
    INSTALLS = Set("A"),
    PROCS = Set(1),
    MAX_EVENTS = 4,
    BATCH = 2,
    SKEW = false,
    PLUGIN_RESTORE = false,
    SERVICE_RESTORE = true,
  ).*

  // The service is backed up while empty, then accepts a start, then is restored. The plugin
  // already deleted the start, so it asks to link a session the service no longer has. Every
  // retry gets the same 409, and the plugin never reaches fetchSummary again.
  run restoredServiceWedgesLinkingTest =
    init
      .then(serviceBackup)
      .then(recordStart("A", false))
      .then(send("A", 1)).then(serveAny).then(deliverAny)
      .then(serviceRestore)
      .then(link("A", 1))
      .then(link("A", 1))
      .expect(and {
        ghost.linkFailures == 2,
        not(AckImpliesStored),
        linkable(plugins.get("A")) != Set(),
      })
}
