import { describe, expect, test } from 'bun:test'
import * as fc from 'fast-check'
import { buildGlobalIntervals, summarizeWork, unionIntervals, type Interval } from './aggregation.ts'
import type { CountingMode, StoredWorkEvent } from './types.ts'

const minute = 60_000
// Monday 14 December 2026, 07:00 in Asia/Jakarta.
const weekStartMs = Date.UTC(2026, 11, 14, 0, 0)
const source = '7ebc7d16-3945-4e30-b46e-2c288d747f6f'
// The nightly workflow raises this to search far more cases than a pull request run.
const runScale = Number(process.env.CUKUP_PROPERTY_RUN_SCALE ?? '1')
if (!Number.isInteger(runScale) || runScale < 1) {
	throw new Error('CUKUP_PROPERTY_RUN_SCALE must be a positive integer')
}
const runs = (base: number) => base * runScale

type Turn = {
	session: number
	startMinute: number
	hasEnd: boolean
	durationMinutes: number
	wallClockSkewMinutes: number
	reportsMonotonicDuration: boolean
	countingMode: CountingMode
}

const turnArbitrary: fc.Arbitrary<Turn> = fc.record({
	session: fc.integer({ min: 0, max: 40 }),
	startMinute: fc.integer({ min: 0, max: 7 * 24 * 60 }),
	hasEnd: fc.boolean(),
	durationMinutes: fc.integer({ min: 0, max: 180 }),
	wallClockSkewMinutes: fc.integer({ min: -30, max: 30 }),
	reportsMonotonicDuration: fc.boolean(),
	countingMode: fc.constantFrom<CountingMode>('normal', 'no-grace', 'excluded'),
})
const turnsArbitrary = fc.array(turnArbitrary, { maxLength: 25 })
// Two events per turn at most, so 50 keys can order every event.
const shuffleKeysArbitrary = fc.array(fc.nat(), { minLength: 50, maxLength: 50 })
const nowArbitrary = fc.integer({ min: 0, max: 8 * 24 * 60 }).map((value) => weekStartMs + value * minute)

function storedEvent(
	sequence: number,
	turn: Turn,
	kind: StoredWorkEvent['kind'],
	atMs: number,
	monotonicDurationMs?: number,
): StoredWorkEvent {
	return {
		eventId: `event-${sequence}`,
		sourceInstance: source,
		sourceSequence: sequence,
		sessionId: `session-${turn.session}`,
		kind,
		occurredAt: new Date(atMs).toISOString(),
		occurredAtMs: atMs,
		schemaVersion: 1,
		receivedAt: new Date(atMs).toISOString(),
		receivedAtMs: atMs,
		countingMode: turn.countingMode,
		...(monotonicDurationMs === undefined ? {} : { monotonicDurationMs }),
	}
}

/** One turn per session, as the plugin records it. */
function eventsFor(turns: readonly Turn[]): StoredWorkEvent[] {
	const seen = new Set<number>()
	const events: StoredWorkEvent[] = []
	let sequence = 0
	for (const turn of turns) {
		if (seen.has(turn.session)) continue
		seen.add(turn.session)
		const startMs = weekStartMs + turn.startMinute * minute
		events.push(storedEvent(++sequence, turn, 'agent.start', startMs))
		if (turn.hasEnd) {
			events.push(
				storedEvent(
					++sequence,
					turn,
					'agent.end',
					startMs + (turn.durationMinutes + turn.wallClockSkewMinutes) * minute,
					turn.reportsMonotonicDuration ? turn.durationMinutes * minute : undefined,
				),
			)
		}
	}
	return events
}

function totalMs(events: readonly StoredWorkEvent[], nowMs: number): number {
	return buildGlobalIntervals(events, nowMs).reduce(
		(total, interval) => total + interval.endMs - interval.startMs,
		0,
	)
}

describe('aggregation properties', () => {
	test('union covers exactly the input minutes and stays sorted and separated', () => {
		const intervalArbitrary: fc.Arbitrary<Interval> = fc
			.tuple(fc.integer({ min: 0, max: 200 }), fc.integer({ min: -5, max: 60 }))
			.map(([start, length]) => ({ startMs: start * minute, endMs: (start + length) * minute }))
		fc.assert(
			fc.property(fc.array(intervalArbitrary, { maxLength: 30 }), (intervals) => {
				const union = unionIntervals(intervals)
				for (const [index, interval] of union.entries()) {
					expect(interval.endMs).toBeGreaterThan(interval.startMs)
					if (index > 0) expect(interval.startMs).toBeGreaterThan(union[index - 1]!.endMs)
				}
				const covers = (list: readonly Interval[], atMs: number) =>
					list.some((interval) => interval.startMs <= atMs && atMs < interval.endMs)
				for (let value = -10; value < 280; value += 1) {
					expect(covers(union, value * minute)).toBe(covers(intervals, value * minute))
				}
			}),
			{ numRuns: runs(2_000) },
		)
	})

	test('summary does not depend on event order or redelivery', () => {
		fc.assert(
			fc.property(turnsArbitrary, nowArbitrary, shuffleKeysArbitrary, (turns, nowMs, keys) => {
				const events = eventsFor(turns)
				const shuffled = events
					.map((event, index) => ({ event, key: keys[index]! }))
					.sort((left, right) => left.key - right.key)
					.map(({ event }) => event)
				const redelivered = [...events, ...events.filter((_, index) => index % 2 === 0)]
				const expected = summarizeWork(events, nowMs)
				expect(summarizeWork(shuffled, nowMs)).toEqual(expected)
				expect(summarizeWork(redelivered, nowMs)).toEqual(expected)
			}),
			{ numRuns: runs(1_000) },
		)
	})

	test('thread counting is monotone: normal >= no-grace >= excluded', () => {
		fc.assert(
			fc.property(turnsArbitrary, nowArbitrary, fc.integer({ min: 0, max: 40 }), (turns, nowMs, session) => {
				const withMode = (countingMode: CountingMode) =>
					totalMs(
						eventsFor(turns.map((turn) => (turn.session === session ? { ...turn, countingMode } : turn))),
						nowMs,
					)
				const normal = withMode('normal')
				const noGrace = withMode('no-grace')
				expect(normal).toBeGreaterThanOrEqual(noGrace)
				expect(noGrace).toBeGreaterThanOrEqual(withMode('excluded'))
			}),
			{ numRuns: runs(1_000) },
		)
	})

	test('daily time stays within the day and the week, and never passes now', () => {
		fc.assert(
			fc.property(turnsArbitrary, nowArbitrary, (turns, nowMs) => {
				const events = eventsFor(turns)
				const summary = summarizeWork(events, nowMs)
				expect(summary.daily.worked_minutes).toBeLessThanOrEqual(24 * 60)
				expect(summary.daily.worked_minutes).toBeLessThanOrEqual(summary.weekly.worked_minutes)
				for (const interval of buildGlobalIntervals(events, nowMs)) {
					expect(interval.endMs).toBeLessThanOrEqual(nowMs)
				}
			}),
			{ numRuns: runs(1_000) },
		)
	})

	test('a late end event never shrinks a normal turn', () => {
		fc.assert(
			fc.property(turnsArbitrary, nowArbitrary, (turns, nowMs) => {
				const events = eventsFor(turns.map((turn) => ({ ...turn, countingMode: 'normal' as const })))
				const startsOnly = events.filter((event) => event.kind === 'agent.start')
				expect(totalMs(events, nowMs)).toBeGreaterThanOrEqual(totalMs(startsOnly, nowMs))
			}),
			{ numRuns: runs(1_000) },
		)
	})
})
