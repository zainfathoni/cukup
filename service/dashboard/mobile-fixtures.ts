import { parseGroups, type ProjectGroups } from '../groups.ts'
import type { AttributedStoredWorkEvent } from '../types.ts'
import { createDemoStore, DEMO_NOW, demoGroups, demoInitialSelection } from './demo-data.ts'
import { filterLinks } from './filter-links.ts'
import { buildDashboardReport, dashboardSnapshotReader, type DashboardReportStore } from './report-builder.ts'
import type { DashboardReport, Track } from './report.ts'

const tracks: Track[] = ['work', 'play', 'all']

export const overlapGroups = parseGroups([
	{ name: 'Studio', projects: ['studio'], track: 'work', periods: [{ start: '2026-08-01',
		limit: 'minimum', minutes: Array(7).fill(10), dates: { '2026-09-01': 0 } }] },
	{ name: 'Games', projects: ['games'], track: 'play', limit: 'hard', minutes: Array(7).fill(5) },
], '2026-08-31')

// The same open sessions as the phone/browser parity test, at noon in Jakarta.
const noon = Date.parse('2026-08-31T12:00:00+07:00')
function started(projectSlug: string, minutes: number): AttributedStoredWorkEvent {
	const occurredAtMs = noon - minutes * 60_000
	return {
		schemaVersion: 2, projectSlug, kind: 'agent.start', executorLabel: 'amp-orb',
		sourceInstance: projectSlug, sourceSequence: 1, sessionId: projectSlug, eventId: projectSlug,
		occurredAtMs, occurredAt: new Date(occurredAtMs).toISOString(),
		receivedAtMs: noon, receivedAt: new Date(noon).toISOString(),
	}
}

/** Complete, synthetic JSON responses for the native decoder. No service configuration or live data. */
export function mobileFixtures() {
	const demo = createDemoStore()
	const reports: Record<string, DashboardReport> = {}
	const links = filterLinks('fictional-demo')
	function capture(name: string, store: DashboardReportStore, now: number, groups?: ProjectGroups, selections: Track[] = ['work']) {
		const snapshot = dashboardSnapshotReader(store)()
		for (const track of selections) {
			const selection = { ...demoInitialSelection(), track }
			const report = buildDashboardReport(store, selection, now, groups, snapshot)
			links.attach(report, selection)
			reports[`${name}-${track}`] = { ...report, read_only: true }
		}
	}

	const groups = demoGroups(demo)
	const goalDate = '2026-08-10'
	const goals = Date.parse(`${goalDate}T23:00:00+07:00`)
	capture('goals', { ...demo, attributedEvents: () => demo.attributedEvents().filter(event => event.receivedAtMs <= goals) },
		goals, demoGroups(demo, goalDate), tracks)
	capture('limits', demo, DEMO_NOW, groups, tracks)
	const events = [started('studio', 10), started('games', 7)]
	capture('overlap', {
		liveSignal: () => undefined,
		events: () => events, attributedEvents: () => events, targetOverrides: () => new Map(),
		listBearerMetadata: () => [{ executorLabel: null, revokedAt: null }],
	}, noon, overlapGroups, tracks)
	capture('day-off', demo, Date.parse('2026-09-04T12:00:00+07:00'), groups)
	capture('sunday', demo, Date.parse('2026-09-06T23:59:00+07:00'), parseGroups([{
		name: 'Studio', track: 'work', projects: ['paper-kite'], periods: [{
			start: '2026-08-17', limit: 'range', minutes: Array(7).fill(60), upper: Array(7).fill(90),
			dates: { '2026-09-07': 0 },
		}],
	}], '2026-09-06'))
	capture('unscheduled', demo, DEMO_NOW, parseGroups([], '2026-08-31'))
	capture('unavailable', { ...demo, targetOverrides() { throw new Error('Schedule unavailable') } }, DEMO_NOW)
	return reports
}

if (import.meta.main) {
	for (const [name, report] of Object.entries(mobileFixtures())) {
		await Bun.write(`dist/mobile-fixtures/${name}.json`, JSON.stringify(report, null, 2) + '\n')
	}
}
