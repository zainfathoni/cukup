/**
 * The synthetic day behind every number in the explainer.
 *
 * All events are invented. The first three turns repeat the landing-page
 * illustration, so the site and the video agree. The real service code
 * computes every total from these events; nothing here is hand-summed.
 *
 * The Work classification is synthetic too: `garden` is a configured Work
 * project, so every other project, and Unassigned, counts as Play. It is an
 * example, not the owner's configuration.
 *
 * A separate routine example adds one synthetic routine thread to the
 * morning. Its turns are counted under each thread setting by the same
 * service code. It is not part of the synthetic day.
 */
import { buildGlobalIntervals, buildSessionIntervals, unionIntervals, type Interval } from '../../../service/aggregation.ts'
import { buildDashboardReport, buildTrackSummary, type DashboardReportStore } from '../../../service/dashboard/report-builder.ts'
import { renderDashboardDocument } from '../../../service/dashboard/render.ts'
import type { DashboardSelection } from '../../../service/dashboard/report.ts'
import type { AttributedStoredWorkEvent, CountingMode } from '../../../service/types.ts'

const minute = 60_000

/** A Tuesday in the service timezone (Asia/Jakarta, UTC+7, no daylight saving). */
export const civilDate = '2026-09-15'
const at = (clock: string) => Date.parse(`${civilDate}T${clock}:00+07:00`)

/** The report is taken in the evening, after the last turn and its 15-minute missing-end cap. */
export const nowMs = at('20:45')

/** One Amp turn: `end` is null when the turn never reported an end. */
export type SyntheticTurn = { start: string; end: string | null; machine: string; project: string }

export const turns: SyntheticTurn[] = [
	// The landing-page example.
	{ start: '09:10', end: '09:40', machine: 'laptop', project: 'garden' },
	{ start: '09:32', end: '09:50', machine: 'laptop', project: 'garden' },
	{ start: '10:40', end: '10:52', machine: 'laptop', project: 'garden' },
	// The rest of the day.
	{ start: '11:30', end: '12:20', machine: 'laptop', project: 'garden' },
	{ start: '13:30', end: '15:10', machine: 'laptop', project: 'garden' },
	// Parallel work on a second machine. It overlaps and counts once.
	{ start: '14:00', end: '14:40', machine: 'desktop', project: 'lantern' },
	{ start: '15:40', end: '17:30', machine: 'desktop', project: 'lantern' },
	{ start: '18:30', end: '19:40', machine: 'laptop', project: 'garden' },
	// A turn that never reported an end counts only its first 15 minutes.
	{ start: '20:10', end: null, machine: 'laptop', project: 'garden' },
]

export const events: AttributedStoredWorkEvent[] = turns.flatMap((turn, index) => {
	const n = index + 1
	const event = (kind: 'agent.start' | 'agent.end', sequence: number, ms: number): AttributedStoredWorkEvent => ({
		schemaVersion: 2,
		projectSlug: turn.project,
		eventId: `00000000-0000-7000-8000-${String(n * 10 + sequence).padStart(12, '0')}`,
		sourceInstance: `synthetic-${turn.machine}`,
		sourceSequence: sequence,
		sessionId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`,
		kind,
		occurredAt: new Date(ms).toISOString(),
		occurredAtMs: ms,
		receivedAt: new Date(ms + minute).toISOString(),
		receivedAtMs: ms + minute,
		executorLabel: turn.machine,
	})
	const start = event('agent.start', 1, at(turn.start))
	return turn.end === null ? [start] : [start, event('agent.end', 2, at(turn.end))]
})

const store: DashboardReportStore = {
	events: () => events.map(({ executorLabel: _, ...event }) => event),
	attributedEvents: () => events,
	targetOverrides: () => new Map(),
	listBearerMetadata: () => [
		{ executorLabel: 'laptop', revokedAt: null },
		{ executorLabel: 'desktop', revokedAt: null },
	],
}

/** The synthetic Work projects, as `CUKUP_WORK_PROJECTS` would set them. */
export const workProjects: ReadonlySet<string> = new Set(['garden'])

const selection: DashboardSelection = { projects: [], executors: [], range: { preset: 7 } }

export const report = buildDashboardReport(store, selection, nowMs, workProjects)

/** The real signed-in dashboard document for the synthetic day. */
export function dashboardDocument(): string {
	return renderDashboardDocument(report, selection)
}

const clock = (ms: number) =>
	new Intl.DateTimeFormat('en-GB', {
		timeZone: 'Asia/Jakarta',
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	}).format(new Date(ms))

const minutes = (intervals: readonly Interval[]) =>
	intervals.reduce((sum, interval) => sum + (interval.endMs - interval.startMs) / minute, 0)

/** Morning window shown in the explainer: the three landing-page turns. */
function morning() {
	const morningEvents = events.filter((event) => event.occurredAtMs < at('11:00'))
	const sessions = buildSessionIntervals(morningEvents, nowMs)
	const union = buildGlobalIntervals(morningEvents, nowMs)
	return {
		turns: turns.slice(0, 3).map((turn, index) => ({
			start: turn.start,
			end: turn.end,
			countedUntil: clock(sessions[index]!.endMs),
		})),
		union: union.map((interval) => ({ start: clock(interval.startMs), end: clock(interval.endMs) })),
		minutes: minutes(union),
	}
}

/** The Work and Play tracks: each unions its own turns, as the service does. */
function tracks() {
	const sessions = buildSessionIntervals(events, nowMs)
	const track = (name: 'work' | 'play') => {
		const work = name === 'work'
		const own = sessions.filter((interval) => {
			const slug = interval.start.projectSlug
			return (slug != null && workProjects.has(slug)) === work
		})
		const union = unionIntervals(own)
		const today = buildTrackSummary(store, name, nowMs, workProjects).today
		// The lanes must add up to what the service reports for the track.
		if (minutes(union) !== today.worked_minutes) {
			throw new Error(`${name} lane has ${minutes(union)} min; the service reports ${today.worked_minutes} min`)
		}
		return {
			projects: [...new Set(own.map((interval) => interval.start.projectSlug ?? 'Unassigned'))],
			union: union.map((interval) => ({ start: clock(interval.startMs), end: clock(interval.endMs) })),
			minutes: minutes(union),
			today,
		}
	}
	return { work: track('work'), play: track('play') }
}

/** Turns of the synthetic routine thread. One overlaps normal morning work; one does not. */
export const routineTurns = [
	{ start: '09:18', end: '09:26' },
	{ start: '11:25', end: '11:37' },
]

/**
 * The morning plus the routine thread under each setting. The service stores a
 * thread's setting on its sessions as `countingMode`, the field set here.
 */
function routines() {
	const morningEvents = events.filter((event) => event.occurredAtMs < at('11:00'))
	const routine = (mode: CountingMode): AttributedStoredWorkEvent[] =>
		routineTurns.flatMap((turn, index) => {
			const sessionId = `bbbbbbbb-bbbb-4bbb-8bbb-${String(index + 1).padStart(12, '0')}`
			const event = (kind: 'agent.start' | 'agent.end', sequence: number, clockTime: string): AttributedStoredWorkEvent => ({
				schemaVersion: 2,
				eventId: `00000000-0000-7000-9000-${String((index + 1) * 10 + sequence).padStart(12, '0')}`,
				sourceInstance: 'synthetic-laptop',
				sourceSequence: sequence,
				sessionId,
				kind,
				occurredAt: new Date(at(clockTime)).toISOString(),
				occurredAtMs: at(clockTime),
				receivedAt: new Date(at(clockTime) + minute).toISOString(),
				receivedAtMs: at(clockTime) + minute,
				executorLabel: 'laptop',
				countingMode: mode,
			})
			return [event('agent.start', 1, turn.start), event('agent.end', 2, turn.end)]
		})
	const normal = buildGlobalIntervals(morningEvents, nowMs)
	const result = (mode: CountingMode) => {
		const own = buildSessionIntervals(routine(mode), nowMs)
		const union = buildGlobalIntervals([...morningEvents, ...routine(mode)], nowMs)
		return {
			countedUntil: routineTurns.map((turn) => {
				const session = own.find((interval) => clock(interval.startMs) === turn.start)
				return session ? clock(session.endMs) : null
			}),
			union: union.map((interval) => ({ start: clock(interval.startMs), end: clock(interval.endMs) })),
			minutes: minutes(union),
		}
	}
	return {
		turns: routineTurns,
		normalUnion: normal.map((interval) => ({ start: clock(interval.startMs), end: clock(interval.endMs) })),
		normalMinutes: minutes(normal),
		modes: { normal: result('normal'), 'no-grace': result('no-grace'), excluded: result('excluded') },
	}
}

/** Everything the animation needs, as plain data. */
export function explainerData() {
	const today = report.overall.state === 'unavailable' ? null : report.overall.data.today
	if (!today) throw new Error('The synthetic report has no Today summary')
	const union = buildGlobalIntervals(events, nowMs)
	return {
		civilDate,
		timezone: report.timezone,
		asOf: clock(nowMs),
		morning: morning(),
		day: {
			turns: turns.map((turn, index) => ({ ...turn, index })),
			union: union.map((interval) => ({ start: clock(interval.startMs), end: clock(interval.endMs) })),
			minutes: minutes(union),
		},
		tracks: tracks(),
		routines: routines(),
		today,
	}
}
