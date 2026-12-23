import { describe, expect, test } from 'bun:test'
import { configuredProjectRules, parseGroups } from '../groups.ts'
import { renderDashboardContent } from './render.ts'
import { preserveReportAsStale } from './controller.ts'
import type { AttributedStoredWorkEvent, StoredWorkEvent } from '../types.ts'
import {
	availableDashboardLabels,
	buildDashboardReport,
	parseDashboardSelection,
	trackPeriod,
	type DashboardReportStore,
} from './report-builder.ts'
import type { DashboardSelection, TimelineLane, TrendSeries } from './report.ts'

const minute = 60_000
const now = Date.parse('2026-08-31T05:00:00.000Z') // Monday noon in Jakarta

test('Schedule keeps the weekly cards and shows three Jakarta months of group exceptions', () => {
	const selection: DashboardSelection = { track: 'work', projects: [], executors: [], range: { preset: 7 } }
	const rules = parseGroups([
		{ name: 'Lab & Co', track: 'work', projects: [], periods: [{ start: '2026-12-01', limit: 'minimum',
			minutes: [360,360,360,360,360,300,0], dates: { '2026-12-01': 0, '2027-01-02': 150, '2027-01-05': 240 } }] },
		{ name: 'Library', track: 'work', projects: [], color: 'teal', periods: [{ start: '2027-01-01', limit: 'hard',
			minutes: Array(7).fill(120), dates: { '2027-01-02': 0 } }] },
		{ name: 'Game', track: 'play', projects: [], limit: 'soft', minutes: Array(7).fill(120) },
	])
	const report = buildDashboardReport(fixture().store, selection, Date.parse('2026-11-30T17:00Z'), rules)
	const render = (date?: string, group?: string) => renderDashboardContent(report, selection, false, false,
		{ page: 'schedule', history: { view: 'calendar' }, calendar: { date, group } })
	const html = render()
	expect(html).toContain('Group schedules')
	expect(html.match(/class="time-off-calendar"/g)).toHaveLength(3)
	expect(html).toContain('<caption>February 2027')
	expect(html).toContain('aria-current="date"><time datetime="2026-12-01">1</time>')
	expect(html).toContain('Library</strong>: No schedule')
	expect(html).toContain('Lab &amp; Co: Half · Minimum 2h 30m. Library: Full day off')
	expect(html).toContain('Lab &amp; Co: Rest day')
	expect(html).toContain('Lab &amp; Co: Custom · Minimum 4h')
	expect(html).toContain('>La½</span>')
	expect(html).toContain('color-teal">Li</span>')
	expect(html).not.toContain('Game')
	const filtered = render('2027-01-02', 'Library').split('class="calendar-detail"')[1]!
	expect(filtered).toContain('Library</strong>: Full day off')
	expect(filtered).not.toContain('Lab &amp; Co')
	expect(render('2026-11-30', 'Missing')).toBe(html)
})

test('Agenda combines only consecutive matching exceptions and the grid puts exceptions before rest days', () => {
	const selection: DashboardSelection = { track: 'work', projects: [], executors: [], range: { preset: 7 } }
	const rules = parseGroups(['Studio', 'Station', 'Field'].map((name, i) => ({
		name, track: 'work', projects: [], limit: 'hard', minutes: [120, 120, 120, 120, 120, i === 2 ? 90 : 0, 0],
		dates: i === 2 ? { '2026-09-03': 0, '2026-09-05': 0, '2026-09-07': 0, '2026-09-08': 0, '2026-09-10': 0 } : { '2026-09-04': 60 },
	})))
	const report = buildDashboardReport(fixture().store, selection, Date.parse('2026-09-03T17:00Z'), rules)
	const render = (group?: string, date?: string) => renderDashboardContent(report, selection, false, false,
		{ page: 'schedule', history: { view: 'calendar' }, calendar: { date, group } })
	const html = render()
	const agenda = html.split('class="calendar-agenda"')[1]!.split('class="time-off-months"')[0]!
	expect(agenda).not.toContain('2026-09-03')
	expect(agenda).not.toContain('2026-09-06')
	expect(agenda).toContain('Sep 7–8')
	expect(agenda).toContain('Studio: 5, 6, 12, 13, 19, 20, 26, 27')
	expect(agenda).toContain('time-off:agenda:2026-09-10')
	expect(agenda.match(/<li>/g)).toHaveLength(4)
	expect(html).toContain('>1·½</span>')
	const saturday = html.split('datetime="2026-09-05">5</time>')[1]!.split('</button>')[0]!
	expect(saturday).toMatch(/>F<.*rest">1<.*\+1.*All off/)
	expect(render('Studio')).not.toContain('All off')
	expect(render('Studio')).not.toContain('time-off:agenda:2026-09-05')
	expect(render(undefined, '2026-10-01')).toContain('No more exceptions this month.')
})

test('All off starts today because the calendar omits groups that ended earlier this month', () => {
	const selection: DashboardSelection = { track: 'work', projects: [], executors: [], range: { preset: 7 } }
	const rules = parseGroups([
		...['Studio', 'Field'].map(name => ({ name, track: 'work', projects: [], limit: 'hard', minutes: [60, 60, 60, 60, 60, 0, 0] })),
		{ name: 'Ended', track: 'work', projects: [], periods: [
			{ start: '2026-08-01', end: '2026-08-20', limit: 'hard', minutes: Array(7).fill(300) },
		] },
	])
	const report = buildDashboardReport(fixture().store, selection, Date.parse('2026-08-30T05:00Z'), rules)
	const html = renderDashboardContent(report, selection, false, false, { page: 'schedule', history: { view: 'calendar' } })
	const cell = (date: string) => html.split(`data-focus-key="time-off:${date}"`)[1]!.split('</button>')[0]!
	expect(cell('2026-08-15')).not.toContain('All off')
	expect(cell('2026-08-30')).toContain('All off')
})

test('Calendar uses the policy for the selected date, including leap day and stale reports', () => {
	const rules = parseGroups([{ name: 'Field', track: 'work', projects: [], periods: [
		{ start: '2028-02-29', end: '2028-02-29', limit: 'range', minutes: Array(7).fill(75), upper: Array(7).fill(180) },
		{ start: '2028-03-02', limit: 'soft', minutes: Array(7).fill(60) },
	] }])
	const selection: DashboardSelection = { track: 'all', projects: [], executors: [], range: { preset: 7 } }
	const report = buildDashboardReport(fixture().store, selection, Date.parse('2028-01-31T17:00Z'), rules)
	const detail = (date: string) => renderDashboardContent(preserveReportAsStale(report), selection, false, false,
		{ page: 'schedule', history: { view: 'calendar' }, calendar: { date } }).split('class="calendar-detail"')[1]
	expect(detail('2028-02-29')).toContain('Target range 1h 15m to 3h')
	expect(detail('2028-03-01')).toContain('No schedule')
	expect(detail('2028-03-02')).toContain('Soft limit 1h')
})

type Credential = ReturnType<DashboardReportStore['listBearerMetadata']>[number]

function session(options: {
	index: number
	source: string
	project?: string
	executor: string
	start: number
	end?: number
	schema?: 1 | 2
	receivedOffset?: number
}): AttributedStoredWorkEvent[] {
	const schemaVersion = options.schema ?? (options.project ? 2 : 1)
	const event = (
		kind: 'agent.start' | 'agent.end',
		sequence: number,
		at: number,
	): AttributedStoredWorkEvent => ({
		schemaVersion,
		...(options.project ? { projectSlug: options.project } : {}),
		eventId: `00000000-0000-7000-8000-${String(options.index * 10 + sequence).padStart(12, '0')}`,
		sourceInstance: options.source,
		sourceSequence: sequence,
		sessionId: `aaaaaaaa-aaaa-4aaa-8aaa-${String(options.index).padStart(12, '0')}`,
		kind,
		occurredAt: new Date(at).toISOString(),
		occurredAtMs: at,
		receivedAt: new Date(at + (options.receivedOffset ?? minute)).toISOString(),
		receivedAtMs: at + (options.receivedOffset ?? minute),
		executorLabel: options.executor,
	})
	const values = [event('agent.start', options.index * 2 - 1, options.start)]
	if (options.end !== undefined) values.push(event('agent.end', options.index * 2, options.end))
	return values
}

function fixture(targetOverrides = new Map<string, number>()): {
	store: DashboardReportStore
	events: AttributedStoredWorkEvent[]
	credentials: Credential[]
} {
	const base = Date.parse('2026-08-31T01:00:00.000Z')
	// With 15-minute grace, Monday intervals relative to base are [0,75],
	// [30,105], and [45,90]: union 105m; machine-a union 90m.
	// Sunday's five-minute v1 session counts for 20m, including historical grace.
	const events = [
		...session({
			index: 1,
			source: 'source-a',
			project: 'alpha',
			executor: 'machine-a',
			start: base,
			end: base + 60 * minute,
			receivedOffset: 5 * minute,
		}),
		...session({
			index: 2,
			source: 'source-b',
			project: 'alpha',
			executor: 'amp-orb',
			start: base + 30 * minute,
			end: base + 90 * minute,
			receivedOffset: 10 * minute,
		}),
		...session({
			index: 3,
			source: 'source-c',
			project: 'beta',
			executor: 'machine-a',
			start: base + 45 * minute,
			end: base + 75 * minute,
			receivedOffset: 20 * minute,
		}),
		...session({
			index: 4,
			source: 'source-d',
			executor: 'retired-machine',
			start: base - 24 * 60 * minute,
			end: base - 24 * 60 * minute + 5 * minute,
			schema: 1,
		}),
	]
	const credentials: Credential[] = [
		{ executorLabel: 'machine-a', revokedAt: '2026-08-01T00:00:00.000Z' },
		{ executorLabel: 'machine-a', revokedAt: null },
		{ executorLabel: 'retired-machine', revokedAt: '2026-08-02T00:00:00.000Z' },
		{ executorLabel: null, revokedAt: null },
	]
	return {
		events,
		credentials,
		store: {
			events: () => events.map(({ executorLabel: _, ...event }) => event),
			attributedEvents: () => events,
			targetOverrides: () => targetOverrides,
			listBearerMetadata: () => credentials,
		},
	}
}

test('fresh unassigned activity suspends minimum warnings on All and Work only until expiry', () => {
	const { store, events } = fixture()
	const groups = parseGroups([{ name: 'Studio', projects: ['studio'], track: 'work',
		periods: [{ start: '2026-08-01', limit: 'minimum', minutes: Array(7).fill(90) }] }], '2026-08-31')
	const source = { source: 'desk', executor: 'desk' }
	events.splice(0, events.length, ...session({ ...source, index: 1, project: 'studio', start: now - 30 * minute, end: now - 25 * minute }),
		...session({ ...source, index: 2, start: now - minute }))
	for (const track of ['all', 'work'] as const) {
		const selection = { projects: [], executors: [], track, range: { preset: 7 as const } }
		for (const state of ['running', 'awaiting-approval'] as const) {
			store.liveSignal = start_id => ({ start_id, observed_ms: now, state })
			const report = buildDashboardReport(store, selection, now, groups)
			expect(report.live?.find(p => p.project === 'Unassigned')?.state).toBe(state)
			expect(renderDashboardContent(report, selection)).not.toContain('Studio is not running')
			const expired = buildDashboardReport(store, selection, now + 150_000, groups)
			expect(renderDashboardContent(expired, selection)).toContain('Studio is not running')
		}
	}
})

test('a missing stop blocks the minimum warning for only 15 minutes after the last observation', () => {
	const { store, events } = fixture()
	const groups = parseGroups([{ name: 'Studio', projects: ['studio'], track: 'work',
		periods: [{ start: '2026-08-01', limit: 'minimum', minutes: Array(7).fill(90) }] }], '2026-08-31')
	const selection = { projects: [], executors: [], range: { preset: 7 as const } }
	const project = { project: 'studio', source: 'desk', executor: 'desk' }
	events.splice(0, events.length, ...session({ ...project, index: 1, start: now - 15 * minute }),
		...session({ ...project, index: 2, start: now - 2 * minute, end: now - minute }))
	store.liveSignal = () => undefined
	const report = (at: number) => buildDashboardReport(store, selection, at, groups)
	const pending = report(now - 1)
	expect(pending.live?.[0]?.state).toBe('unconfirmed')
	expect(renderDashboardContent(pending, selection)).not.toContain('Studio is not running')
	const expired = report(now)
	expect(expired.live).toEqual([{ project: 'studio', state: 'stopped', observed_at: new Date(now - minute).toISOString() }])
	expect(renderDashboardContent(expired, selection)).toContain('Studio is not running')
	store.liveSignal = start_id => ({ start_id, observed_ms: now, state: 'running' })
	expect(report(now).live?.[0]?.state).toBe('running')
	expect(report(now).overall).toEqual(expired.overall)
})

test('a restart delays inferred stops without refreshing old observations or hiding active turns', () => {
	const { store, events } = fixture()
	const project = { project: 'studio', source: 'desk', executor: 'desk' }
	const start = now - 60 * minute
	events.splice(0, events.length, ...session({ ...project, index: 1, start }))
	const restarted = { ...store, liveHistorySince: now, liveSignal: () => undefined }
	const status = (at: number) => buildDashboardReport(restarted,
		{ projects: [], executors: [], range: { preset: 7 } }, at).live?.[0]
	expect(status(now + 15 * minute - 1)).toEqual({ project: 'studio', state: 'unconfirmed', observed_at: new Date(start).toISOString() })
	expect(status(now + 15 * minute)?.state).toBe('stopped')
	events.push(...session({ ...project, index: 2, start: now + 14 * minute }))
	expect(status(now + 15 * minute)?.state).toBe('running')
	expect(status(now + 28 * minute)?.state).toBe('unconfirmed')
	expect(status(now + 29 * minute)?.state).toBe('stopped')
})

test('presence keeps confirmed stops and uncertain turns separate from counted time', () => {
	const { store, events } = fixture()
	store.liveSignal = () => undefined
	const project = { project: 'studio', source: 'desk', executor: 'desk' }
	const friday = now - 72 * 60 * minute
	events.splice(0, events.length, ...session({ ...project, index: 1, start: friday - minute, end: friday }))
	const report = () => buildDashboardReport(store, { projects: [], executors: [], range: { preset: 7 } }, now)
	expect(report().live?.[0]?.state).toBe('stopped')
	events.push(...session({ ...project, index: 2, start: now - 30 * minute, end: now - 25 * minute }))
	const before = report().overall
	events.push(...session({ ...project, index: 3, start: now - minute }).map(event => ({ ...event, countingMode: 'excluded' as const })))
	expect(report().live?.[0]?.state).toBe('running')
	expect(report().overall).toEqual(before)
	events.pop()
	events.push(...session({ ...project, index: 4, start: now + 5 * minute, receivedOffset: -5 * minute }))
	expect(report().live).toEqual([{ project: 'studio', state: 'running', observed_at: new Date(now).toISOString() }])
	events.pop()
	events.push(...session({ ...project, index: 5, start: now - 5 * minute }))
	expect(report().live?.[0]?.state).toBe('unconfirmed')
	const threadKey = 'b'.repeat(64)
	events.at(-1)!.threadKey = threadKey
	events.push(...session({ ...project, index: 6, start: now - minute, end: now }).map(event => ({ ...event, threadKey })))
	expect(report().live?.[0]?.state).toBe('stopped')
	expect(JSON.stringify(report())).not.toContain(threadKey)
})

function readySeries(report: ReturnType<typeof buildDashboardReport>): TrendSeries[] {
	if (report.trend.state === 'unavailable') throw new Error('Expected trend')
	return report.trend.data.series
}

/** Minutes covered by a whole lane dimension, unioned across its lanes. */
function laneUnionMinutes(lanes: readonly TimelineLane[]): number {
	const merged: Array<{ start: number; end: number }> = []
	for (const { start, end } of lanes.flatMap((lane) => lane.intervals)) {
		merged.push({ start: Date.parse(start), end: Date.parse(end) })
	}
	merged.sort((left, right) => left.start - right.start)
	let total = 0
	let cursor = -Infinity
	for (const interval of merged) {
		total += Math.max(0, interval.end - Math.max(interval.start, cursor))
		cursor = Math.max(cursor, interval.end)
	}
	return Math.floor(total / 60_000)
}

describe('dashboard selection validation', () => {
	test('accepts the three tracks and keeps omitted track compatible with All', () => {
		const labels = availableDashboardLabels(fixture().store)
		const base: DashboardSelection = { projects: [], executors: [], range: { preset: 7 } }
		for (const track of ['work', 'play', 'all'] as const) {
			expect(parseDashboardSelection({ ...base, track }, labels)).toEqual({ ...base, track })
		}
		for (const track of ['', 'WORK', 'unknown', null, [], true]) {
			expect(parseDashboardSelection({ ...base, track }, labels)).toBeUndefined()
		}
		expect(parseDashboardSelection(base, labels)).toEqual(base)
		expect(parseDashboardSelection({ ...base, track: 'all', extra: true }, labels)).toBeUndefined()
	})

	test('accepts only known labels and exact 7/30/90 or inclusive custom ranges up to 366 days', () => {
		const labels = availableDashboardLabels(fixture().store)
		expect(labels.projects).toContain('Unassigned')
		expect(labels.executors).toContain('unassigned-executor')
		expect(
			parseDashboardSelection(
				{
					projects: ['alpha'],
					executors: ['machine-a'],
					timeline_date: '2026-08-30',
					range: { preset: 30 },
				},
				labels,
			),
		).toEqual({
			projects: ['alpha'],
			executors: ['machine-a'],
			timeline_date: '2026-08-30',
			range: { preset: 30 },
		})
		expect(
			parseDashboardSelection(
				{
					projects: [],
					executors: [],
					range: { preset: 'custom', start_date: '2025-09-01', end_date: '2026-09-01' },
				},
				labels,
			),
		).toBeDefined()

		for (const invalid of [
			{ projects: [], executors: [], timeline_date: '2026-02-30', range: { preset: 7 } },
			{ projects: ['unknown'], executors: [], range: { preset: 7 } },
			{ projects: ['alpha', 'alpha'], executors: [], range: { preset: 7 } },
			{ projects: [], executors: ['unknown'], range: { preset: 7 } },
			{ projects: [], executors: [], range: { preset: 8 } },
			{ projects: [], executors: [], range: { preset: 7, extra: true } },
			{
				projects: [],
				executors: [],
				range: { preset: 'custom', start_date: '2025-08-31', end_date: '2026-09-01' },
			},
			{
				projects: [],
				executors: [],
				range: { preset: 'custom', start_date: '2026-02-30', end_date: '2026-03-01' },
			},
		]) {
			expect(parseDashboardSelection(invalid, labels)).toBeUndefined()
		}
	})
})

describe('next Work day off', () => {
	const selection: DashboardSelection = { track: 'play', projects: [], executors: [], range: { preset: 7 } }

	test('looks beyond Sunday and requires all active Work schedules to be off', () => {
		const groups = parseGroups([
			{ name: 'Studio', track: 'work', projects: ['alpha'], periods: [
				{ start: '2026-09-06', limit: 'range', minutes: Array(7).fill(0), upper: Array(7).fill(60), dates: { '2026-09-07': 0 } },
			] },
			{ name: 'Office', track: 'work', projects: ['beta'], limit: 'hard', minutes: [0, 60, 60, 60, 60, 0, 0] },
			{ name: 'Games', track: 'play', projects: ['games'], limit: 'soft', minutes: Array(7).fill(30) },
		])
		const { store } = fixture()
		for (const instant of ['2026-09-06T16:59Z', '2026-09-06T17:00Z']) {
			const report = buildDashboardReport(store, selection, Date.parse(instant), groups)
			expect(report.next_work_day_off).toEqual({ state: 'ready', data: { date: '2026-09-07', kind: 'day_off' } })
			expect(preserveReportAsStale(report).next_work_day_off?.state).toBe('stale')
		}
	})

	test('distinguishes a rest day, no scheduled day off and an unavailable schedule', () => {
		const { store } = fixture(new Map([['2026-08-31', 240]]))
		expect(buildDashboardReport(store, selection, now).next_work_day_off).toEqual({
			state: 'ready', data: { date: '2026-09-05', kind: 'rest_day' },
		})
		const groups = parseGroups([{ name: 'Studio', track: 'work', projects: ['alpha'], periods: [
			{ start: '2026-09-01', limit: 'hard', minutes: Array(7).fill(30), dates: { '2026-11-01': 0 } },
		] }])
		expect(buildDashboardReport(store, selection, now, groups).next_work_day_off).toEqual({ state: 'ready', data: null })
		store.targetOverrides = () => { throw new Error('Schedule unavailable') }
		expect(buildDashboardReport(store, selection, now).next_work_day_off?.state).toBe('unavailable')
	})
})

describe('project groups', () => {
	test.each([100, 101])('History respects the Activity filter limit for %i projects', count => {
		const { events, store } = fixture()
		const projects = Array.from({ length: count }, (_, i) => `studio-${i}`)
		for (const [i, project] of projects.entries()) {
			events.push(...session({ index: 100 + i, project, source: project, executor: 'local', start: now - 10 * minute, end: now - minute }))
		}
		const rules = parseGroups([{ name: 'Studio', track: 'work', projects, periods: [{ start: '2026-08-01', limit: 'minimum', minutes: Array(7).fill(60) }] }])
		const selection: DashboardSelection = { track: 'work', projects: [], executors: [], range: { preset: 7 } }
		const report = buildDashboardReport(store, selection, now, rules)
		const html = renderDashboardContent(report, selection, false, false, { page: 'history', history: { view: 'calendar', group: '0', step: 'day' } })
		const links = html.match(/href="\/app\/activity\?[^" ]*date=2026-08-31[^" ]*"/g) ?? []
		expect(links.length).toBe(count === 100 ? 2 : 0)
		expect(html.includes('Activity accepts up to 100 projects')).toBe(count > 100)
	})
	test.each(['play', 'archived'])('All cannot credit %s minutes to a Work minimum', source => {
		const rules = parseGroups([
			{ name: 'Work', track: 'work', projects: ['other'], periods: [{ start: '2026-08-01', limit: 'minimum', minutes: Array(7).fill(60) }] },
			{ name: 'Extra', track: source === 'play' ? 'play' : 'work', archived: source === 'archived', projects: ['alpha'] },
			{ name: 'Games', track: 'play', projects: ['game'], limit: 'hard', minutes: Array(7).fill(30) },
		])
		const report = buildDashboardReport(fixture().store, { track: 'all', projects: ['other', 'alpha'], executors: [], range: { preset: 7 } }, now, rules)
		expect(report.timeline).toMatchObject({ data: { day_period: { status: 'ACTIVITY', worked_minutes: 105 }, week_period: { status: 'ACTIVITY' } } })
	})
	test('unrelated minutes cannot complete a dated minimum', () => {
		const rules = parseGroups([
			{ name: 'Old', track: 'work', projects: ['other'], periods: [{ start: '2026-08-01', limit: 'minimum', minutes: Array(7).fill(90) }] },
			{ name: 'Future', track: 'work', projects: ['alpha', 'beta'], periods: [{ start: '2026-09-01', limit: 'hard', minutes: Array(7).fill(60) }] },
		])
		const report = buildDashboardReport(fixture().store, { track: 'work', projects: [], executors: [], range: { preset: 7 } }, now, rules)
		const recorded = { worked_minutes: 105, status: 'ACTIVITY' }
		expect(report.overall).toMatchObject({ data: { today: recorded } })
		expect(report.timeline).toMatchObject({ data: { day_period: recorded } })
		if (report.trend.state !== 'ready') throw Error('Missing History')
		expect(report.trend.data.days.at(-1)!.period).toMatchObject(recorded)
	})
	test('unlabelled history cannot establish a shortfall', () => {
		const { store, events } = fixture()
		for (const event of events) delete event.projectSlug
		const rules = parseGroups([{ name: 'Studio', track: 'work', projects: ['alpha'], periods: [{ start: '2026-08-01', limit: 'minimum', minutes: Array(7).fill(90) }] }])
		const selection = { track: 'work' as const, projects: [], executors: [], range: { preset: 7 as const } }
		const report = buildDashboardReport(store, selection, now, rules)
		const html = renderDashboardContent(report, selection, false, false, { page: 'history', history: { view: 'calendar', group: '0' } })
		expect(html).toContain('Incomplete records')
		expect(html).not.toContain('below target')
	})
	test.each([true, false])('Count simultaneous projects once, in the same group: %s', together => {
		const { store } = fixture()
		const rules = parseGroups([{ name: 'Studio', track: 'work', projects: together ? ['alpha', 'beta'] : ['alpha'],
			periods: [{ start: '2026-08-31', limit: 'minimum', minutes: Array(7).fill(90) }] }])
		for (const track of ['work', 'all'] as const) {
			const selection = { track, projects: [], executors: [], range: { preset: 7 as const } }
			const report = buildDashboardReport(store, selection, now, rules)
			if (report.trend.state !== 'ready') throw Error('Missing History')
			const row = report.trend.data.days.at(-1)!.allocation![0]!
			expect(row.ms).toBe(105 * minute)
			expect(row.projectOverlap).toBe(together ? 45 * minute : 0)
			expect(row.projects.alpha).toBe((together ? 60 : 105) * minute)
			const html = renderDashboardContent(report, selection, false, false, { page: 'history', history: { view: 'calendar', group: '0' } })
			expect(html.includes('Both projects · 45m')).toBe(together)
			expect(html.includes('fill="url(#shared-time)"')).toBe(together)
			expect(html).not.toContain('Overlap with other groups')
		}
	})
	test('History uses inclusive commitments and counts shared time once', () => {
		const { store } = fixture()
		const minutes = Array(7).fill(480)
		const first = { start: '2026-08-31', end: '2026-09-02', limit: 'minimum', minutes, dates: { '2026-09-01': 0 } }
		const old = { name: 'Old', track: 'work', projects: ['alpha'], archived: true, periods: [first] }
		expect(() => parseGroups([{ ...old, periods: [first, { ...first, start: first.end }] }])).toThrow()
		const rules = parseGroups([old, { name: 'New', track: 'work', projects: ['beta'], periods: [{ start: '2026-09-03', limit: 'hard', minutes }] }])
		const report = buildDashboardReport(store, { track: 'work', projects: [], executors: [], range: { preset: 'custom', start_date: '2026-08-31', end_date: '2026-09-03' } }, now, rules)
		if (report.trend.state !== 'ready') throw Error('Missing History')
		const { days, weeks } = report.trend.data
		expect(days.map(d => d.allocation!.find(row => row.policy)?.policy?.minutes)).toEqual([480, 0, 480, 480])
		expect(days.map(d => d.period.target_minutes)).toEqual([480, 0, 480, 480])
		expect(weeks[0]!.period.status).toBe('ACTIVITY')
		expect(days[0]!.allocation?.map(a => [a.name, a.ms, a.share])).toEqual([['Old', 105 * minute, 82.5 * minute], ['New', 45 * minute, 22.5 * minute]])
		expect(days[1]!.allocation?.[0]?.policy?.state).toBe('Day off')
		expect(days[3]!.allocation?.[0]?.policy).toBeUndefined()
	})
	const selection: DashboardSelection = { projects: [], executors: [], range: { preset: 7 } }
	test('Activity counts each selected group once across the selected ISO week', () => {
		const rules = parseGroups([
			{ name: 'A', track: 'work', projects: ['alpha', 'notes'], limit: 'hard', minutes: [60, 0, 0, 0, 0, 0, 30], dates: { '2026-08-31': 80 } },
			{ name: 'B', track: 'work', projects: ['beta'], limit: 'soft', minutes: [20, 0, 0, 0, 0, 10, 0] },
		])
		const { store } = fixture()
		const filters = { ...selection, projects: ['alpha', 'notes'], executors: ['machine-a'], timeline_date: '2026-08-31' }
		const later = now + 7 * 86_400_000
		const report = buildDashboardReport(store, filters, later, rules)
		const html = renderDashboardContent(report, filters, false, false, { page: 'activity', history: { view: 'calendar' } })
		expect(html).toContain('Selected day: 1h 15m recorded; Combined limit 1h 20m')
		expect(html).toContain('Selected ISO week: 1h 15m recorded; Combined limit 1h 50m')
		const both = buildDashboardReport(store, { ...filters, projects: ['alpha', 'beta'] }, later, rules)
		expect(both.timeline).toMatchObject({ data: { day_period: { target_minutes: 100 }, week_period: { target_minutes: 140 } } })
	})
	test('all three Work views compare unfiltered totals with ceilings, excluding days off', () => {
		const rules = parseGroups([
			{ name: 'A', track: 'work', projects: ['alpha'], limit: 'hard', minutes: [60, 0, 0, 0, 0, 0, 5] },
			{ name: 'B', track: 'work', projects: ['beta'], limit: 'soft', minutes: [40, 0, 0, 0, 0, 0, 0] },
		])
		const filters: DashboardSelection = { ...selection, track: 'work', projects: ['beta'], range: { preset: 'custom', start_date: '2026-08-31', end_date: '2026-09-06' } }
		const report = buildDashboardReport(fixture().store, filters, now + 7 * 86_400_000, rules)
		for (const view of ['calendar', 'comparison', 'progress'] as const) {
			const html = renderDashboardContent(report, filters, false, false, { page: 'history', history: { view } })
			expect(html).toContain(`data-history-view="${view}"`)
			expect(html).toContain('1 of 2 completed days within limit')
			expect(html).toContain('1 of 1 completed weeks within limit')
			expect(html).not.toContain('Goal met')
			if (view === 'calendar') expect(html).toContain('1h 45m. Limit 1h 40m. Over limit.')
		}
	})

	test('merges overlapping active groups in Work', () => {
		const rules = parseGroups([
			{ name: 'BTA', track: 'work', projects: ['bta', 'bta-notes'] },
			{ name: 'Nakhoda', track: 'work', projects: ['nakhoda'] },
		])
		const { store, events } = fixture()
		for (const event of events) {
			if (event.sourceInstance === 'source-a') event.projectSlug = 'bta'
			if (event.sourceInstance === 'source-b') event.projectSlug = 'bta-notes'
			if (event.sourceInstance === 'source-c') event.projectSlug = 'nakhoda'
		}
		const work = buildDashboardReport(store, { ...selection, track: 'work' }, now, rules)
		expect(work.available_projects).toEqual(['bta', 'bta-notes', 'nakhoda'])
		expect(work.groups).toMatchObject({ data: [
			{ name: 'BTA', archived: false, today: 105 },
			{ name: 'Nakhoda', archived: false, projects: ['nakhoda'], today: 45 },
		] })
		expect(work.overall).toMatchObject({ data: { today: { worked_minutes: 105 } } })
	})

	test('warns only after the daily hard limit and keeps counting on weekends', () => {
		const rules = configuredProjectRules(`${import.meta.dir}/../../config/cukup.sqlite`)
		const sunday = now - 24 * 60 * minute
		for (const minutes of [120, 121]) {
			const { store, events } = fixture()
			events.push(...session({
				index: 5, source: 'weekend', executor: 'amp-orb', project: 'nakhoda',
				start: sunday - minutes * minute, end: sunday - 15 * minute,
			}))
			const report = buildDashboardReport(store, selection, sunday, rules)
			const overview = renderDashboardContent(report, selection)
			expect(overview).toContain('Nakhoda · Hard limit')
			if (minutes === 120) expect(overview).not.toContain('group-warning')
			else expect(overview).toContain('2h 1m · Limit 2h 0m<strong class="group-warning">Warning: 1m over the limit</strong>')
		}
	})

	test('shows an empty group without matching projects by name', () => {
		const rules = parseGroups([{ name: 'alpha', track: 'work', projects: [] }])
		const work = buildDashboardReport(fixture().store, { ...selection, track: 'work' }, now, rules)
		expect(work.available_projects).toEqual([])
		expect(renderDashboardContent(work, { ...selection, track: 'work' })).toContain('No projects assigned yet')
	})

	test('shows the limits of an empty Play group that replaces the default allowance', () => {
		const rules = parseGroups([{ name: 'Studio', track: 'play', projects: [], limit: 'soft', minutes: [30, 60, 0, 0, 0, 0, 0] }])
		const play = { ...selection, track: 'play' as const }
		const html = renderDashboardContent(buildDashboardReport(fixture().store, play, now, rules), play)
		expect(html).toContain('No projects assigned yet')
		expect(html).toContain('Studio · Today: 0m recorded; Limit 30m')
		expect(html).toContain('Studio · This week: 0m recorded; Limit 1h 30m')
		expect(html).toContain('Today: 1h 45m recorded; Combined limit 30m')
	})

	test('keeps archived activity in All and History without moving it to Play', () => {
		const rules = configuredProjectRules(`${import.meta.dir}/../../config/cukup.sqlite`)
		const { store, events } = fixture()
		for (const event of events) {
			if (event.sourceInstance === 'source-a') event.projectSlug = 'bta'
			if (event.sourceInstance === 'source-b') event.projectSlug = 'bta-notes'
			if (event.sourceInstance === 'source-c') event.projectSlug = 'nakhoda'
		}
		const all = buildDashboardReport(store, selection, now, rules)
		expect(all.groups).toMatchObject({ data: [
			{ name: 'BTA', archived: true, range: 105, schedule: [] },
			{ name: 'Nakhoda', archived: false, range: 45, today_limit: 120 },
		] })
		expect(all.overall).toMatchObject({ data: { today: { worked_minutes: 105 } } })
		expect(renderDashboardContent(all, selection)).not.toContain('BTA')
		expect(renderDashboardContent(all, selection, false, false, { page: 'schedule', history: { view: 'calendar' } })).not.toContain('BTA')
		expect(renderDashboardContent(all, selection, false, false, { page: 'history', history: { view: 'calendar' } })).toContain('BTA · Archived')
		const stale = renderDashboardContent(preserveReportAsStale(all), { ...selection, range: { preset: 90 } }, false, false, { page: 'history', history: { view: 'calendar' } })
		expect(stale).toContain('2026-08-25<span class="group-range">to 2026-08-31</span>')
		expect(stale).not.toContain('Selected range')
		for (const [track, minutes] of [['work', 45], ['play', 0]] as const) {
			const report = buildDashboardReport(store, { ...selection, track }, now, rules)
			expect(report.timeline).toMatchObject({ data: { minutes } })
			expect(report.overall).toMatchObject({ data: { today: { worked_minutes: minutes } } })
		}
	})

	test('minimum bars fill to the goal, retain extra time and omit days off', () => {
		const { store } = fixture(new Map([['2026-08-31', 0]]))
		const rules = parseGroups([{ name: 'Studio', track: 'work', projects: ['alpha'], periods: [
			{ start: '2026-08-31', limit: 'minimum', minutes: [90, 90, 0, 0, 0, 0, 0] },
		] }])
		const overview = (date: number) => renderDashboardContent(buildDashboardReport(store, selection, date, rules), selection)
		const monday = overview(now)
		expect(monday).toContain('Studio · Today: 1h 45m of 1h 30m" value="90" max="90"')
		expect(monday).toContain('Target met')
		expect(monday).toContain('1h 45m of 3h 0m · 1h 15m to go')
		expect(monday).toContain('value="105" max="180"')
		const saturday = overview(now + 5 * 86_400_000)
		expect(saturday).toContain('0m · Off')
		expect(saturday.match(/<progress /g)).toHaveLength(1)
	})

	test.each([
		[120, 150, '15m to go'], [105, 150, 'In range'], [90, 105, 'In range'],
		[0, 120, 'In range'], [90, 100, '5m above target'], [105, 105, 'Target met'],
	] as const)('compares 105 minutes against the inclusive range %i to %i', (lower, upper, state) => {
		const { store } = fixture(new Map([['2026-08-31', 0]]))
		const rules = parseGroups([{ name: 'Studio', track: 'work', projects: ['alpha'], periods: [
			{ start: '2026-08-31', limit: 'range', minutes: [lower, 60, 0, 0, 0, 0, 0], upper: [upper, 90, 0, 0, 0, 0, 0] },
		] }])
		const overview = (date: number) => renderDashboardContent(buildDashboardReport(store, selection, date, rules), selection)
		const monday = overview(now).split('id="groups-title"')[1]!
		expect(monday.split('<dt>This week')[0]).toContain(state)
		expect(monday.match(/class="meter-upper"/g)).toHaveLength(2)
		expect(monday.includes('fill="url(#range-0-day)"')).toBe(upper > lower)
		expect(monday).toContain('fill="url(#range-0-week)"')
		expect(monday).toContain('Studio · This week: 1h 45m recorded; Target')
		const saturday = overview(now + 5 * 86_400_000)
		expect(saturday).toContain('0m · Off')
		expect(saturday.match(/group-meter target-range/g)).toHaveLength(1)
	})

	test('compares independent unions and applies exact dates before the weekly pattern', () => {
		const { store } = fixture(new Map([['2026-08-31', 0]]))
		const rules = parseGroups([
			{ name: 'A', track: 'work', projects: ['alpha'], limit: 'hard', minutes: [100, 20, 0, 0, 0, 0, 0], dates: { '2026-09-01': 0, '2026-09-05': 50 } },
			{ name: 'B', track: 'work', projects: ['beta'], limit: 'soft', minutes: [40, 0, 0, 0, 0, 0, 70] },
		])
		const report = buildDashboardReport(store, { ...selection, projects: ['beta'] }, now, rules)
		expect(report.groups).toMatchObject({ data: [
			{ today: 105, today_limit: 100, week_limit: 150 },
			{ today: 45, today_limit: 40, week_limit: 110 },
		] })
		const overview = renderDashboardContent(report, selection)
		expect(overview).toContain('1h 45m · Limit 1h 40m<strong class="group-warning">Warning: 5m over the limit</strong>')
		expect(overview).toContain('45m · Limit 40m<span class="group-reminder">Reminder: 5m over the limit</span>')
		expect(overview).toContain('aria-label="A · Today: 1h 45m recorded; Limit 1h 40m"')
		expect(overview).toContain('aria-label="B · This week: 45m recorded; Limit 1h 50m"')
		expect(overview.match(/class="group-meter"/g)).toHaveLength(4)
		expect(overview).toContain('Today: 1h 45m recorded; Soft limit 5h 20m · upper limit 6h 20m')
		expect(overview).toContain('Current week: 1h 45m recorded; Soft limit 25h 20m · upper limit 32h 20m')
		const work = { ...selection, track: 'work' as const }
		expect(renderDashboardContent(buildDashboardReport(store, work, now, rules), work)).toContain('35m remaining')
		const saturday = buildDashboardReport(store, selection, now + 5 * 86_400_000, rules)
		expect(saturday.groups).toMatchObject({ data: [{ today_limit: 50, week: 105 }, { today_limit: 0, week: 45 }] })
		expect(renderDashboardContent(saturday, selection).match(/class="group-meter"/g)).toHaveLength(3)
		const sunday = buildDashboardReport(store, selection, now + 6 * 86_400_000, rules)
		expect(sunday.groups).toMatchObject({ data: [{ today_limit: 0 }, { today_limit: 70 }] })
	})

	test('Play keeps the default weekend allowance without an active Play limit', () => {
		const rules = parseGroups([
			{ name: 'Old', track: 'play', projects: ['alpha'], archived: true },
			{ name: 'Current', track: 'play', projects: ['beta'] },
		])
		const play = { ...selection, track: 'play' as const }
		const saturday = now + 5 * 86_400_000
		const html = renderDashboardContent(buildDashboardReport(fixture().store, play, saturday, rules), play)
		expect(html).toContain('Today: 0m recorded; Soft limit 3h 0m · upper limit 4h 0m')
		expect(html).toContain('Current week: 45m recorded; Soft limit 21h 0m · upper limit 28h 0m')
	})

	test('Overview filters both the combined limit and recorded time by track', () => {
		const { store } = fixture()
		const rules = parseGroups([
			{ name: 'A', track: 'work', projects: ['alpha'], limit: 'hard', minutes: [100, 0, 0, 0, 0, 0, 0] },
			{ name: 'B', track: 'play', projects: ['beta'], limit: 'soft', minutes: [45, 0, 0, 0, 0, 0, 0] },
		])
		function overview(track: 'work' | 'play' | 'all') {
			const selected = { ...selection, track }
			return renderDashboardContent(buildDashboardReport(store, selected, now, rules), selected)
		}
		expect(overview('work')).toContain('Today: 1h 45m recorded; Combined limit 1h 40m')
		expect(overview('play')).toContain('Today: 45m recorded; Combined limit 45m')
		expect(overview('play')).toContain('AT LIMIT')
		expect(overview('all')).toContain('Today: 1h 45m recorded; Combined limit 2h 25m')
	})

	test('rejects conflicting project ownership and invalid schedules', () => {
		const group = { name: 'A', track: 'work', projects: ['alpha'], limit: 'hard', minutes: [0, 0, 0, 0, 0, 0, 1] }
		expect(() => parseGroups([group, { ...group, name: 'B', archived: true }])).toThrow('only once')
		for (const invalid of [{ minutes: [1] }, { dates: { '2026-02-29': 0 } }, { dates: { '2026-08-31': -1 } }, { limit: 'invalid' }]) {
			expect(() => parseGroups([{ ...group, ...invalid }])).toThrow('Group 1')
		}
	})
})

describe('track policy', () => {
	const monday = { year: 2026, month: 8, day: 31 }
	const none = new Map<string, number>()

	test('uses weekday Work goals and daily Play allowances on all seven days', () => {
		for (const day of [24, 25, 26, 27, 28, 29, 30]) {
			const date = { year: 2026, month: 8, day }
			const work = day < 29 ? 480 : 0
			expect(trackPeriod('work', 0, date, none).target_minutes).toBe(work)
			expect(trackPeriod('play', 0, date, none)).toMatchObject({ status: 'WITHIN', target_minutes: 180, upper_limit_minutes: 240 })
			expect(trackPeriod('all', 0, date, none)).toMatchObject({ status: 'WITHIN', target_minutes: day < 29 ? 660 : 180, upper_limit_minutes: day < 29 ? 720 : 240 })
		}
	})

	test('changes limit status only after each boundary, with no minimum to reach', () => {
		for (const [track, soft, upper, cases] of [
			['play', 180, 240, [
				[0, 'WITHIN', 180], [179, 'WITHIN', 1], [180, 'WITHIN', 0],
				[181, 'TOLERANCE', 1], [240, 'TOLERANCE', 60], [241, 'EXCEEDED', 1],
			]],
			['all', 660, 720, [
				[480, 'WITHIN', 180], [659, 'WITHIN', 1], [660, 'WITHIN', 0],
				[661, 'TOLERANCE', 1], [720, 'TOLERANCE', 60], [721, 'EXCEEDED', 1],
			]],
		] as const) {
			for (const [minutes, status, difference] of cases) {
				expect(trackPeriod(track, minutes, monday, none)).toEqual({
					status, worked_minutes: minutes, target_minutes: soft,
					upper_limit_minutes: upper, difference_minutes: difference,
				})
			}
		}
		expect(trackPeriod('all', 0, monday, none).status).toBe('WITHIN')
		for (const [minutes, status] of [[479, 'UNDER'], [480, 'COMPLETE'], [481, 'OVER']] as const) {
			expect(trackPeriod('work', minutes, monday, none).status).toBe(status)
		}
	})

	test('sums seven daily allowances and applies Work overrides without reducing Play', () => {
		expect(trackPeriod('work', 0, monday, none, 7).target_minutes).toBe(2400)
		expect(trackPeriod('play', 0, monday, none, 7)).toMatchObject({ target_minutes: 1260, upper_limit_minutes: 1680 })
		expect(trackPeriod('all', 0, monday, none, 7)).toMatchObject({ target_minutes: 3660, upper_limit_minutes: 4080 })
		for (const [goal, soft, upper] of [[0, 180, 240], [240, 420, 480]] as const) {
			const overrides = new Map([['2026-08-31', goal]])
			expect(trackPeriod('work', 0, monday, overrides).target_minutes).toBe(goal)
			expect(trackPeriod('all', 0, monday, overrides)).toMatchObject({ target_minutes: soft, upper_limit_minutes: upper })
			expect(trackPeriod('play', 0, monday, overrides)).toMatchObject({ target_minutes: 180, upper_limit_minutes: 240 })
		}
	})
})

describe('dashboard report aggregation', () => {
	test('does not let Play fill a Work shortfall or weekly headroom hide a daily limit breach', () => {
		const { store, events } = fixture()
		const base = Date.parse('2026-08-31T01:00:00Z')
		// End 15 minutes before each counted boundary to retain the exact Play limit.
		events.splice(0, events.length,
			...session({ index: 1, source: 'work', project: 'bta', executor: 'machine-a', start: base, end: base + 390 * minute }),
			...session({ index: 2, source: 'play', project: 'cukup', executor: 'machine-a', start: base + 420 * minute, end: base + 645 * minute }),
		)
		const evening = Date.parse('2026-08-31T14:00:00Z')
		// Counted intervals [0,405] and [420,660] are disjoint: All is 645m.
		for (const [track, minutes, status, target, difference] of [
			['work', 405, 'UNDER', 480, 75],
			['play', 240, 'TOLERANCE', 180, 60],
			['all', 645, 'WITHIN', 660, 15],
		] as const) {
			const report = buildDashboardReport(store, { track, projects: [], executors: [], range: { preset: 7 } }, evening, new Set(['bta']))
			if (report.overall.state === 'unavailable') throw new Error('Expected summary')
			expect(report.overall.data.today).toMatchObject({ worked_minutes: minutes, status, target_minutes: target, difference_minutes: difference })
		}
		// One extra minute exceeds today's Play limit even with room in the week.
		const end = events.at(-1)!
		end.occurredAtMs += minute
		end.occurredAt = new Date(end.occurredAtMs).toISOString()
		const play = buildDashboardReport(store, { track: 'play', projects: [], executors: [], range: { preset: 7 } }, evening, new Set(['bta']))
		if (play.overall.state === 'unavailable' || play.trend.state === 'unavailable') throw new Error('Expected panels')
		expect(play.overall.data.today.status).toBe('EXCEEDED')
		expect(play.overall.data.week.status).toBe('WITHIN')
		expect(play.trend.data.days.at(-1)!.period.status).toBe('EXCEEDED')
	})

	test('partitions sessions by exact start project before union, with Unassigned in Play', () => {
		const { store, events } = fixture()
		for (const event of events) {
			if (event.sourceInstance === 'source-a') event.projectSlug = 'bta'
			if (event.sourceInstance === 'source-b') event.projectSlug = 'bta-notes'
			if (event.sourceInstance === 'source-c') event.projectSlug = 'bta-notes-extra'
		}
		// Attribution belongs to the start, even if an end has a different label.
		events.find((event) => event.sourceInstance === 'source-a' && event.kind === 'agent.end')!.projectSlug = 'other'
		const base = Date.parse('2026-08-31T01:00:00.000Z')
		events.push(...session({ index: 5, source: 'unassigned', executor: 'machine-a', start: base + 120 * minute, end: base + 140 * minute }))
		const selection: DashboardSelection = { projects: [], executors: [], range: { preset: 7 } }
		const workProjects = new Set(['bta', 'bta-notes'])
		// 15-minute grace: Work [0,105], Play [45,90] + [120,155].
		// All unions the overlapping Work/Play interval once: 105 + 35 = 140m.
		for (const [track, minutes, projects] of [
			['work', 105, ['bta', 'bta-notes']],
			['play', 80, ['bta-notes-extra', 'Unassigned']],
			['all', 140, ['bta', 'bta-notes', 'bta-notes-extra', 'Unassigned']],
		] as const) {
			const report = buildDashboardReport(store, { ...selection, track }, now, workProjects)
			if (report.overall.state === 'unavailable' || report.timeline.state === 'unavailable' || report.trend.state === 'unavailable') throw new Error('Expected ready panels')
			expect(report.track).toBe(track)
			expect(report.available_projects).toEqual([...projects])
			expect(report.overall.data.today.worked_minutes).toBe(minutes)
			expect(report.overall.data.week.worked_minutes).toBe(minutes)
			expect(report.timeline.data.minutes).toBe(minutes)
			expect(report.timeline.data.week_minutes).toBe(minutes)
			expect(report.trend.data.series[0]!.points.at(-1)!.minutes).toBe(minutes)
			expect(report.trend.data.days.at(-1)!.period.worked_minutes).toBe(minutes)
			for (const period of [report.overall.data.today, report.overall.data.week, report.timeline.data.day_period, report.timeline.data.week_period, report.trend.data.days.at(-1)!.period]) {
				expect(period).toHaveProperty('target_minutes')
				if (track === 'work') expect(period).not.toHaveProperty('upper_limit_minutes')
				else expect(period).toHaveProperty('upper_limit_minutes')
			}
			const sunday = report.trend.data.days.find((day) => day.date === '2026-08-30')!
			expect(sunday.period.worked_minutes).toBe(track === 'work' ? 0 : 20)
		}
		expect(buildDashboardReport(store, selection, now)).toEqual(buildDashboardReport(store, { ...selection, track: 'all' }, now))
		const noWorkProjects = buildDashboardReport(store, { ...selection, track: 'work' }, now)
		expect(noWorkProjects.available_projects).toEqual([])
		expect(noWorkProjects.overall).toMatchObject({ data: { today: { worked_minutes: 0 } } })
		const filtered = buildDashboardReport(store, { ...selection, track: 'work', projects: ['bta'], executors: ['machine-a'] }, now, workProjects)
		if (filtered.overall.state === 'unavailable' || filtered.timeline.state === 'unavailable') throw new Error('Expected ready panels')
		expect(filtered.overall.data.today.worked_minutes).toBe(105)
		expect(filtered.timeline.data.minutes).toBe(75)
	})

	test('clips track time at Jakarta midnight and Monday, including sessions that cross the boundary', () => {
		const { store, events } = fixture()
		events.splice(0, events.length, ...session({
			index: 1, source: 'boundary', project: 'bta', executor: 'machine-a',
			start: Date.parse('2026-08-30T16:50:00Z'), end: Date.parse('2026-08-30T17:05:00Z'),
		}))
		// Count through 17:20Z: 10m before Jakarta midnight/Monday, 20m after.
		for (const [track, today, sunday] of [['work', 20, 10], ['play', 0, 0]] as const) {
			const report = buildDashboardReport(store, { track, projects: [], executors: [], timeline_date: '2026-08-30', range: { preset: 7 } }, now, new Set(['bta']))
			if (report.overall.state === 'unavailable' || report.timeline.state === 'unavailable' || report.trend.state === 'unavailable') throw new Error('Expected ready panels')
			expect(report.overall.data).toMatchObject({ today: { worked_minutes: today }, week: { worked_minutes: today } })
			expect(report.timeline.data.minutes).toBe(sunday)
			expect(report.timeline.data.week_minutes).toBe(sunday)
			expect(report.trend.data.days.at(-1)!.period).toMatchObject({ worked_minutes: today })
			expect(report.timeline.data.day_period.target_minutes).toBe(track === 'work' ? 0 : 180)
			expect(report.overall.data.today.target_minutes).toBe(track === 'work' ? 480 : 180)
		}
	})

	test('keeps global targets and trend globally unioned while OR/AND selections union underlying intervals', () => {
		const selection: DashboardSelection = {
			projects: ['alpha', 'beta'],
			executors: ['machine-a'],
			range: { preset: 7 },
		}
		const report = buildDashboardReport(fixture().store, selection, now)
		expect(report.overall.state).toBe('ready')
		if (report.overall.state === 'unavailable') throw new Error('Expected overall summary')
		expect(report.overall.data.today.worked_minutes).toBe(105)
		expect(report.overall.data.today.target_minutes).toBe(660)

		const series = readySeries(report)
		const today = (kind: TrendSeries['kind'], label?: string) =>
			series.find((value) => value.kind === kind && (label === undefined || value.label === label))!
				.points.at(-1)!.minutes
		expect(today('overall')).toBe(105)
		expect(today('project', 'alpha')).toBe(75)
		expect(today('project', 'beta')).toBe(45)
		expect(today('executor', 'machine-a')).toBe(90)
		expect(today('combined')).toBe(90)
		for (const targetless of series.filter((value) => value.kind !== 'overall')) {
			expect(targetless).not.toHaveProperty('status')
			expect(targetless).not.toHaveProperty('target_minutes')
		}
	})

	test('applies and clears overrides in the authoritative current summary without changing trend work', () => {
		const targetOverrides = new Map([['2026-08-31', 0]])
		const selection: DashboardSelection = { projects: [], executors: [], range: { preset: 7 } }
		const dayOff = buildDashboardReport(fixture(targetOverrides).store, selection, now)
		if (dayOff.overall.state === 'unavailable') throw new Error('Expected overall summary')
		expect(dayOff.overall.data.today).toMatchObject({ status: 'WITHIN', target_minutes: 180, upper_limit_minutes: 240 })
		expect(dayOff.overall.data.week.target_minutes).toBe(3_180)

		targetOverrides.set('2026-08-31', 240)
		const halfDay = buildDashboardReport(fixture(targetOverrides).store, selection, now)
		if (halfDay.overall.state === 'unavailable') throw new Error('Expected overall summary')
		expect(halfDay.overall.data.today).toMatchObject({
			status: 'WITHIN',
			worked_minutes: 105,
			target_minutes: 420,
			upper_limit_minutes: 480,
			difference_minutes: 315,
		})
		expect(halfDay.overall.data.week.target_minutes).toBe(3_420)

		targetOverrides.clear()
		const restored = buildDashboardReport(fixture(targetOverrides).store, selection, now)
		if (restored.overall.state === 'unavailable') throw new Error('Expected overall summary')
		expect(restored.overall.data.today).toMatchObject({ status: 'WITHIN', target_minutes: 660, upper_limit_minutes: 720 })
		expect(restored.overall.data.week.target_minutes).toBe(3_660)
		expect(readySeries(restored)).toEqual(readySeries(dayOff))
		expect(readySeries(halfDay)).toEqual(readySeries(dayOff))
	})

	test('derives concurrency from matching raw intervals instead of displayed-series sums', () => {
		const report = buildDashboardReport(
			fixture().store,
			{ projects: ['alpha', 'beta'], executors: ['machine-a'], range: { preset: 7 } },
			now,
		)
		if (report.timeline.state === 'unavailable') throw new Error('Expected timeline')
		expect(report.timeline.data.intervals.map(({ concurrency, start, end }) => ({
			concurrency,
			start: Date.parse(start),
			end: Date.parse(end),
		}))).toEqual([
			{
				concurrency: 1,
				start: Date.parse('2026-08-31T01:00:00.000Z'),
				end: Date.parse('2026-08-31T01:45:00.000Z'),
			},
			{
				concurrency: 2,
				start: Date.parse('2026-08-31T01:45:00.000Z'),
				end: Date.parse('2026-08-31T02:15:00.000Z'),
			},
			{
				concurrency: 1,
				start: Date.parse('2026-08-31T02:15:00.000Z'),
				end: Date.parse('2026-08-31T02:30:00.000Z'),
			},
		])
	})

	test('limits filter labels to activity in the selected ISO week', () => {
		const value = fixture()
		value.events.push(
			...session({
				index: 5,
				source: 'source-e',
				project: 'ends-at-boundary',
				executor: 'boundary-machine',
				start: Date.parse('2026-08-30T16:30:00.000Z'),
				end: Date.parse('2026-08-30T17:00:00.000Z'),
			}),
			...session({
				index: 6,
				source: 'source-f',
				project: 'crosses-boundary',
				executor: 'crossing-machine',
				start: Date.parse('2026-08-30T16:46:00.000Z'),
				end: Date.parse('2026-08-30T17:02:00.000Z'),
			}),
		)
		const report = buildDashboardReport(
			value.store,
			{ projects: [], executors: [], range: { preset: 7 } },
			now,
		)
		expect(report.timeline_date).toBe('2026-08-31')
		expect(report.available_projects).toEqual(['alpha', 'beta', 'crosses-boundary', 'ends-at-boundary'])
		expect(report.available_executors).toEqual(['amp-orb', 'boundary-machine', 'crossing-machine', 'machine-a'])

		const historical = buildDashboardReport(
			value.store,
			{
				projects: [],
				executors: [],
				timeline_date: '2026-08-30',
				range: { preset: 7 },
			},
			now,
		)
		expect(historical.timeline_date).toBe('2026-08-30')
		expect(historical.available_projects).toEqual([
			'crosses-boundary',
			'ends-at-boundary',
			'Unassigned',
		])
		expect(historical.available_executors).toEqual([
			'boundary-machine',
			'crossing-machine',
			'retired-machine',
		])
	})

	test('reports mixed-v1/v2 attribution and separate activity/synchronization and lineage states', () => {
		const report = buildDashboardReport(
			fixture().store,
			{ projects: [], executors: [], range: { preset: 7 } },
			now,
		)
		if (report.executors.state === 'unavailable') throw new Error('Expected executors')
		expect(report.executors.data.find((value) => value.label === 'machine-a')).toEqual({
			label: 'machine-a',
			last_activity_at: '2026-08-31T02:15:00.000Z',
			last_synchronized_at: '2026-08-31T02:35:00.000Z',
			credential_state: 'active',
		})
		expect(report.executors.data.find((value) => value.label === 'retired-machine')).toMatchObject({
			credential_state: 'revoked',
			last_activity_at: '2026-08-30T01:05:00.000Z',
		})
		expect(report.executors.data.find((value) => value.label === 'amp-orb')).toMatchObject({
			credential_state: 'not-applicable',
		})
		expect(report.executors.data.find((value) => value.label === 'unassigned-executor')).toEqual({
			label: 'unassigned-executor',
			last_activity_at: null,
			last_synchronized_at: null,
			credential_state: 'active',
		})
	})

	test('builds project and executor lanes that cover the same time without overlapping themselves', () => {
		const report = buildDashboardReport(
			fixture().store,
			{ projects: [], executors: [], range: { preset: 7 } },
			now,
		)
		if (report.timeline.state === 'unavailable') throw new Error('Expected timeline')
		const timeline = report.timeline.data
		expect(timeline.minutes).toBe(105)
		expect(timeline.week).toBe('2026-W36')
		expect(timeline.week_minutes).toBe(105)
		expect(timeline.lanes.map((lane) => `${lane.kind}:${lane.label}`)).toEqual([
			'project:alpha',
			'project:beta',
			'executor:machine-a',
			'executor:amp-orb',
		])
		expect(timeline.lanes.map((lane) => lane.minutes)).toEqual([105, 45, 90, 75])

		for (const lane of timeline.lanes) {
			for (let index = 1; index < lane.intervals.length; index += 1) {
				expect(Date.parse(lane.intervals[index]!.start)).toBeGreaterThan(
					Date.parse(lane.intervals[index - 1]!.end),
				)
			}
		}

		const projects = timeline.lanes.filter((lane) => lane.kind === 'project')
		const executors = timeline.lanes.filter((lane) => lane.kind === 'executor')
		expect(laneUnionMinutes(projects)).toBe(timeline.minutes)
		expect(laneUnionMinutes(executors)).toBe(timeline.minutes)
		// Each dimension covers the whole day, so adding its lanes overstates it.
		expect(projects.reduce((total, lane) => total + lane.minutes, 0)).toBeGreaterThan(timeline.minutes)
		expect(executors.reduce((total, lane) => total + lane.minutes, 0)).toBeGreaterThan(timeline.minutes)
	})

	test('builds the activity timeline for the selected historical date', () => {
		const targetOverrides = new Map([['2026-08-26', 240]])
		const report = buildDashboardReport(
			fixture(targetOverrides).store,
			{ projects: [], executors: [], timeline_date: '2026-08-30', range: { preset: 7 } },
			now,
		)
		if (report.timeline.state === 'unavailable') throw new Error('Expected timeline')
		expect(report.timeline.data.date).toBe('2026-08-30')
		expect(report.timeline.data.week).toBe('2026-W35')
		expect(report.timeline.data.minutes).toBe(20)
		expect(report.timeline.data.week_minutes).toBe(20)
		expect(report.timeline.data.day_period).toEqual({
			status: 'WITHIN',
			worked_minutes: 20,
			target_minutes: 180,
			upper_limit_minutes: 240,
			difference_minutes: 160,
		})
		expect(report.timeline.data.week_period).toEqual({
			status: 'WITHIN',
			worked_minutes: 20,
			target_minutes: 3_420,
			upper_limit_minutes: 3_840,
			difference_minutes: 3_400,
		})
		expect(report.timeline.data.lanes.map((lane) => `${lane.kind}:${lane.label}`)).toEqual([
			'project:Unassigned',
			'executor:retired-machine',
		])
	})

	test('applies and clears an override on the selected historical day without changing worked totals', () => {
		const targetOverrides = new Map([['2026-08-30', 60]])
		const value = fixture(targetOverrides)
		const selection: DashboardSelection = {
			projects: [],
			executors: [],
			timeline_date: '2026-08-30',
			range: { preset: 7 },
		}
		const overridden = buildDashboardReport(value.store, selection, now)
		if (overridden.timeline.state === 'unavailable') throw new Error('Expected timeline')
		expect(overridden.timeline.data.day_period).toEqual({
			status: 'WITHIN',
			worked_minutes: 20,
			target_minutes: 240,
			upper_limit_minutes: 300,
			difference_minutes: 220,
		})
		expect({
			minutes: overridden.timeline.data.minutes,
			week_minutes: overridden.timeline.data.week_minutes,
		}).toEqual({ minutes: 20, week_minutes: 20 })

		targetOverrides.clear()
		const restored = buildDashboardReport(value.store, selection, now)
		if (restored.timeline.state === 'unavailable') throw new Error('Expected timeline')
		expect(restored.timeline.data.day_period).toEqual({
			status: 'WITHIN',
			worked_minutes: 20,
			target_minutes: 180,
			upper_limit_minutes: 240,
			difference_minutes: 160,
		})
		expect({
			minutes: restored.timeline.data.minutes,
			week_minutes: restored.timeline.data.week_minutes,
		}).toEqual({ minutes: 20, week_minutes: 20 })
	})

	test('reports filtered time for the selected date and its ISO week, including week-only activity', () => {
		const value = fixture()
		value.events.push(
			...session({
				index: 5,
				source: 'source-e',
				project: 'alpha',
				executor: 'machine-a',
				start: Date.parse('2026-08-29T01:00:00.000Z'),
				end: Date.parse('2026-08-29T01:15:00.000Z'),
			}),
		)
		const report = buildDashboardReport(
			value.store,
			{ projects: [], executors: [], timeline_date: '2026-08-30', range: { preset: 7 } },
			now,
		)
		if (report.timeline.state === 'unavailable') throw new Error('Expected timeline')
		expect(report.timeline.data).toMatchObject({
			date: '2026-08-30',
			week: '2026-W35',
			minutes: 20,
			week_minutes: 50,
		})
	})

	test('uses the full ISO week across a calendar-year boundary independently of trend range', () => {
		const selection: DashboardSelection = {
			projects: [],
			executors: [],
			timeline_date: '2021-01-01',
			range: { preset: 'custom', start_date: '2026-08-31', end_date: '2026-08-31' },
		}
		const insideOnly = new Map([['2021-01-03', 240]])
		const beforeBoundary = new Map([...insideOnly, ['2020-12-27', 240]])
		const outsideBothBoundaries = new Map([...beforeBoundary, ['2021-01-04', 0]])
		const report = buildDashboardReport(fixture(outsideBothBoundaries).store, selection, now)
		if (report.timeline.state === 'unavailable') throw new Error('Expected timeline')
		expect(report.timeline.data.week).toBe('2020-W53')
		// Work contributes 2640m; seven daily allowances add 1260m and 1680m.
		expect(report.timeline.data.week_period).toEqual({
			status: 'WITHIN',
			worked_minutes: 0,
			target_minutes: 3_900,
			upper_limit_minutes: 4_320,
			difference_minutes: 3_900,
		})
		for (const overrides of [insideOnly, beforeBoundary]) {
			const boundaryReport = buildDashboardReport(fixture(overrides).store, selection, now)
			if (boundaryReport.timeline.state === 'unavailable') throw new Error('Expected timeline')
			expect(boundaryReport.timeline.data.week_period.target_minutes).toBe(3_900)
		}
		if (report.trend.state === 'unavailable') throw new Error('Expected trend')
		expect([report.trend.data.start_date, report.trend.data.end_date]).toEqual([
			'2026-08-31',
			'2026-08-31',
		])
	})

	test('keeps full historical weeks across year boundaries, with unioned weekend activity and adjusted goals', () => {
		const overrides = new Map([['2020-12-29', 240], ['2020-12-30', 0], ['2021-01-04', 0]])
		const { store, events } = fixture(overrides)
		const start = Date.parse('2020-12-28T02:00:00Z')
		// Historical 15m grace makes each short session 15m40s. The two
		// overlapping Monday sessions count once; Sunday adds another 15m40s.
		for (const [index, offset, project] of [[20, 0, 'alpha'], [21, 0, 'beta'], [22, 6, 'alpha'], [23, 7, 'alpha']] as const) {
			events.push(...session({ index, source: `historical-${index}`, project, executor: 'machine-a', start: start + offset * 86_400_000, end: start + offset * 86_400_000 + 40_000 }))
		}
		const selection: DashboardSelection = { track: 'work', projects: ['beta'], executors: ['machine-a'], range: { preset: 'custom', start_date: '2020-12-31', end_date: '2021-01-01' } }
		const report = buildDashboardReport(store, selection, now, new Set(['alpha', 'beta']))
		if (report.trend.state === 'unavailable') throw new Error('Expected trend')
		expect(report.trend.data.days.map((day) => day.period.worked_minutes)).toEqual([0, 0])
		expect(report.trend.data.weeks.map(({ days, ...week }) => week)).toEqual([{
			start_date: '2020-12-28', end_date: '2021-01-03',
			period: { status: 'UNDER', worked_minutes: 31, target_minutes: 1680, difference_minutes: 1649 },
		}])
		expect(report.trend.data.weeks[0]!.days.map((day) => [day.date, day.period.worked_minutes, day.period.target_minutes, day.cumulative_minutes])).toEqual([
			['2020-12-28', 15, 480, 15],
			['2020-12-29', 0, 240, 15],
			['2020-12-30', 0, 0, 15],
			['2020-12-31', 0, 480, 15],
			['2021-01-01', 0, 480, 15],
			['2021-01-02', 0, 0, 15],
			['2021-01-03', 15, 0, 31],
		])
		const unfiltered = buildDashboardReport(store, { ...selection, projects: [], executors: [], range: { preset: 'custom', start_date: '2020-12-28', end_date: '2021-01-03' } }, now, new Set(['alpha', 'beta']))
		if (unfiltered.trend.state === 'unavailable') throw new Error('Expected trend')
		expect(unfiltered.trend.data.weeks).toEqual(report.trend.data.weeks)
		// Weekly minutes round once, rather than adding two rounded 15m days.
		expect(unfiltered.trend.data.days.reduce((sum, day) => sum + day.period.worked_minutes, 0)).toBe(30)
	})

	test('restricts lanes to the selection without changing the globally unioned day details', () => {
		const selected = buildDashboardReport(
			fixture().store,
			{ projects: ['beta'], executors: [], range: { preset: 7 } },
			now,
		)
		if (selected.timeline.state === 'unavailable') throw new Error('Expected timeline')
		expect(selected.timeline.data.lanes.map((lane) => `${lane.kind}:${lane.label}`)).toEqual([
			'project:beta',
			'executor:machine-a',
		])
		expect(selected.timeline.data.minutes).toBe(45)
		expect(selected.timeline.data.day_period).toMatchObject({
			worked_minutes: 45,
			target_minutes: 660,
			status: 'WITHIN',
		})
		expect(selected.timeline.data.week_period).toMatchObject({
			worked_minutes: 45,
			target_minutes: 3_660,
			status: 'WITHIN',
		})

		if (selected.trend.state === 'unavailable') throw new Error('Expected trend')
		const today = selected.trend.data.days.at(-1)!
		expect(today.period.worked_minutes).toBe(105)
		expect(today.projects).toEqual([
			{ label: 'alpha', minutes: 105 },
			{ label: 'beta', minutes: 45 },
		])
	})

	test('gives every heatmap day a target-bearing verdict and a non-additive breakdown', () => {
		const report = buildDashboardReport(
			fixture().store,
			{ projects: [], executors: [], range: { preset: 7 } },
			now,
		)
		if (report.trend.state === 'unavailable') throw new Error('Expected trend')
		const days = report.trend.data.days
		const overall = readySeries(report).find((series) => series.kind === 'overall')!
		expect(days.map((day) => day.date)).toEqual(overall.points.map((point) => point.date))
		expect(days.map((day) => day.period.worked_minutes)).toEqual(
			overall.points.map((point) => point.minutes),
		)

		const today = days.at(-1)!
		expect(today).toMatchObject({
			date: '2026-08-31',
			interval_count: 1,
			first_activity_at: '2026-08-31T01:00:00.000Z',
			last_activity_at: '2026-08-31T02:45:00.000Z',
		})
		expect(today.period).toEqual({
			status: 'WITHIN',
			worked_minutes: 105,
			target_minutes: 660,
			upper_limit_minutes: 720,
			difference_minutes: 555,
		})
		expect(today.executors).toEqual([
			{ label: 'machine-a', minutes: 90 },
			{ label: 'amp-orb', minutes: 75 },
		])

		// Sunday still allows Play, so a short session stays within the limit.
		const sunday = days.find((day) => day.date === '2026-08-30')!
		expect(sunday.period).toEqual({
			status: 'WITHIN',
			worked_minutes: 20,
			target_minutes: 180,
			upper_limit_minutes: 240,
			difference_minutes: 160,
		})
		expect(sunday.projects).toEqual([{ label: 'Unassigned', minutes: 20 }])

		const idle = days.find((day) => day.date === '2026-08-27')!
		expect(idle).toMatchObject({ interval_count: 0, first_activity_at: null, last_activity_at: null })
		expect(idle.period.status).toBe('WITHIN')
		expect(idle.projects).toEqual([])
	})

	test('applies exact-date target overrides to heatmap day details', () => {
		const overrides = new Map([['2026-08-31', 0]])
		const report = buildDashboardReport(
			fixture(overrides).store,
			{ projects: [], executors: [], range: { preset: 7 } },
			now,
		)
		if (report.trend.state === 'unavailable') throw new Error('Expected trend')
		expect(report.trend.data.days.at(-1)!.period).toEqual({
			status: 'WITHIN',
			worked_minutes: 105,
			target_minutes: 180,
			upper_limit_minutes: 240,
			difference_minutes: 75,
		})
	})

	test('marks independently failed panels unavailable instead of replacing them with zero', () => {
		const value = fixture()
		const store: DashboardReportStore = {
			...value.store,
			events: () => {
				throw new Error('summary query failure')
			},
		}
		const report = buildDashboardReport(
			store,
			{ projects: [], executors: [], range: { preset: 7 } },
			now,
		)
		expect(report.overall).toEqual({
			state: 'unavailable',
			message: 'Working-time summary is unavailable.',
		})
		expect(report.timeline.state).toBe('ready')
		expect(report.trend.state).toBe('ready')
		expect(report.executors.state).toBe('ready')
	})
})
