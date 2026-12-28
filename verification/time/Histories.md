# Two-device simulation

The same start counted for 0 or 15 minutes depending on whether the plugin received a rejection. An accepted event did not count twice after a lost response. These are separate results.

Run from the repository root with Bun 1.3.10 and the project dependencies. Coq is not required.

```sh
bun verification/time/simulate.ts
bash verification/time/mutate-history.sh
```

Two runs gave identical output: 45 histories, 749 state checks and 138 event batch requests. A failure prints the history through the failing step. A number advances simulated minutes. A pair selects device 0 or 1 and an action or absolute wall-clock offset in minutes.

## One event reproduces the receipt difference

1. Record a start at 01:11 when the server clock reads 01:00 WIB. Correct the device clock before upload. The current clock check passes. The server rejects the stored timestamp because it is 11 minutes ahead.
2. Deliver the response in one run. Drop it after the server processes the request in another. The first outbox has one rejected row. The second has one pending row. Both service ledgers are empty.
3. Sync both at 01:01. The first sends nothing. The second resends the start, now exactly ten minutes ahead. The server accepts it.
4. Read both reports at 01:26. The first shows 0 minutes. The second shows 15. For a one-minute turn with only the end affected, the corresponding results are 15 and 16.

`ServiceStore.ingest` checks the event timestamp. `batchResult` returns only the rejection status. `WorkHoursStore.applyDeliveryResults` removes rejected events from the pending set. The plugin reports a rejection count. The test establishes different outcomes, not that the future timestamp was trustworthy.

**Recommendation:** Preserve a machine-readable clock rejection reason. Quarantine suspect evidence for explicit correction or review. Do not retry every rejection until the timestamp passes. A later source sequence can also prevent an older event from being accepted.

## Clock changes affect placement and duration separately

| Controlled comparison | Service minutes, including grace |
|---|---:|
| One minute elapsed, wall clock moves back or forward one minute before end | 16 either way |
| Same, recreate adapter before end | 15 back, 17 forward |
| Two simultaneous one-minute turns | 16 aligned, 17 if one clock leads by one minute |
| One minute awake, 30 minutes asleep, then end | 16 if elapsed clock pauses, 46 if it ticks |

The adapter keeps the elapsed start in memory. Recreating it leaves the stored start but removes the elapsed reference. The service then uses wall timestamps. The local `workedMilliseconds` calculation also gave 15 or 17 even without restart. A correct duration cannot correct an inaccurate start. The simultaneous turns cover different reported minutes, so the extra minute does not contradict the union proof.

**Recommendation:** Show when duration relies on wall time. Keep elapsed duration for local estimates when available. Define whether sleep counts before choosing a clock. Test suspend and resume on supported devices before changing policy. Do not infer historical clock offsets from the current sync sample alone.

## What the tests establish

The simulator supplies synthetic Amp callbacks to the real legacy adapter. Two plugin databases and two locally issued credentials share one isolated service database. The real sync engines call the service HTTP handlers in process. The script controls server time, device wall offsets, elapsed clocks and response delivery. It never changes the system clock.

An independent model tracks expected writes from the actions. It uses generated event IDs only to identify rows. After each step it checks local events, pending payloads, delivery counts, service rows, original receipt times and daily and weekly API totals. It counts distinct minute cells without calling the production merge code. The clock fallback and rejection rules describe current behavior. The paired histories test stronger expectations and preserve the discrepancies as reproducible examples.

Thirty histories cross Jakarta midnight. They combine offsets of −11, −10, 0, 10 and 11 minutes, three reconnect delays and both device orders. Each ends at 30 minutes for two 25-minute windows with 20 minutes in common. Separate cases check a one-minute overlap, touching windows and a one-minute gap. A lost successful response leaves the event pending until a duplicate receipt clears it.

The mutation script first runs an unchanged copy. It then detects all three isolated changes: blocking exactly ten minutes of skew, adding one millisecond to elapsed duration and failing to clear a duplicate. The duration error appears in the outbox before the summary could reveal it.

## Which techniques fit

Controlled clocks and paired transport failures expose differences that final totals alone miss. The small matrix gives reproducible boundary cases. Random histories with shrinking could explore longer sequences. Coq covers arbitrary interval lists but cannot establish which timestamps reach the ledger. Screen recordings cannot establish database writes. Claim and undo operations from the reference discussion have no equivalent event endpoint in this tested path.

The simulator uses one turn per device, normal counting, schema v1 and a single Monday–Tuesday window. It finishes initial sync first, drives retries explicitly and preserves order within each device. It checks state between actions, not every SQL statement. It does not test concurrent writes, automatic retry timing, a full process reboot, actual sleep, hardware clocks, live Amp or production data. The examples are small controlled comparisons, not a proof of global minimality.
