import { createHash } from 'node:crypto'
import { buildGlobalIntervals } from './aggregation.ts'
import { IDLE_GRACE_MS, isCanonicalProjectSlug } from './config.ts'
import { isThreadKey } from './protocol.ts'
import type { AttributedStoredWorkEvent, CountingMode, StoredWorkEvent } from './types.ts'

export type ClaimedTurn = { start: number; end: number; until: number }
export type Claim = { project: string; account: string; turns: ClaimedTurn[] }

// Accept only opaque keys and closed intervals. Never persist the Amp export.
export function parseClaim(value: unknown, now: number): Claim | undefined {
	if (!value || typeof value !== 'object' || Object.keys(value).length !== 3) return
	const { project, account, turns } = value as Claim
	if (typeof project !== 'string' || !isCanonicalProjectSlug(project) || !isThreadKey(account) ||
		!Array.isArray(turns) || !turns.length || turns.length > 5000) return
	let previous = 0
	for (const turn of turns) {
		if (!turn || typeof turn !== 'object' || Object.keys(turn).length !== 3) return
		const { start, end, until } = turn
		if (![start, end, until].every(Number.isSafeInteger) || start < previous || start >= end ||
			end > until || until > now || until > end + IDLE_GRACE_MS) return
		previous = until
	}
	return { project, account, turns }
}

// Project claims into reports only. They never enter the collector's event log.
export function claimEvents(key: string, claim: Claim, mode: CountingMode, received: number): AttributedStoredWorkEvent[] {
	return claim.turns.flatMap(({ start, end, until }, index) => {
		const sessionId = `${key}:${start}`
		return ([start, end] as const).map((time, i) => ({
			schemaVersion: 2, projectSlug: claim.project, executorLabel: 'unassigned-executor',
			sourceInstance: 'claimed-turns', sessionId, sourceSequence: index * 2 + i + 1,
			eventId: `${sessionId}:${i}`, kind: i ? 'agent.end' : 'agent.start',
			occurredAtMs: time, occurredAt: new Date(time).toISOString(),
			receivedAtMs: received, receivedAt: new Date(received).toISOString(),
			threadKey: key, countingMode: mode, graceUntilMs: until,
		}))
	})
}

export function claimPreview(key: string, current: Claim | null, next: Claim | null, mode: CountingMode,
	events: StoredWorkEvent[], now: number) {
	const base = events.filter(e => e.sourceInstance !== 'claimed-turns' || !e.sessionId.startsWith(`${key}:`))
	const total = (claim: Claim | null) => buildGlobalIntervals(claim ? base.concat(claimEvents(key, claim, mode, now)) : base, now)
		.reduce((sum, interval) => sum + interval.endMs - interval.startMs, 0)
	const delta = total(next) - total(current)
	const revision = createHash('sha256').update(JSON.stringify([key, current, next, mode, delta])).digest('hex')
	return { revision, mode, delta, previous: current?.turns.length ?? 0,
		project: next?.project ?? current?.project, turns: next?.turns ?? current?.turns ?? [] }
}
