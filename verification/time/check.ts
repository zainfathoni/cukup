import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { buildGlobalIntervals, summarizeWork, unionIntervals, type Interval } from '../../service/aggregation.ts'
import { parseBatch } from '../../service/protocol.ts'
import { ServiceStore } from '../../service/store.ts'

// The reference model counts covered cells. It never sorts or merges intervals.
function checkCoverage(input: Interval[]) {
	const output = unionIntervals(input)
	for (const { startMs, endMs } of output) {
		assert(Number.isInteger(startMs) && Number.isInteger(endMs) && 0 <= startMs && startMs < endMs && endMs <= 4)
	}
	for (let t = 0; t < 4; t++) {
		const covers = (i: Interval) => i.startMs <= t && t < i.endMs
		if (output.filter(covers).length !== Number(input.some(covers))) {
			throw new Error(JSON.stringify({ input, output, t }))
		}
	}
}

let lists = 0
function enumerate(input: Interval[]) {
	checkCoverage(input)
	lists++
	if (input.length === 4) return
	for (let startMs = 0; startMs <= 4; startMs++) {
		for (let endMs = 0; endMs <= 4; endMs++) enumerate([...input, { startMs, endMs }])
	}
}
enumerate([])
assert.equal(lists, 406901)
console.log(`${lists} ordered interval lists: exact single coverage`)

const minute = 60_000
const midnight = Date.parse('2026-12-15T00:00:00+07:00') // Tuesday
const at = (offset: number) => midnight + offset * minute
const now = at(40)
const owner = { kind: 'oidc' } as const
// Both sources deliberately use the same session ID.
const events = [-10, 5, 10, 20].map((offset, i) => ({
	schema_version: i < 2 ? 1 : 2,
	event_id: `01990b2e-1c00-7000-8000-00000000000${i}`,
	source_instance_id: i < 2 ? 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' : 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
	session_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
	source_sequence: 1 + i % 2,
	kind: i % 2 ? 'agent.end' : 'agent.start',
	occurred_at: new Date(at(offset)).toISOString(),
}))

function withStore(run: (store: ServiceStore, reopen: () => ServiceStore) => void) {
	const dir = mkdtempSync(join(import.meta.dir, '.check-'))
	try {
		const path = join(dir, 'test.sqlite')
		let store = new ServiceStore(path)
		try {
			run(store, () => {
				store.close()
				store = new ServiceStore(path)
				return store
			})
		} finally {
			store.close()
		}
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

function deliver(store: ServiceStore, batch: number[], received = now) {
	const entries = parseBatch({ events: batch.map(i => events[i]) })
	assert(entries)
	return entries.map(entry => {
		assert('event' in entry)
		const result = store.ingest(owner, entry.event, received)
		return 'reason' in result ? result.reason : result.outcome
	})
}

// Bit i means the store accepted event i. An end without a start contributes nothing.
function checkState(store: ServiceStore, mask: number) {
	const rows = store.events()
	assert.deepEqual(rows.map(row => row.eventId).sort(), events.filter((_, i) => mask & (1 << i)).map(e => e.event_id))
	const actual = buildGlobalIntervals(rows, now)
	let daily = 0, weekly = 0
	for (let t = -10; t < 40; t++) {
		const a = (mask & 1) !== 0 && t < (mask & 2 ? 20 : 5)
		const b = (mask & 4) !== 0 && t >= 10 && t < (mask & 8 ? 35 : 25)
		const expected = Number(a || b)
		assert.equal(actual.filter(i => i.startMs <= at(t) && at(t) < i.endMs).length, expected)
		weekly += expected
		if (t >= 0) daily += expected
	}
	assert.equal(actual.reduce((sum, i) => sum + (i.endMs - i.startMs), 0), weekly * minute)
	const summary = summarizeWork(rows, now)
	assert.deepEqual([summary.daily.worked_minutes, summary.weekly.worked_minutes], [daily, weekly])
}

// Every subset is reachable by delivering its members in index order. Try every
// next event, then replay the entire resulting accepted set twice, even after restart.
for (let initial = 0; initial < 16; initial++) {
	for (let next = 0; next < 4; next++) {
		withStore((store, reopen) => {
			const indices = (mask: number) => [0, 1, 2, 3].filter(i => mask & (1 << i))
			const seed = indices(initial)
			assert.deepEqual(deliver(store, seed), seed.map(() => 'accepted'))
			checkState(store, initial)
			const bit = 1 << next
			const lateStart = next % 2 === 0 && (initial & (bit << 1)) !== 0
			const outcome = initial & bit ? 'duplicate' : lateStart ? 'source_sequence_order' : 'accepted'
			assert.deepEqual(deliver(store, [next]), [outcome], `mask=${initial}, event=${next}`)
			const result = outcome === 'accepted' ? initial | bit : initial
			checkState(store, result)
			const before = store.events()
			const batch = indices(result)
			for (const time of [at(41), at(42)]) {
				if (time === at(42)) store = reopen()
				assert.deepEqual(deliver(store, batch, time), batch.map(() => 'duplicate'))
				assert.deepEqual(store.events(), before)
				checkState(store, result)
			}
		})
	}
}
console.log('16 states × 4 deliveries: rows, coverage, daily and weekly totals match; two replays per transition')

// Counterexample to the stronger claim that even a rejected import is inert on retry.
withStore(store => {
	assert.deepEqual(deliver(store, [2], at(-1)), ['clock_skew'])
	checkState(store, 0)
	assert.deepEqual(deliver(store, [2], at(0)), ['accepted'])
	checkState(store, 4)
	assert.deepEqual(deliver(store, [2], at(1)), ['duplicate'])
	checkState(store, 4)
	console.log('Same start at +10, receipt at -1/0/+1: rejected → accepted → duplicate; daily minutes at +40: 0 → 15 → 15')
})
