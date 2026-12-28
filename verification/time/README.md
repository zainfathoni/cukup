# Time verification

Coq proves that the model counts each covered timestamp exactly once for any finite interval history. Cukup matched the model on the generated examples. The TypeScript implementation and SQLite import path have test evidence only.

See [Two-device simulation](Histories.md) for clock changes, sleep and delayed uploads. A lost rejection response changed the final total in one paired test.

## Clock review prototype

Run `bun verification/time/simulate.ts` for the unchanged behavior. Run `bun verification/time/recovery.ts` for the isolated prototype. Both use disposable databases. The second script extends the real service store only in the test process. It uses the plugin sync engine and in-process HTTP for normal delivery. Explicit recovery is a local method, not a shipped API.

The service saves the original parsed event, bearer identity and rejection time before returning a clock rejection. It reserves the event ID and source sequence. A normal retry cannot change the timestamp or release the hold. Explicit recovery authenticates the original bearer, supplies a reviewed timestamp and uses the existing ledger keys. It keeps the original evidence separate from the correction.

| Scenario at the same report time | Current service: delivered / lost | Prototype before review: delivered / lost | After explicit correction |
|---|---:|---:|---:|
| Start recorded 11 minutes ahead | 0 / 15 min | 0 / 0 min | 15 min each |
| End recorded 11 minutes ahead | 15 / 16 min | 15 / 15 min | 16 min each |

The accepted start alone accounts for the 15 minutes before end recovery. The held end contributes nothing. Eight histories cover both event kinds, both response paths and an optional interruption after ledger commit. They reopen both databases, check the original local records and server evidence, and check daily and weekly totals. Repeating the correction or replaying the original leaves the ledger unchanged. A different bearer, a future correction and conflicting changes do not add credit.

Two more histories accept a later start from the same device. The existing sequence rule then blocks the earlier correction. The original remains available. Only the later start counts (6 minutes). Do not bypass that rule or issue a new event ID to force recovery.

**Recommendation:** Reserve the sequence at rejection and use a reviewed adjustment linked to the original for late corrections. Validate ownership and write the adjustment and review decision in one transaction. A client-only queue misses lost responses. Blocking all later uploads preserves order but delays unrelated activity.

This prototype assumes one writer and schema v1. It does not cover token rotation, concurrent approvals or a crash before saving the hold. An interruption between ledger and review writes leaves a stale pending review until the same correction is repeated. The plugin still shows a rejection after server recovery. Production use requires reconciliation, a review interface, correction validation and a retention policy. These scenarios test at-most-once credit for the original keys, not arbitrary resubmissions under new identities.

## Run locally

Use Bun 1.3.10, the project dependencies and Coq 8.20.1 with its standard library (`coq` on Debian 13). Run from the repository root:

```sh
coqc -v
bun verification/time/verify.ts
```

This orb has a private copy of the Debian packages. To use that copy instead of a system installation, run these commands first in the same shell:

```sh
D="$PWD/.amp/in/orb-backup/coq"
L="$D/usr/lib/x86_64-linux-gnu/ocaml/5.3.0"
export PATH="$D/usr/bin:$PATH" OCAMLFIND_CONF=/dev/null OCAMLPATH="$L"
export COQLIB="$L/coq" COQCORELIB="$L/coq-core"
```

The runner compiles the proof, checks the assumptions, runs the comparisons and mutations, then runs `check.ts`. Run `bun verification/time/check.ts` for the bounded checks alone. The scripts use synthetic inputs, remove temporary files and exit with an error on failure. They do not need a running service.

## What Coq proves

In `Union.v`, `covered` asks whether any input contains an integer timestamp t. An interval contains t if its start is at or before t and its end is after t. `count` sums one for each output interval that contains t. Neither definition sorts or merges the input.

For every finite list of signed integer pairs, in any order, and every integer t:

- `exact_union` proves the output count is 1 if the input covers t and 0 otherwise.
- `no_double_count` proves the output count never exceeds 1.
- `repeat_history` proves appending a second copy of the input preserves the output count at t. This concerns intervals, not database writes.

The model drops empty and reversed intervals, sorts by start and merges overlaps and touching intervals. The proof uses induction over the sorted list. At each next start, all intervals except the current one have finished. Extending the current interval therefore cannot add a second copy of a covered timestamp. Coq reports all three theorems closed under the global context, with no added axioms.

## What the TypeScript comparisons establish

`verify.ts` generates 128 histories of 0 to 31 intervals with seed 20261228. They include negative, small and epoch-scale timestamps. It calls the actual `unionIntervals` from `service/aggregation.ts`. It writes each input and returned list as integer literals in a temporary Coq equation. Coq computes the model result and checks exact list equality for each example. All 128 matched.

The runner also loads six isolated copies of the service code, each with one deliberate change. It finds the first differing example and asks Coq to check that the changed result differs from the model. All six checks found a witness. The runner prints the input and both results. A missing edit, import failure or surviving mutation fails the run.

| Change | First case | Effect |
|---|---:|---|
| Compare against the current start instead of its end | 2 | Counts a nested interval twice |
| Merge across a one-millisecond gap | 3 | Adds uncovered time |
| Replace the maximum end with the incoming end | 2 | Loses the last millisecond |
| Sort by descending start | 2 | Loses the beginning |
| Keep empty intervals | 3 | Changes the list only |
| Split touching intervals | 9 | Changes the list only |

The last two cases test output shape. A pointwise coverage theorem alone cannot distinguish them.

## The interval check exhausts a finite domain

The script calls the service's `unionIntervals` on every ordered list of zero to four intervals with integer endpoints from 0 through 4 milliseconds. This gives 406,901 lists, including duplicates, nesting, gaps, touching endpoints, empty intervals and reversed intervals.

For each millisecond cell, the model asks whether any input covers its left endpoint. It requires exactly one output interval there if true and zero otherwise. Intervals include the start and exclude the end. The script also checks that output endpoints are integers in range and each output has positive length. Thus the cells cover every possible change in membership in this domain. This establishes exact coverage and rules out double counting within these bounds.

## The import check covers 64 transitions

An import here means `parseBatch` followed by `ServiceStore.ingest`. The model has four bits, one per accepted event. It uses two sources with the same session ID, one schema v1 and one v2. Each has a start and an end. A repeat leaves the bit set. An end can arrive first, but the store then rejects the earlier sequence number. All other new events set their bit.

The script constructs each of the 16 states in sequence order and tries all four next events separately. It then sends the resulting accepted set twice in order, reopening SQLite before the second retry. It checks duplicate responses and compares all returned event rows, including receipt times. It checks `buildGlobalIntervals` and `summarizeWork` against a minute grid before and after each transition and after each retry.

The report time stays at Tuesday, 15 December 2026, 00:40 WIB. With both turns complete, the windows including grace are 23:50–00:20 and 00:10–00:35. They cover 45 minutes this week and 35 today. Adding their lengths would give 55 minutes this week. A start alone covers 15 minutes. An end alone covers none.

## A rejected event can succeed later

The last check sends the same 00:10 start three times to a fresh store. Each row uses the same 00:40 report time, so the passage of report time cannot explain the change.

| Receipt (WIB) | Store result | Daily minutes |
|---|---|---:|
| 23:59 on Monday | Rejected: `clock_skew` | 0 |
| 00:00 on Tuesday | Accepted | 15 |
| 00:01 on Tuesday | Duplicate | 15 |

The service permits a timestamp up to ten minutes ahead. The second attempt is the first successful import. This contradicts an unconditional claim about retries, but it shows no duplicate credit.

## Limits

The proof applies to the Coq algorithm. It does not verify the TypeScript translation, JavaScript arithmetic, the test generator, or conversion from events to intervals. Coq uses unbounded integers and sorts by start. Cukup uses JavaScript numbers and breaks ties by end. The proof does not establish canonical output shape or verify duration rounding and calendar boundaries.

The store check uses one construction per state, one owner, normal counting, fixed timestamps and sequential calls. It does not cover concurrent writes, changed identifiers or payloads, every delivery order, HTTP authentication, or other counting modes. It checks the global turn-based summary (Legacy Working Time), not project sums, engagement observations or Agent Runtime.
