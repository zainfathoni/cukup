import { describe, expect, test } from 'bun:test'
import { mockDashboardReport } from './fixture.ts'
import { preserveReportAsStale } from './controller.ts'
import { mobileFixtures } from './mobile-fixtures.ts'
import { renderDashboardContent, renderDashboardDocument } from './render.ts'
import { trackPeriod } from './report-builder.ts'
import type { DashboardSelection } from './report.ts'
import type { DashboardNavigation } from './navigation.ts'

const selection: DashboardSelection = { projects: [], executors: [], range: { preset: 7 } }
const history: DashboardNavigation = { page: 'history', history: { view: 'calendar' } }
const activity: DashboardNavigation = { page: 'activity', history: { view: 'calendar' } }
const schedule: DashboardNavigation = { page: 'schedule', history: { view: 'calendar' } }

describe('dashboard rendering', () => {
	test('the first live Work minimum leads its status section, even on a day off', () => {
		const report = mobileFixtures()['overlap-all']!
		if (report.groups?.state !== 'ready') throw new Error('Missing groups')
		const goal = report.groups.data[0]!
		const observed_at = report.as_of
		report.live = [
			{ project: 'games', state: 'running', observed_at },
			{ project: 'other', state: 'awaiting-approval', observed_at },
			{ project: 'studio', state: 'awaiting-approval', observed_at },
		]
		const order = () => [...renderDashboardContent(report, selection).matchAll(/<li><strong>(?:<a [^>]+>)?([^<]+)/g)].map(m => m[1])
		expect(order()).toEqual(['studio', 'other', 'games'])
		goal.today_limit = 0
		expect(order()).toEqual(['studio', 'other', 'games'])
		report.live[2]!.state = 'unconfirmed'
		expect(order()).toEqual(['studio', 'games', 'other'])
		report.live[2]!.state = 'stopped'
		expect(order()).toEqual(['games', 'other'])
		report.live[2]!.state = 'awaiting-approval'
		goal.limit = 'hard'
		expect(order()).toEqual(['games', 'other', 'studio'])
	})

	test('puts active minimums first and separates project minutes from a shared limit', () => {
		const report = mobileFixtures()['overlap-all']!
		if (report.groups?.state !== 'ready') throw new Error('Missing groups')
		const [goal, limit] = report.groups.data
		report.groups.data = [{ ...limit!, projects: ['games', 'other'], today: 12 }, goal!]
		report.live = ['games', 'studio'].map(project => ({ project, state: 'running', observed_at: report.as_of }))
		const html = renderDashboardContent(report, selection)
		expect(html.indexOf('>studio</a>')).toBeLessThan(html.indexOf('>games</a>'))
		expect(html).toContain('href="#live-group-0">studio</a>')
		expect(html).toContain('games today: 7m / 5m · shared hard limit" value="5" max="5"')
		expect(html).toContain('other today: 0m / 5m · shared hard limit')
		goal!.today_limit = 0
		expect(renderDashboardContent(report, selection)).not.toContain('studio today:')
	})

	test('warns only for confirmed stops below each active daily minimum', () => {
		const report = mobileFixtures()['overlap-all']!
		if (report.groups?.state !== 'ready') throw new Error('Missing groups')
		const group = { ...report.groups.data[0]!, today_limit: 52 }
		const stopped = { project: 'studio', state: 'stopped' as const, observed_at: report.as_of }
		report.live = [stopped, { ...stopped, project: 'games' }]
		report.groups.data = [group, { ...group, name: 'Second', projects: ['games'] }]
		const html = () => renderDashboardContent(report, selection)
		expect(html().match(/is not running\./g)).toHaveLength(2)
		expect(html()).toContain('42m left')
		expect(html()).toContain('href="#live-group-1"')
		const stale = renderDashboardContent(preserveReportAsStale(report), selection)
		expect(stale).toContain('Live status unavailable')
		expect(stale).not.toContain('is not running.')
		for (const change of [{ today: 52 }, { today_limit: 0 }, { archived: true }, { limit: 'hard' }, { limit: 'soft' }] as const) {
			report.groups.data = [{ ...group, ...change }]
			expect(html()).not.toContain('is not running.')
		}
		report.groups.data = [{ ...group, projects: ['studio', 'games'] }]
		for (const state of ['running', 'awaiting-approval', 'unconfirmed'] as const) {
			report.live = [stopped, { ...stopped, project: 'games', state }]
			expect(html()).not.toContain('is not running.')
			expect(html()).toContain(`live-${state}`)
		}
		report.live = [stopped]
		expect(html()).not.toContain('is not running.')
	})

	test('renders one native radio selection, with All as the default', () => {
		const html = renderDashboardContent(mockDashboardReport, selection)
		expect(html.match(/type="radio" name="track"/g)).toHaveLength(3)
		expect(html).toContain('data-focus-key="track:all" checked')
		expect(html).not.toContain('data-focus-key="track:work" checked')
		expect(html).not.toContain('data-focus-key="track:play" checked')
		expect(html).toContain('aria-describedby="track-description"')
	})

	test('shows three time-off months from the current Jakarta month, including empty months across New Year', () => {
		const report = structuredClone(mockDashboardReport)
		report.as_of = '2026-11-30T17:15:00Z' // Dec 1 in Jakarta.
		report.upcoming_time_off = { state: 'ready', data: [
			{ date: '2027-01-29', target_minutes: 240 },
			{ date: '2027-03-01', target_minutes: 0 },
		] }
		const html = renderDashboardContent(report, { ...selection, timeline_date: '2026-08-05' }, false, false, schedule)
		expect([...html.matchAll(/<caption>(\w+ \d{4}) <span>([^<]+)<\/span><\/caption>/g)].map((match) => [match[1], match[2]])).toEqual([
			['December 2026', '0 full · 0 half'],
			['January 2027', '0 full · 1 half'],
			['February 2027', '0 full · 0 half'],
		])
		expect(html).not.toContain('<time datetime="2027-03-01">')
	})

	test('marks today and past weekdays in Jakarta without counting elapsed time off', () => {
		const report = structuredClone(mockDashboardReport)
		report.as_of = '2026-12-01T17:15:00Z' // Dec 2 in Jakarta.
		report.upcoming_time_off = {
			state: 'stale',
			message: 'Last known schedule.',
			last_successful_at: '2026-12-01T16:55:00Z',
			data: [{ date: '2026-12-01', target_minutes: 0 }],
		}
		const html = renderDashboardContent(report, selection, false, false, schedule)
		expect(html).toContain('<strong>Today:</strong> <time datetime="2026-12-02">Wed, Dec 2, 2026</time>')
		expect(html).toContain('<caption>December 2026 <span>0 full · 0 half</span></caption>')
		expect(html).toContain('<td class="time-off-past time-off-full"><time datetime="2026-12-01">1</time><span class="sr-only"> (past)</span><small>Full</small></td>')
		expect(html).toContain('<td aria-current="date"><time datetime="2026-12-02">2</time></td>')
		expect(html).toContain('<td><time datetime="2026-12-03">3</time></td>')
	})

	test('renders Work goals and Play allowances across summaries, timeline, and heatmap', () => {
		for (const track of ['work', 'play'] as const) {
			const report = structuredClone(mockDashboardReport)
			report.track = track
			if (report.overall.state === 'unavailable' || report.timeline.state === 'unavailable' || report.trend.state === 'unavailable') throw new Error('Expected ready panels')
			const monday = { year: 2026, month: 8, day: 31 }
			report.overall.data = { today: trackPeriod(track, 72, monday, new Map()), week: trackPeriod(track, 123, monday, new Map(), 7) }
			report.timeline.data.day_period = report.overall.data.today
			report.timeline.data.week_period = report.overall.data.week
			for (const day of report.trend.data.days) {
				day.period = trackPeriod(track, day.period.worked_minutes, { year: 2026, month: 8, day: Number(day.date.slice(-2)) }, new Map())
			}
			for (const week of report.trend.data.weeks) {
				week.period = trackPeriod(track, week.period.worked_minutes, { year: 2026, month: 8, day: Number(week.start_date.slice(-2)) }, new Map(), 7)
			}
			const selected = { ...selection, track }
			const html = renderDashboardContent(report, selected) + renderDashboardContent(report, selected, false, false, history) + renderDashboardContent(report, selected, false, false, activity)
			expect(html).toContain(`data-focus-key="track:${track}" checked`)
			expect(html).toContain(track === 'work' ? 'Goal calendar' : 'Play day-by-day')
			expect(html).toContain(track === 'work' ? 'Goal 8h 0m' : 'Soft limit 3h 0m · upper limit 4h 0m')
			expect(html).toContain(track === 'work' ? '6h 48m remaining' : '1h 48m before the soft limit')
			expect(html).toContain(track === 'work' ? 'NO GOAL' : 'WITHIN LIMIT')
			if (track === 'play') expect(html).toContain('Play is optional: a soft limit of 3 hours each day, with tolerance up to 4 hours, including weekends.')
			expect(html).toContain('verdict-meter')
			expect(html).not.toContain('undefined')
		}
	})

	test('defaults Work history to goals and excludes current, future, off, and boundary periods from rates', () => {
		const report = structuredClone(mockDashboardReport)
		report.track = 'work'
		if (report.trend.state === 'unavailable') throw new Error('Expected trend')
		const overrides = new Map([['2026-08-25', 240], ['2026-08-26', 0]])
		const minutes = [480, 240, 0, 480, 479, 60, 0, 480, 0, 0, 0, 0, 0, 0]
		const trend = report.trend.data
		const template = trend.days[0]!
		trend.start_date = '2026-08-24'
		trend.end_date = '2026-09-06'
		trend.days = minutes.map((value, index) => {
			const date = new Date(Date.UTC(2026, 7, 24 + index))
			return { ...template, date: date.toISOString().slice(0, 10), period: trackPeriod('work', value, { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() }, overrides) }
		})
		trend.weeks = [
			{ start_date: '2026-08-24', end_date: '2026-08-30', period: trackPeriod('work', 1739, { year: 2026, month: 8, day: 24 }, overrides, 7), days: trend.days.slice(0, 7).map(({ date, period }, index) => ({ date, period, cumulative_minutes: minutes.slice(0, index + 1).reduce((sum, value) => sum + value, 0) })) },
			{ start_date: '2026-08-31', end_date: '2026-09-06', period: trackPeriod('work', 480, { year: 2026, month: 8, day: 31 }, overrides, 7), days: trend.days.slice(7).map(({ date, period }, index) => ({ date, period, cumulative_minutes: minutes.slice(7, 8 + index).reduce((sum, value) => sum + value, 0) })) },
		]
		const html = renderDashboardContent(report, { ...selection, track: 'work' }, false, false, history)
		expect(html).toContain('<strong>75%</strong><span>3 of 4 completed days met</span>')
		expect(html).toContain('<strong>100%</strong><span>1 of 1 completed weeks met</span>')
		expect(html).toContain('<details><summary>Compare activity series</summary>')
		expect(html.indexOf('class="goal-calendar"')).toBeLessThan(html.indexOf('Compare activity series'))
		expect(html).not.toContain('Work day-by-day')
		expect(html).toContain('8h 0m. Goal 8h 0m. In progress. Inspect timeline.')
		expect(html).toContain('0m. Goal 8h 0m. Upcoming. Inspect timeline.')
		expect(html).toContain('aria-current="date"')
		expect(html).toContain('data-timeline-date="2026-08-28"')
		expect(html).toContain('<caption>Full Monday–Sunday Work totals')
		trend.start_date = '2026-08-25'
		trend.days.shift()
		const partial = renderDashboardContent(report, { ...selection, track: 'work' }, false, false, history)
		expect(partial).toContain('<strong>—</strong><span>0 of 0 completed weeks met</span>')
		expect(partial).toContain('Full week · outside-range days included')
	})

	test('treats Work beyond its goal as met, and distinguishes unplanned weekend work', () => {
		for (const [day, minutes, label] of [[31, 481, 'GOAL MET'], [30, 0, 'NO GOAL'], [30, 20, 'UNPLANNED']] as const) {
			const report = structuredClone(mockDashboardReport)
			report.track = 'work'
			if (report.overall.state === 'unavailable') throw new Error('Expected summary')
			report.overall.data.today = trackPeriod('work', minutes, { year: 2026, month: 8, day }, new Map())
			const html = renderDashboardContent(report, { ...selection, track: 'work' })
			expect(html).toContain(label)
			expect(html).not.toContain('over target')
		}
	})

	test('does not present the previous track values as the selected track during loading or failure', () => {
		for (const refreshing of [true, false]) {
			const html = renderDashboardContent(mockDashboardReport, { ...selection, track: 'work' }, refreshing)
			expect(html).toContain(refreshing ? 'Loading selected track' : 'Selected track could not be loaded')
			expect(html).not.toContain('verdict-figure')
			if (refreshing) expect(html).not.toContain('data-action="refresh"')
			else expect(html).toContain('data-action="refresh"')
			expect(html).toContain('data-focus-key="track:work" checked')
		}
	})

	test('renders the semantic hierarchy, accessible chart equivalents, and non-additive guidance', () => {
		const html = renderDashboardDocument(mockDashboardReport, selection) + renderDashboardContent(mockDashboardReport, selection, false, false, history) + renderDashboardContent(mockDashboardReport, selection, false, false, activity)
		expect(html).toStartWith('<!doctype html><html lang="en">')
		expect(html).toContain('<main id="main-content" tabindex="-1">')
		expect(html).toContain('Today')
		expect(html).toContain('Current week')
		expect(html).toContain('Authoritative as of')
		expect(html).toContain('<fieldset><legend>Projects</legend>')
		expect(html).toContain('<fieldset><legend>Executors</legend>')
		expect(html).toContain('Options reflect activity in the selected ISO week.')
		expect(html).toContain('Choosing a day in another week clears filters.')
		expect(html).toContain('must not be added')
		expect(html).toContain('role="img" aria-labelledby="timeline-svg-title timeline-svg-desc"')
		expect(html).toContain('Timeline text equivalent')
		expect(html).toContain('Concurrent evidence')
		expect(html).toContain('tabindex="0" role="region" aria-label="Scrollable current-day timeline"')
		expect(html).toContain('role="img" aria-labelledby="trend-svg-title trend-svg-desc"')
		expect(html).toContain('View daily values')
		expect(html).toContain('Exact values behind the chart, provided for comparison and as a text alternative.')
		expect(html).toContain('<thead><tr><th scope="col">Date</th>')
		expect(html).toContain(
			'<tr><th scope="row">2026-08-25</th><td>6h 50m</td><td>2h 0m</td><td>Soft limit 11h 0m · upper limit 12h 0m</td><td>WITHIN LIMIT</td><td>4</td><td>08:30–18:10</td>',
		)
		expect(html).toContain('<th scope="col">Goal or limits</th><th scope="col">Status</th>')
		expect(html).toContain('class="chart-grid"')
		expect(html).toContain('aria-label="Scrollable daily activity trend"')
		expect(html).toContain('class="trend-hover" tabindex="0" aria-label="2026-08-25: overall Overall working time: 6h 50m, project cukup: 2h 0m"')
		expect(html).toContain('class="trend-hover-line"')
		expect(html).toContain('class="trend-hover-tag series-0"')
		expect(html).toContain('class="trend-hover-tag series-1"')
		expect(html).toContain('Hover or focus a day to see that day’s value on every line.')
		expect(html).toContain('Last activity is evidence, not an online/offline health signal.')
		const targetX = Number(html.match(/class="meter-target" x1="([^"]+)"/)?.[1])
		expect(targetX).toBeLessThan(470)
		expect(html.indexOf('id="trend-title"')).toBeLessThan(html.indexOf('id="filters-title"'))
	})

	test('draws the timeline as lanes that name their dimension and keep overlap non-additive', () => {
		const html = renderDashboardContent(mockDashboardReport, selection, false, false, activity)
		expect(html).toContain('class="gantt-chart"')
		expect(html).toContain('All selected')
		expect(html).toContain('class="gantt-group" x="0"')
		expect(html).toContain('>By project</text>')
		expect(html).toContain('>By executor</text>')
		expect(html).toContain('class="gantt-bar gantt-union concurrency-2"')
		expect(html).toContain('class="gantt-bar gantt-project"')
		expect(html).toContain('class="gantt-bar gantt-executor"')
		expect(html).toContain('class="verdict-grid activity-period-grid"')
		expect(html).toContain('<span>Selected day</span>')
		expect(html).toContain('<span class="verdict-figure">6h 20m</span>')
		expect(html).toContain('Selected day: 6h 20m recorded; Soft limit 11h 0m · upper limit 12h 0m')
		expect(html).toContain('<p class="verdict-caption">4h 40m before the soft limit</p>')
		expect(html).toContain('<span>Selected ISO week</span>')
		expect(html).toContain('Selected ISO week: 6h 20m recorded; Soft limit 61h 0m · upper limit 68h 0m')
		expect(html).toContain('its full Monday–Sunday 2026-W36 week, not separate project or executor quotas')
		expect(html).not.toContain('Time by project and executor')
		expect(html).not.toContain('period-breakdown')
		expect(html).toContain('line up vertically describe the same minutes and must not be added')
		expect(html).toContain('bars are unioned within a lane')
		// The label gutter is fixed, so a long slug is trimmed but stays readable in full.
		expect(html).toContain('>deep-work-instru…<title>deep-work-instrumentation-and-attribution</title>')
		expect(html).toContain('class="gantt-now"')
		expect(html).toContain('>now</text>')
		expect(html).toContain('<h4>By project</h4>')
	})

	test('group toggles reflect manual selections and only include projects available this week', () => {
		const report = structuredClone(mockDashboardReport)
		report.groups = { state: 'ready', data: [{
			name: 'A & B', track: 'work', archived: true, projects: ['cukup', 'other', 'personal-site'],
			today: 0, week: 0, range: 0, start_date: '2026-08-31', end_date: '2026-08-31', schedule: [],
		}] }
		const html = renderDashboardContent(report, { ...selection, projects: ['cukup'] }, false, false, activity)
		expect(html).toContain('data-group-projects="[&quot;cukup&quot;,&quot;personal-site&quot;]"')
		expect(html).toContain('aria-pressed="mixed"')
		expect(html).toContain('A &amp; B · Archived <small>1/2</small>')
		expect(html).toContain('Ungrouped <small>0/2</small>')
	})

	test('groups only visible project lanes in both the chart and the text equivalent', () => {
		const report = structuredClone(mockDashboardReport)
		const base = { track: 'work' as const, archived: false, today: 0, week: 0, range: 0, start_date: '2026-08-31', end_date: '2026-08-31', schedule: [] }
		report.groups = { state: 'ready', data: [
			{ ...base, name: 'A & B', color: 'teal', projects: ['personal-site', 'cukup'] },
			{ ...base, name: 'Hidden', projects: ['other'] },
		] }
		const html = renderDashboardContent(report, selection, false, false, activity)
		expect(html).toContain('class="gantt-bar gantt-project color-teal"')
		expect(html).toContain('class="gantt-bar gantt-project color-neutral"')
		expect(html).toMatch(/>A &amp; B<title>.*?>Work<.*?>cukup<title>.*?>personal-site<title>.*?>Ungrouped<title>.*?>Play<.*?>By executor</s)
		expect(html).toMatch(/<h4>A &amp; B · Work<\/h4>.*?<strong>cukup<.*?<strong>personal-site<.*?<h4>Ungrouped · Play<\/h4>/s)
		expect(html).not.toContain('Hidden')
	})

	test('opens a hover detail card per heatmap day and repeats it in the keyboard-reachable table', () => {
		const html = renderDashboardContent(mockDashboardReport, selection, false, false, history)
		expect(html).toContain('class="heat-board heat-roomy"')
		expect(html).toContain('<ol class="heat-grid" aria-label="Calendar heatmap')
		expect(html).toContain('data-timeline-date="2026-08-31"')
		expect(html).toContain('aria-label="Inspect Mon, Aug 31, 2026 in the activity timeline"')
		expect(html).toContain('class="heat-cell heat-3 heat-selected-week heat-selected" data-timeline-date="2026-08-31"')
		expect(html.match(/heat-selected-week/g)).toHaveLength(1)
		expect(html).toContain('outlined cells mark the selected week')
		expect(html).toContain('class="heat-tip status-complete tip-start"')
		expect(html).toContain('<p class="tip-date">Mon, Aug 31, 2026</p>')
		expect(html).toContain('<span class="tip-figure">6h 20m</span><span class="tip-stamp">WITHIN LIMIT</span>')
		expect(html).toContain('Soft limit 11h 0m · upper limit 12h 0m · 4h 40m before the soft limit')
		expect(html).toContain('<dt>Projects</dt><dd>cukup 4h 20m · personal-site 1h 36m · deep-work')
		expect(html).toContain('7 intervals · 08:15–16:30')
		expect(html).toContain('Activity overlaps; never add it up.')
		// The all-day-off day states its emptiness rather than showing a breakdown.
		expect(html).toContain('class="heat-tip status-complete')
		expect(html).toContain('No working time recorded.')
		// The table carries the same detail without requiring the interactive card.
		expect(html).toContain('<td>7</td><td>08:15–16:30</td>')
	})

	test('marks the selected heatmap date and renders its matching timeline', () => {
		const report = structuredClone(mockDashboardReport)
		if (report.timeline.state === 'unavailable') throw new Error('Expected timeline')
		report.timeline.data.date = '2026-08-29'
		report.timeline.data.minutes = 0
		report.timeline.data.week = '2026-W35'
		report.timeline.data.week_minutes = 0
		report.timeline.data.day_period = {
			status: 'WITHIN',
			worked_minutes: 0,
			target_minutes: 180,
			upper_limit_minutes: 240,
			difference_minutes: 180,
		}
		report.timeline.data.week_period = {
			status: 'WITHIN',
			worked_minutes: 0,
			target_minutes: 3_660,
			upper_limit_minutes: 4_080,
			difference_minutes: 3_660,
		}
		report.timeline.data.intervals = []
		report.timeline.data.lanes = []
		const selected = { ...selection, timeline_date: '2026-08-29' }
		const html = renderDashboardContent(report, selected, false, false, history) + renderDashboardContent(report, selected, false, false, activity)
		expect(html).toContain('class="heat-cell heat-3 heat-selected-week heat-selected" data-timeline-date="2026-08-29"')
		expect(html.match(/heat-selected-week/g)).toHaveLength(6)
		expect(html).toContain('<span>Selected day</span>')
		expect(html).toContain('<p class="verdict-caption">3h 0m before the soft limit</p>')
	})

	test('shows over-limit status and duration for a selected historical week', () => {
		const report = structuredClone(mockDashboardReport)
		if (report.timeline.state === 'unavailable') throw new Error('Expected timeline')
		report.timeline.data.date = '2026-08-28'
		report.timeline.data.week = '2026-W35'
		report.timeline.data.week_period = {
			status: 'EXCEEDED',
			worked_minutes: 4_264,
			target_minutes: 3_660,
			upper_limit_minutes: 4_080,
			difference_minutes: 184,
		}
		const html = renderDashboardContent(report, {
			...selection,
			timeline_date: '2026-08-28',
		}, false, false, activity)
		expect(html).toContain('<span class="verdict-figure">71h 4m</span>')
		expect(html).toContain('Selected ISO week: 71h 4m recorded; Soft limit 61h 0m · upper limit 68h 0m')
		expect(html).toContain('<p class="verdict-caption">3h 4m over the upper limit</p>')
	})

	test('keeps selected projects and executors removable after they leave the track', () => {
		const report = { ...mockDashboardReport, available_projects: ['studio'], available_executors: [] }
		const html = renderDashboardContent(report, { ...selection, projects: ['studio', 'old'], executors: ['old-machine'] }, false, false, activity)
		for (const value of ['old', 'old-machine']) {
			expect(html).toContain(`value="${value}" checked`)
			expect(html).toContain(`${value} · Unavailable here. Uncheck to remove.`)
		}
		expect(html).not.toContain('studio · Unavailable')
	})

	test('renders native keyboard controls and keeps filter state out of resource URLs', () => {
		const selected: DashboardSelection = {
			projects: ['cukup'],
			executors: ['amp-orb'],
			range: { preset: 'custom', start_date: '2026-08-01', end_date: '2026-08-31' },
		}
		const html = renderDashboardDocument(mockDashboardReport, selected, undefined, activity) + renderDashboardContent(mockDashboardReport, selected, false, false, history)
		expect(html).toContain('name="projects" value="cukup" checked')
		expect(html).toContain('name="executors" value="amp-orb" checked')
		expect(html).toContain('type="date" name="start_date" value="2026-08-01"')
		expect(html).toContain('data-action="refresh"')
		expect(html).toContain('href="/assets/dashboard.css"')
		expect(html).toContain('src="/assets/dashboard.js"')
		expect(html).not.toContain('/assets/dashboard.css?')
		expect(html).not.toContain('/assets/dashboard.js?')
	})

	test('preserves stale values, identifies partial state in text, and does not invent unavailable zeroes', () => {
		const partial = structuredClone(mockDashboardReport)
		partial.timeline = { state: 'unavailable', message: 'Timeline query failed.' }
		const html = renderDashboardContent(partial, selection, false, false, activity)
		expect(html).toContain('<strong>Stale data.</strong>')
		expect(html).toContain('<strong>Partial report.</strong>')
		expect(html).toContain('Last successful update')
		expect(html).toContain('<strong>Unavailable.</strong> Timeline query failed. No value is shown as zero.')
		expect(html).not.toContain('No activity intervals recorded today.')
		expect(html).toContain('nixos-workstation')
	})

	test('uses report-level timeline date for active-week rendering when timeline is unavailable', () => {
		const partial = structuredClone(mockDashboardReport)
		partial.as_of = '2026-08-30T17:30:00.000Z'
		partial.timeline_date = '2026-08-31'
		partial.timeline = { state: 'unavailable', message: 'Timeline query failed.' }
		const html = renderDashboardContent(partial, selection, false, false, history)
		expect(html).toContain('class="heat-cell heat-3 heat-selected-week heat-selected" data-timeline-date="2026-08-31"')
	})

	test('keeps historical filters enabled when their timeline panel is unavailable', () => {
		const partial = structuredClone(mockDashboardReport)
		partial.as_of = '2026-08-31T09:42:00.000Z'
		partial.timeline_date = '2026-08-30'
		partial.timeline = { state: 'unavailable', message: 'Timeline query failed.' }
		const html = renderDashboardContent(partial, {
			...selection,
			timeline_date: '2026-08-30',
		}, false, false, activity)
		expect(html).toContain('<fieldset><legend>Projects</legend>')
		expect(html).not.toContain('<fieldset disabled>')
	})

	test('disables obsolete options while a different selected week is loading', () => {
		const html = renderDashboardContent(mockDashboardReport, {
			...selection,
			timeline_date: '2026-08-30',
		}, true, false, activity)
		expect(html).toContain('<fieldset disabled><legend>Projects</legend>')
		expect(html).toContain('<fieldset disabled><legend>Executors</legend>')
	})

	test('allows the controller to disable filters during an implicit week rollover', () => {
		const html = renderDashboardContent(mockDashboardReport, selection, true, true, activity)
		expect(html).toContain('<fieldset disabled><legend>Projects</legend>')
		expect(html).toContain('<fieldset disabled><legend>Executors</legend>')
	})

	test('escapes labels in markup and embedded initial state', () => {
		const report = structuredClone(mockDashboardReport)
		report.available_projects = ['<script>alert(1)</script>']
		const html = renderDashboardDocument(report, selection, undefined, activity)
		expect(html).not.toContain('<script>alert(1)</script>')
		expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
		expect(html).toContain('\\u003cscript>')
	})

	test('keeps each page focused and marks its current navigation link', () => {
		const sections = { overview: 'summary-title', history: 'trend-title', activity: 'timeline-title', schedule: 'schedule-title' } as const
		for (const page of ['overview', 'history', 'activity', 'schedule'] as const) {
			const html = renderDashboardContent(mockDashboardReport, selection, false, false, { page, history: { view: 'calendar' } })
			expect(html.match(/aria-current="page"/g)).toHaveLength(1)
			expect(html.match(/<h1>/g)).toHaveLength(1)
			for (const [owner, id] of Object.entries(sections)) {
				if (owner === page) expect(html).toContain(`id="${id}"`)
				else expect(html).not.toContain(`id="${id}"`)
			}
			if (page !== 'activity') expect(html).not.toContain('name="projects"')
		}
	})

	test('keeps all three Work history views with the same unfiltered goal rates', () => {
		const report = structuredClone(mockDashboardReport)
		report.track = 'work'
		const rates: string[] = []
		for (const view of ['calendar', 'comparison', 'progress'] as const) {
			const html = renderDashboardContent(report, { ...selection, track: 'work', projects: ['cukup'] }, false, false, { page: 'history', history: { view, week: '2026-08-25' } })
			expect(html).toContain(`data-focus-key="history:${view}" checked`)
			expect(html).toContain(`data-history-view="${view}"`)
			expect(html.match(/name="history_view"/g)).toHaveLength(3)
			rates.push(html.match(/<div class="goal-scores">([\s\S]*?)<p class="goal-legend">/)![1]!)
			if (view === 'comparison') expect(html).toContain('Daily Work for the full selected week')
			if (view === 'progress') expect(html).toContain('Cumulative Work and goal from Monday')
		}
		expect(new Set(rates).size).toBe(1)
	})
})
