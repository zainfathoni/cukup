import { addDays, startOfZonedDay, targetMinutesFor } from '../aggregation.ts'
import { SERVICE_TIMEZONE } from '../config.ts'
import { parseGroups } from '../groups.ts'
import type { AttributedStoredWorkEvent } from '../types.ts'
import type { DashboardReportStore } from './report-builder.ts'
import type { DashboardSelection } from './report.ts'

/** Frozen public fiction: never reads the clock, environment, files, or database. */
export const DEMO_DATE = '2026-08-31'
export const DEMO_NOW = Date.parse(`${DEMO_DATE}T16:00:00.000Z`) // 23:00 Jakarta
export const DEMO_HISTORY_START = '2026-06-03'
const studioStart = '2026-08-17'
const archive = ['sky-atlas', 'atlas-notes']
const studio = ['paper-kite', 'lantern-garden']

export function demoGroups(store: DashboardReportStore, today = DEMO_DATE) {
	const exceptions = [...store.targetOverrides()]
	return parseGroups([
		{ name: 'Atlas', track: 'work', projects: archive, periods: [{
			start: DEMO_HISTORY_START, end: '2026-08-16', limit: 'minimum', minutes: [480, 480, 480, 480, 480, 0, 0],
			dates: Object.fromEntries(exceptions.filter(([date]) => date < studioStart)),
		}] },
		{ name: 'Studio', track: 'work', projects: studio, periods: [{
			start: studioStart, limit: 'hard', minutes: [360, 360, 360, 360, 360, 0, 0],
			dates: Object.fromEntries(exceptions.filter(([date]) => date >= studioStart)),
		}] },
		{ name: 'Hobbies', track: 'play', projects: ['pixel-orchard', 'moon-melody'] },
	], today)
}

export function demoInitialSelection(): DashboardSelection {
	return { track: 'work', projects: [], executors: [], range: { preset: 30 } }
}

/** Ninety days of completed sessions, including intentional cross-lane overlaps. */
export function createDemoStore(): DashboardReportStore {
	const events: AttributedStoredWorkEvent[] = []
	const overrides = new Map<string, number>([
		['2026-06-12', 240], ['2026-06-19', 0],
		['2026-07-08', 240], ['2026-07-20', 0], ['2026-07-21', 0],
		['2026-08-06', 0], ['2026-08-12', 240], ['2026-08-21', 0],
		['2026-09-03', 240], ['2026-09-04', 0],
		['2026-09-07', 0], ['2026-09-08', 0], ['2026-09-09', 0], ['2026-09-10', 0], ['2026-09-11', 0],
		['2026-09-16', 240], ['2026-09-18', 0],
		['2026-10-01', 0], ['2026-10-02', 0], ['2026-10-12', 240], ['2026-10-23', 0],
	])
	let sessionIndex = 0
	function session(project: string, executor: string, start: number, minutes: number): void {
		if (minutes <= 0) return
		const index = ++sessionIndex
		for (const [offset, kind] of ['agent.start', 'agent.end'].entries()) {
			const at = start + offset * minutes * 60_000
			events.push({
				schemaVersion: 2,
				projectSlug: project,
				eventId: `00000000-0000-7000-8000-${String(index * 2 + offset).padStart(12, '0')}`,
				sourceInstance: `demo-source-${index}`,
				sourceSequence: offset + 1,
				sessionId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(index).padStart(12, '0')}`,
				kind: kind as 'agent.start' | 'agent.end',
				occurredAt: new Date(at).toISOString(),
				occurredAtMs: at,
				receivedAt: new Date(at + 5_000).toISOString(),
				receivedAtMs: at + 5_000,
				executorLabel: executor,
				countingMode: 'no-grace',
			})
		}
	}

	for (let index = 0; index < 90; index += 1) {
		const day = addDays({ year: 2026, month: 6, day: 3 }, index)
		const start = startOfZonedDay(day, SERVICE_TIMEZONE)
		const target = targetMinutesFor(day, overrides)
		// Alternate generous and short weeks, with individual missed/met days in each.
		const generousWeek = Math.floor((index + 2) / 7) % 2 === 0
		const workMinutes = target === 0
			? (index % 13 === 0 ? 90 : 0)
			: Math.max(60, target + (generousWeek ? 60 : -120) + (index % 5 - 2) * 30)
		const morning = Math.min(240, workMinutes)
		const afternoon = workMinutes - morning
		const projects = start < Date.parse(`${studioStart}T00:00:00+07:00`) ? archive : studio
		const firstProject = projects[index % 2]!
		const secondProject = projects[1 - index % 2]!
		session(firstProject, 'maple-laptop', start + 8 * 3_600_000, morning)
		session(secondProject, 'cloud-otter', start + 12.75 * 3_600_000, afternoon)
		// Nested activity must not inflate the unioned Work total.
		session(secondProject, 'cloud-otter', start + 9 * 3_600_000, Math.min(90, Math.max(0, morning - 60)))
		const playMinutes = [60, 120, 180, 225, 270, 0, 90][index % 7]!
		session(index % 2 === 0 ? 'pixel-orchard' : 'moon-melody', 'maple-laptop', start + 18 * 3_600_000, playMinutes)
		// Some Work and Play sessions overlap too; All remains a union, never a sum.
		if (index % 4 === 0) session('pixel-orchard', 'pocket-fox', start + 10 * 3_600_000, 45)
	}
	events.sort((left, right) => left.occurredAtMs - right.occurredAtMs || left.eventId.localeCompare(right.eventId))
	const credentials = ['maple-laptop', 'cloud-otter', 'pocket-fox'].map((executorLabel) => ({ executorLabel, revokedAt: null }))
	return {
		events: () => events.map(({ executorLabel: _, ...event }) => ({ ...event })),
		attributedEvents: () => events.map((event) => ({ ...event })),
		targetOverrides: () => new Map(overrides),
		listBearerMetadata: () => credentials.map((credential) => ({ ...credential })),
	}
}
