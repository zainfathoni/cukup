import { describe, expect, test } from 'bun:test'
import { mockDashboardReport } from './fixture.ts'
import { renderDashboardContent, renderDashboardDocument } from './render.ts'
import { trackPeriod } from './report-builder.ts'
import type { DashboardSelection } from './report.ts'

const selection: DashboardSelection = { projects: [], executors: [], range: { preset: 7 } }

describe('dashboard rendering', () => {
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
		const html = renderDashboardContent(report, { ...selection, timeline_date: '2026-08-05' })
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
		const html = renderDashboardContent(report, selection)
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
			const html = renderDashboardContent(report, { ...selection, track })
			expect(html).toContain(`data-focus-key="track:${track}" checked`)
			expect(html).toContain(track === 'work' ? 'Work day-by-day' : 'Play day-by-day')
			expect(html).toContain(track === 'work' ? 'Goal 8h 0m' : 'Soft limit 3h 0m · upper limit 4h 0m')
			expect(html).toContain(track === 'work' ? '6h 48m remaining' : '1h 48m before the soft limit')
			expect(html).toContain(track === 'work' ? 'NO GOAL' : 'WITHIN LIMIT')
			if (track === 'play') expect(html).toContain('Play is optional: a soft limit of 3 hours each day, with tolerance up to 4 hours, including weekends.')
			expect(html).toContain('verdict-meter')
			expect(html).not.toContain('undefined')
		}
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
		const html = renderDashboardDocument(mockDashboardReport, selection)
		expect(html).toStartWith('<!doctype html><html lang="en">')
		expect(html).toContain('<main>')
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
		const html = renderDashboardContent(mockDashboardReport, selection)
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

	test('opens a hover detail card per heatmap day and repeats it in the keyboard-reachable table', () => {
		const html = renderDashboardContent(mockDashboardReport, selection)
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
		const html = renderDashboardContent(report, { ...selection, timeline_date: '2026-08-29' })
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
		})
		expect(html).toContain('<span class="verdict-figure">71h 4m</span>')
		expect(html).toContain('Selected ISO week: 71h 4m recorded; Soft limit 61h 0m · upper limit 68h 0m')
		expect(html).toContain('<p class="verdict-caption">3h 4m over the upper limit</p>')
	})

	test('renders native keyboard controls and keeps filter state out of resource URLs', () => {
		const selected: DashboardSelection = {
			projects: ['cukup'],
			executors: ['amp-orb'],
			range: { preset: 'custom', start_date: '2026-08-01', end_date: '2026-08-31' },
		}
		const html = renderDashboardDocument(mockDashboardReport, selected)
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
		const html = renderDashboardContent(partial, selection)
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
		const html = renderDashboardContent(partial, selection)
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
		})
		expect(html).toContain('<fieldset><legend>Projects</legend>')
		expect(html).not.toContain('<fieldset disabled>')
	})

	test('disables obsolete options while a different selected week is loading', () => {
		const html = renderDashboardContent(mockDashboardReport, {
			...selection,
			timeline_date: '2026-08-30',
		}, true)
		expect(html).toContain('<fieldset disabled><legend>Projects</legend>')
		expect(html).toContain('<fieldset disabled><legend>Executors</legend>')
	})

	test('allows the controller to disable filters during an implicit week rollover', () => {
		const html = renderDashboardContent(mockDashboardReport, selection, true, true)
		expect(html).toContain('<fieldset disabled><legend>Projects</legend>')
		expect(html).toContain('<fieldset disabled><legend>Executors</legend>')
	})

	test('escapes labels in markup and embedded initial state', () => {
		const report = structuredClone(mockDashboardReport)
		report.available_projects = ['<script>alert(1)</script>']
		const html = renderDashboardDocument(report, selection)
		expect(html).not.toContain('<script>alert(1)</script>')
		expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
		expect(html).toContain('\\u003cscript>')
	})
})
