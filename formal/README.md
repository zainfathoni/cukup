# Formal model of plugin-to-service sync

[`quint/cukupSync.qnt`](quint/cukupSync.qnt) is a [Quint](https://quint-lang.org) model of how evidence moves from a plugin's outbox to the service and into the summary. It checks that each event is counted exactly once and that every installation ends up with the same summary, under redelivery, lost messages, partial batches, timeouts, restarts and concurrent processes.

## Run it

You need Node 18 or newer. The script downloads Quint 0.35.0 with `npx`.

```sh
scripts/check-quint-model.sh        # type-check, scripted scenarios, 1,000 random runs per configuration
scripts/check-quint-model.sh 10000  # more random runs
```

CI runs `scripts/check-quint-model.sh 1000` in the **Quint sync model** job. It takes about a minute.

To check one property or reproduce a trace:

```sh
cd formal/quint
npx @informalsystems/quint@0.35.0 run cukupSync.qnt --main=safe --backend=typescript \
  --invariant=NoLostEvents --max-samples=5000 --max-steps=40 --seed=0x2a
npx @informalsystems/quint@0.35.0 verify cukupSync.qnt --main=safe --invariant=SyncSafety --max-steps=6
```

`verify` uses Apalache, which needs Java 17 or newer. It checks every path up to the step bound, but it is slow on this model, so it is not part of CI.

## What the model covers

| Model | Code |
| --- | --- |
| `record` | `WorkHoursStore.record` and `recordEndIfStarted`: one transaction writes the event, the outbox row and the next `source_sequence` |
| `send` | `SyncEngine.#runCycle` upload: `pendingEvents(OUTBOX_BATCH_SIZE)` in sequence order, one request per process at a time |
| `serverStep` | `/v1/events:batch` and `ingest`: one transaction per event, so a crash can leave part of a batch stored |
| `ingest` | Same order of checks as the code: same `event_id`, same `(source_instance, source_sequence)`, out of order, clock skew |
| `deliver` | `applyDeliveryResults`: accepted and duplicate delete the row, conflict and rejected mark a pending row |
| `timeout` | `REQUEST_TIMEOUT_MS`, or the Amp process restarting; the request can still reach the service later |
| `redeliver`, `dropRequest`, `dropResponse` | The network or a proxy repeating or losing a message |
| `link` | `pendingThreadSessions` and `linkThreadSessions`, including the 409 when a start is missing |
| `fetch`, `summarize` | `fetchSummary`, and which sessions `buildSessionIntervals` counts and closes |
| `pluginBackup`, `pluginRestore` | `state.sqlite` going back to an older copy |
| `serviceBackup`, `serviceRestore` | `database-ops` backup and restore |

Configurations (each is a `--main` module):

- **safe**: two installations, two Amp processes sharing each `state.sqlite`, future-dated evidence, and every network fault. No restores.
- **pluginRestore**: one installation whose `state.sqlite` can go back to an older copy.
- **serviceRestore**: the service database can go back to an older backup.

## What it leaves out

- Time. Aggregation is reduced to which sessions count and whether each is closed. Interval lengths, grace, the crash cap and targets are covered by the property tests in `service/aggregation.property.test.ts`.
- Attribution. The schema version and project slug are fixed per session by `turn_sessions`, so `session_attribution_mismatch` cannot happen and is left out.
- Authentication. Each installation has one bearer token, already bound to its Machine Label. Source ownership, rotation and `executor_profile_required` are left out.
- Thread Counting modes. Linking is modelled; the effect of `excluded` or `no-grace` on the summary is not.
- The 10-batch limit per cycle and the clock sample. They only delay uploads.
- Small bounds: four events per installation and batches of two. The simulator samples random runs, so a clean result is strong evidence, not a proof.

## Invariants

| Invariant | Meaning | safe | plugin restore | service restore |
| --- | --- | --- | --- | --- |
| `AtMostOncePerEventId` | One stored row per `event_id` | holds | holds | holds |
| `AtMostOncePerSequence` | One stored row per `(source_instance, source_sequence)` | holds | holds | holds |
| `NoPhantomEvents` | The service stores only recorded events, unchanged | holds | holds | holds |
| `AckImpliesStored` | An outbox row is deleted only once the service has the event | holds | holds | **fails** |
| `NoLostEvents` | Every event is stored, still pending, or was future-dated | holds | **fails** | **fails** |
| `NoConflicts` | No outbox row ends in conflict | holds | **fails** | holds |
| `OnlySkewedRejected` | Only future-dated evidence is rejected | holds | holds | holds |
| `LinksNeverConflict` | Thread linking never gets the 409 | holds | holds | **fails** |
| `SameRevisionSameSummary` | Installations that read the same revision show the same summary | holds | holds | holds |
| `ConvergesWhenQuiet` | When nothing is in flight, every installation shows the summary of all recorded evidence | holds | **fails** | **fails** |

`SyncSafety`, `PluginRestoreSafety` and `ServiceRestoreSafety` group the ones that hold for each configuration. CI checks those three.

## Findings

### A restored plugin database strands new turns

If `state.sqlite` goes back to an older copy, its next `source_sequence` goes back too. New turns reuse sequence numbers that the service already holds for other events. The service answers `conflict` (or `rejected` as out of order where there is a gap), the outbox keeps the row forever, and the turn is never counted. This lasts until the sequence passes the highest one the service has. The status line shows the conflict count, but nothing recovers the evidence. A `state.sqlite` copied to a second machine has the same cause: two installations share one `source_instance_id`.

Scenario: `restoredPluginStrandsNewTurnTest` in the **pluginRestore** module.

Possible fixes: have the service return its highest sequence with a conflict, and let the plugin start a new `source_instance_id` and re-sequence the stranded rows; or keep the sequence counter somewhere a restore cannot roll back.

### A service restore can wedge sync for good

After a restore, events that plugins had already deleted from their outboxes are gone. That loss is within the backup's recovery point. The model found a second effect. If a plugin deleted a start before the restore and had not linked its session yet, it asks to link a session that the service no longer has. `linkThreadSessions` answers 409, the plugin records a non-retryable `protocol` failure, and `#runCycle` stops before `fetchSummary`. The same session comes back first in `pendingThreadSessions` on every cycle, so that installation never gets a fresh summary again.

Scenario: `restoredServiceWedgesLinkingTest` in the **serviceRestore** module.

Possible fixes: have the service skip or report unknown sessions instead of failing the batch; or have the plugin drop a session from the link queue when the service says its start is missing.

### Minor: the rejection reason can change on retry

A future-dated event is rejected as `clock_skew`. If that response is lost, the retry sees a later event from the same batch already stored and rejects it as `source_sequence_order` instead. Both end as `rejected`, so nothing is counted differently.
