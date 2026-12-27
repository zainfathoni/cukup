import { CLAIMED_TURNS_LABEL } from '../types.ts'
import type {
	ActivityPeriod,
	DashboardReport,
	DashboardSelection,
	DayBreakdown,
	DayDetail,
	ExecutorSummary,
	GroupReport,
	LiveProject,
	Panel,
	Timeline,
	TimelineLane,
	Track,
	Trend,
} from './report.ts'
import { effectiveTimelineDate, isoWeekStart, liveStates, reportTimelineDate, sameIsoWeek } from './report.ts'
import { activityUrl, dashboardPages, dashboardUrl, groupDayLink, type DashboardNavigation, type DashboardPage, type HistorySelection } from './navigation.ts'
import { retrospective } from './retrospective.ts'

const chartWidth = 960
const chartHeight = 260
const meterWidth = 480
const meterHeight = 34

/* Gantt geometry, in viewBox units. The label gutter holds a truncated lane
   name and its right-aligned total, so the plot always starts at one x. */
const laneGutter = 200
const laneLabelChars = 17
const ganttRight = chartWidth - 16
const ganttTopAxis = 26
const ganttBottomAxis = 26
const unionRowHeight = 34
const laneRowHeight = 24
const groupRowHeight = 24

/**
 * Half the hover card width, used to pick which edge it anchors to. It tracks
 * `.heat-tip`'s `17rem` at the default root size; a much larger root font would
 * widen the card past this and let a near-edge day spill sideways.
 */
const tipReach = 136

export function escapeHtml(value: string): string {
	return value
		.replaceAll('&', '&amp;')
		.replaceAll('<', '&lt;')
		.replaceAll('>', '&gt;')
		.replaceAll('"', '&quot;')
		.replaceAll("'", '&#39;')
}

/**
 * This module is bundled into the browser client and re-runs on every refresh,
 * and a long range renders thousands of timestamps, so formatters are built
 * once per timezone and reused.
 */
const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timezone: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
	const key = `${timezone}\u0000${Object.values(options).join('|')}`
	let formatter = formatters.get(key)
	if (!formatter) {
		formatter = new Intl.DateTimeFormat('en', { timeZone: timezone, ...options })
		formatters.set(key, formatter)
	}
	return formatter
}

export function formatMinutes(minutes: number): string {
	const hours = Math.floor(minutes / 60)
	const remainder = minutes % 60
	return hours === 0 ? `${remainder}m` : `${hours}h ${remainder}m`
}

function formatTimestamp(value: string | null, timezone: string): string {
	if (value === null) return 'No activity recorded'
	return formatterFor(timezone, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

/** Zoned wall-clock `HH:mm`, the only time detail a same-day chart needs. */
function formatClock(value: string, timezone: string): string {
	return formatterFor(timezone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(
		new Date(value),
	)
}

function formatCivilDate(date: string): string {
	const parsed = Date.parse(`${date}T00:00:00Z`)
	if (!Number.isFinite(parsed)) return date
	return formatterFor('UTC', { day: 'numeric', month: 'short' }).format(new Date(parsed))
}

function formatCivilMonth(date: string): string {
	const parsed = Date.parse(`${date}T00:00:00Z`)
	if (!Number.isFinite(parsed)) return date
	return formatterFor('UTC', { month: 'short' }).format(new Date(parsed))
}

function formatCivilDay(date: string): string {
	const parsed = Date.parse(`${date}T00:00:00Z`)
	if (!Number.isFinite(parsed)) return date
	return formatterFor('UTC', {
		weekday: 'short',
		day: 'numeric',
		month: 'short',
		year: 'numeric',
	}).format(new Date(parsed))
}

/** Trims a lane name to the gutter budget without an SVG text overflow. */
function truncate(value: string, limit: number): string {
	return value.length <= limit ? value : `${value.slice(0, limit - 1)}\u2026`
}

/** Monday-based weekday index for a civil `YYYY-MM-DD` date, or null when unparseable. */
function weekdayIndex(date: string): number | null {
	const parsed = Date.parse(`${date}T00:00:00Z`)
	if (!Number.isFinite(parsed)) return null
	return (new Date(parsed).getUTCDay() + 6) % 7
}

/* ---------- Overall verdict ---------- */

/**
 * Worked-versus-target meter drawn as SVG geometry. The Content Security Policy
 * forbids inline style attributes, so proportions become element attributes.
 */
function timeMeter(minutes: number, target: number, label: string, policy: string, upper?: number, bandId?: string): string {
	if (target === 0 && upper === undefined) return ''
	const scale = Math.max(minutes, upper ?? target, 1) * 1.1
	const inner = meterWidth - 4
	const worked = Math.max(0, Math.min(inner, (minutes / scale) * inner))
	const targetX = 2 + (target / scale) * inner
	const upperX = upper === undefined ? undefined : 2 + (upper / scale) * inner
	const description = `${formatMinutes(minutes)} recorded; ${policy}`
	const band = bandId && upperX !== undefined && upperX > targetX
		? `<defs><pattern id="${bandId}" patternUnits="userSpaceOnUse" width="10" height="10"><path class="range-stripe" d="M-1 1L1 -1M0 10L10 0M9 11L11 9"/></pattern></defs>
			<rect class="range-band" x="${targetX.toFixed(2)}" y="2" width="${(upperX - targetX).toFixed(2)}" height="${meterHeight - 4}" fill="url(#${bandId})"/>`
		: ''
	const upperMark = upperX === undefined ? '' : `<line class="meter-upper" x1="${upperX.toFixed(2)}" y1="0" x2="${upperX.toFixed(2)}" y2="${meterHeight}" vector-effect="non-scaling-stroke"></line>`
	return `<svg class="verdict-meter" viewBox="0 0 ${meterWidth} ${meterHeight}" role="img" aria-label="${escapeHtml(`${label}: ${description}`)}" preserveAspectRatio="none">
		<rect class="meter-track" x="1" y="1" width="${meterWidth - 2}" height="${meterHeight - 2}" rx="8" vector-effect="non-scaling-stroke"></rect>
		<rect class="meter-fill" x="2" y="2" width="${worked.toFixed(2)}" height="${meterHeight - 4}" rx="7" vector-effect="non-scaling-stroke"></rect>
		${band}<line class="meter-target" x1="${targetX.toFixed(2)}" y1="0" x2="${targetX.toFixed(2)}" y2="${meterHeight}" vector-effect="non-scaling-stroke"></line>${upperMark}</svg>`
}

function periodPresentation(period: ActivityPeriod): { tone: string; label: string; caption: string; policy: string } {
	if (period.status === 'ACTIVITY') return { tone: 'neutral', label: 'RECORDED', caption: '',
		policy: period.target_minutes ? `Schedule ${formatMinutes(period.target_minutes)} · no combined comparison` : 'No combined comparison' }
	if (period.status === 'LIMIT') {
		const difference = period.target_minutes - period.worked_minutes
		return {
			tone: difference < 0 ? 'over' : 'complete',
			label: difference < 0 ? 'OVER LIMIT' : !period.target_minutes ? 'OFF' : difference === 0 ? 'AT LIMIT' : 'WITHIN LIMIT',
			caption: difference < 0 ? `${formatMinutes(-difference)} over the limit` : `${formatMinutes(difference)} remaining`,
			policy: `Combined limit ${formatMinutes(period.target_minutes)}`,
		}
	}
	if ('upper_limit_minutes' in period) {
		const exceeded = period.status === 'EXCEEDED'
		const tolerance = period.status === 'TOLERANCE'
		return {
			tone: exceeded ? 'over' : tolerance ? 'under' : 'complete',
			label: exceeded ? 'OVER LIMIT' : tolerance ? 'TOLERANCE' : 'WITHIN LIMIT',
			caption: exceeded
				? `${formatMinutes(period.difference_minutes)} over the upper limit`
				: tolerance
					? `${formatMinutes(period.difference_minutes)} past the soft limit`
					: `${formatMinutes(period.difference_minutes)} before the soft limit`,
			policy: `Soft limit ${formatMinutes(period.target_minutes)} · upper limit ${formatMinutes(period.upper_limit_minutes)}`,
		}
	}
	if (period.target_minutes === 0) {
		return {
			tone: period.worked_minutes > 0 ? 'under' : 'complete',
			label: period.worked_minutes > 0 ? 'UNPLANNED' : 'NO GOAL',
			caption: 'No Work scheduled for this period.',
			policy: 'Goal 0m',
		}
	}
	return {
		tone: period.status === 'UNDER' ? 'under' : 'complete',
		label: period.status === 'UNDER' ? 'UNDER GOAL' : 'GOAL MET',
		caption: period.status === 'UNDER' ? `${formatMinutes(period.difference_minutes)} remaining` : 'Goal met',
		policy: `Goal ${formatMinutes(period.target_minutes)}`,
	}
}

function verdictCard(label: string, period: ActivityPeriod): string {
	const display = periodPresentation(period)
	return `<article class="verdict status-${display.tone}">
		<p class="verdict-label"><span>${escapeHtml(label)}</span><span class="verdict-stamp"><span class="status-mark" aria-hidden="true"></span>${display.label}</span></p>
		<p><span class="verdict-figure">${formatMinutes(period.worked_minutes)}</span></p>
		${period.status === 'ACTIVITY' ? '' : timeMeter(period.worked_minutes, period.target_minutes, label, display.policy, 'upper_limit_minutes' in period ? period.upper_limit_minutes : undefined)}
		<p class="verdict-caption">${display.caption}</p>
		<p class="verdict-target">${display.policy}</p>
	</article>`
}

function panelNotice<T>(panel: Panel<T>): string {
	if (panel.state === 'ready') return ''
	if (panel.state === 'unavailable') {
		return `<div class="panel-notice unavailable" role="status"><strong>Unavailable.</strong> ${escapeHtml(panel.message)} No value is shown as zero.</div>`
	}
	return `<div class="panel-notice stale" role="status"><strong>Stale data.</strong> ${escapeHtml(panel.message)} Last successful update <time datetime="${escapeHtml(panel.last_successful_at)}">${escapeHtml(panel.last_successful_at)}</time>.</div>`
}

function renderOverall({ overall: panel, groups: grouped, read_only }: DashboardReport, track: Track): string {
	const today = panel.state !== 'unavailable' ? panel.data.today : undefined
	const defaultPlay = grouped && today && 'upper_limit_minutes' in today
	return `<section class="hero" aria-labelledby="summary-title">
		<div class="section-heading"><div><p class="eyebrow">${track === 'all' ? 'Authoritative, globally unioned' : 'Overlaps merged within this track'}</p><h2 id="summary-title">${track === 'all' ? 'Working time' : track === 'work' ? 'Work activity' : 'Play activity'}</h2></div></div>
		${panelNotice(panel)}
		${panel.state === 'unavailable' ? '' : `<div class="verdict-grid">${verdictCard('Today', panel.data.today)}${verdictCard('Current week', panel.data.week)}</div>`}
		${defaultPlay ? `<p class="guidance">${track === 'all' ? 'All adds the daily Play allowance to active Work limits.' : 'Play uses the same limits every day until you set a Play group limit.'}${read_only ? '' : ' <a href="/app/groups?index=play-defaults">Edit Play defaults</a>'}</p>` : today?.status === 'LIMIT' ? '<p class="guidance">The bars include all time in this view. Only active groups add to the limit. Each group keeps its own warnings and reminders.</p>' : ''}
		${grouped ? '' : `<p class="guidance">${track === 'work' ? 'Work goal: 8 hours Monday–Friday, none on weekends. Date overrides adjust the goal.' : track === 'play' ? 'Play is optional: a soft limit of 3 hours each day, with tolerance up to 4 hours, including weekends.' : 'All has limits, not a goal to reach. Its limits add the Play allowance to the Work goal. Play cannot fill a Work shortfall.'} Weekly totals do not carry unused daily allowance forward.</p>`}
	</section>`
}

function renderTimeOffMonth(month: string, today: string, calendar: Record<string, 'Full' | 'Half'> | ((date: string, day: number) => string)): string {
	const first = `${month}-01`
	const monthEnd = new Date(`${first}T00:00:00Z`)
	const label = formatterFor('UTC', { month: 'long', year: 'numeric' }).format(monthEnd)
	monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1, 0)
	const lastDay = monthEnd.getUTCDate()
	const offset = weekdayIndex(first)!
	const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']
	if (typeof calendar === 'function') weekdays.push('Sat', 'Sun')
	const headers = weekdays.map((weekday) => `<th scope="col">${weekday}</th>`).join('')
	const rows = []
	for (let week = 1 - offset; week <= lastDay; week += 7) {
		if (week + weekdays.length <= 1) continue
		const cells = []
		for (let day = week; day < week + weekdays.length; day += 1) {
			if (day < 1 || day > lastDay) {
				cells.push('<td></td>')
				continue
			}
			const date = `${month}-${String(day).padStart(2, '0')}`
			const past = date < today
			if (typeof calendar === 'function') {
				cells.push(`<td${past ? ' class="time-off-past"' : ''}>${calendar(date, day)}</td>`)
				continue
			}
			const kind = calendar[date]
			const highlight = kind === 'Full' ? 'time-off-full' : kind === 'Half' ? 'time-off-half' : ''
			const cellClass = [past ? 'time-off-past' : '', highlight].filter(Boolean).join(' ')
			cells.push(`<td${cellClass ? ` class="${cellClass}"` : ''}${date === today ? ' aria-current="date"' : ''}><time datetime="${escapeHtml(date)}">${day}</time>${past ? '<span class="sr-only"> (past)</span>' : ''}${kind ? `<small>${escapeHtml(kind)}</small>` : ''}</td>`)
		}
		rows.push(`<tr>${cells.join('')}</tr>`)
	}
	let counts = ''
	if (typeof calendar !== 'function') {
		const upcoming = Object.entries(calendar).filter(([date]) => date.startsWith(month) && date >= today)
		const full = upcoming.filter(([, value]) => value === 'Full').length
		const half = upcoming.filter(([, value]) => value === 'Half').length
		counts = ` <span>${full} full · ${half} half</span>`
	}
	return `<table class="time-off-calendar" aria-describedby="time-off-key"><caption>${escapeHtml(label)}${counts}</caption><thead><tr>${headers}</tr></thead><tbody>${rows.join('')}</tbody></table>`
}

type CalendarSelection = NonNullable<DashboardNavigation['calendar']>
type CalendarDay = NonNullable<GroupReport['calendar']>[string]

function calendarTarget(day?: CalendarDay): string {
	if (!day) return 'No schedule'
	if (day.mark === 'Rest') return 'Rest day'
	if (day.mark === 'Full') return 'Full day off'
	const policy = { minimum: 'Minimum', range: 'Target range', soft: 'Soft limit', hard: 'Hard limit' }[day.limit]
	const upper = day.upper !== undefined && day.upper !== day.minutes ? ` to ${formatMinutes(day.upper)}` : ''
	return `${day.mark ? `${day.mark} · ` : ''}${policy} ${formatMinutes(day.minutes)}${upper}`
}

function combinedCalendar(groups: GroupReport[], months: string[], today: string, timezone: string, selection: CalendarSelection): string {
	if (!groups.length) return ''
	const selected = selection.date && months.includes(selection.date.slice(0, 7)) ? selection.date : today
	const active = groups.find(g => g.name === selection.group)
	const visible = active ? [active] : groups
	const letters = groups.map(g => Array.from(g.name).filter(c => /\p{L}/u.test(c)).slice(0, 2).join('').toLowerCase())
	const codes = groups.map((_, i) => {
		const pair = letters[i]!
		const first = Array.from(pair)[0]
		if (!first || letters.indexOf(pair) !== letters.lastIndexOf(pair)) return String(i + 1)
		return first.toUpperCase() + (letters.some((other, j) => i !== j && other.startsWith(first)) ? pair.slice(first.length) : '')
	})
	function badge(group: GroupReport, mark?: CalendarDay['mark']) {
		const code = codes[groups.indexOf(group)]!
		const suffix = mark === 'Half' ? (/^\d/.test(code) ? '·½' : '½') : mark === 'Custom' ? '*' : ''
		return `<span aria-hidden="true" class="calendar-badge color-${group.color ?? 'sky'}${mark === 'Rest' ? ' rest' : ''}">${escapeHtml(code)}${suffix}</span>`
	}
	const filters = [undefined, ...groups].map(group => {
		const name = escapeHtml(group?.name ?? '')
		return `<button type="button" data-calendar-group="${name}" data-focus-key="time-off:group:${name}" aria-pressed="${active === group}">${group ? `${badge(group)} ${name}` : 'All groups'}</button>`
	}).join('')
	const agenda: { start: string; end: string; summary: string }[] = []
	const month = selected.slice(0, 7)
	const rest = visible.flatMap(group => {
		const dates = Object.entries(group.calendar!).filter(([date, target]) => date >= today && date.startsWith(month) && target.mark === 'Rest')
		return dates.length ? [`${escapeHtml(group.name)}: ${dates.map(([date]) => Number(date.slice(-2))).join(', ')}`] : []
	})
	const priority = { Full: 0, Half: 1, Custom: 2, Rest: 3 }
	function renderDay(date: string, day: number) {
		const entries = visible.map(group => ({ group, target: group.calendar![date] }))
		const scheduled = entries.flatMap(({ target }) => target ? [target] : [])
		const marked = entries.flatMap(({ group, target }) => target?.mark ? [{ group, mark: target.mark }] : [])
			.sort((a, b) => priority[a.mark] - priority[b.mark])
		const allOff = date >= today && visible.length > 1 && scheduled.length > 0 &&
			scheduled.every(({ mark }) => mark === 'Full' || mark === 'Rest')
		const marks = marked.slice(0, 2).map(({ group, mark }) => badge(group, mark)).join('')
		const overflow = marked.length > 2 ? `+${marked.length - 2}` : ''
		const gap = scheduled.length < visible.length ? '–' : ''
		const labels = entries.map(({ group, target }) => `${group.name}: ${calendarTarget(target)}`)
		const label = [formatCivilDay(date), ...labels].join('. ')
		if (date >= today && date.startsWith(month) && marked.some(({ mark }) => mark !== 'Rest')) {
			const summary = (allOff ? '<strong>All off</strong>' : '') + labels.map(text => `<span>${escapeHtml(text)}</span>`).join(' ')
			const previous = agenda.at(-1)
			if (previous?.summary === summary && Number(previous.end.slice(-2)) + 1 === day) previous.end = date
			else agenda.push({ start: date, end: date, summary })
		}
		return `<button type="button" data-calendar-date="${date}" data-focus-key="time-off:${date}" aria-label="${escapeHtml(label)}" aria-pressed="${date === selected}"${date === today ? ' aria-current="date"' : ''}><time datetime="${date}">${day}</time><span class="calendar-marks">${marks}${overflow}${gap}</span>${allOff ? '<span class="all-off">All off</span>' : ''}</button>`
	}
	const tabs = months.map(month => `<button type="button" data-calendar-date="${month === today.slice(0, 7) ? today : `${month}-01`}" data-focus-key="time-off:month:${month}" aria-pressed="${selected.startsWith(month)}">${formatCivilMonth(`${month}-01`)}</button>`).join('')
	const tables = months.map(month => `<div class="calendar-month${selected.startsWith(month) ? ' active' : ''}">${renderTimeOffMonth(month, today, renderDay)}</div>`).join('')
	const upcoming = agenda.map(({ start, end, summary }) => `<li><button type="button" data-calendar-date="${start}" data-focus-key="time-off:agenda:${start}" aria-pressed="${start <= selected && selected <= end}">${formatCivilDate(start)}${start === end ? '' : `–${Number(end.slice(-2))}`}</button><div>${summary}</div></li>`).join('')
	const details = visible.map(g => `<span>${badge(g)} <strong>${escapeHtml(g.name)}</strong>: ${calendarTarget(g.calendar![selected])}</span>`).join(' ')
	return `<section id="time-off" class="time-off-panel combined-calendar" aria-labelledby="schedule-title">
		<div class="section-heading"><h2 id="schedule-title">Days off</h2><span class="muted">${escapeHtml(timezone)}</span></div>
		<div class="calendar-tabs" role="group" aria-label="Month">${tabs}</div>
		<div class="calendar-filters" role="group" aria-label="Calendar group">${filters}</div>
		<div class="calendar-agenda"><h3>Upcoming exceptions · ${formatCivilMonth(selected)}</h3>${upcoming ? `<ul>${upcoming}</ul>` : '<p>No more exceptions this month.</p>'}${rest.length ? `<p class="muted"><strong>Upcoming rest days</strong><br>${rest.join('<br>')}</p>` : ''}</div>
		<div class="time-off-months">${tables}</div>
		<p id="time-off-key"><span><b class="calendar-badge color-neutral"></b> Filled, no symbol: full day off</span><span><b class="calendar-badge color-neutral rest"></b> Rest day</span><span>½ Half target</span><span>* Custom target</span><span>– Missing schedule</span><span><b>Today</b> ${formatCivilDay(today)}</span></p>
		<div class="calendar-detail"><strong>${formatCivilDay(selected)}</strong> <div>${details}</div></div>
	</section>`
}

function renderTimeOff({ upcoming_time_off: panel, as_of, timezone, groups, track = 'all' }: DashboardReport, selection: CalendarSelection): string {
	const today = zonedCivilDate(as_of, timezone)
	const monthStart = new Date(`${today.slice(0, 7)}-01T00:00:00Z`)
	const months = Array.from({ length: 3 }, () => {
		const month = monthStart.toISOString().slice(0, 7)
		monthStart.setUTCMonth(monthStart.getUTCMonth() + 1)
		return month
	})
	const key = `<strong>Today:</strong> <time datetime="${escapeHtml(today)}">${escapeHtml(formatCivilDay(today))}</time>. Past dates are shaded. Counts start today`
	if (groups) {
		if (groups.state === 'unavailable') return ''
		const scheduled = groups.data.filter(g => g.calendar && (track === 'all' || g.track === track))
		return combinedCalendar(scheduled, months, today, timezone, selection)
	}
	let calendars = ''
	if (panel.state !== 'unavailable') {
		const calendar = Object.fromEntries(panel.data.map(day => [day.date, day.target_minutes === 0 ? 'Full' : 'Half'] as const))
		calendars = `<p id="time-off-key" class="guidance">${key} and exclude weekends. <strong>Full:</strong> no Work goal. <strong>Half:</strong> 4-hour Work goal.</p><div class="time-off-months">${months.map(month => renderTimeOffMonth(month, today, calendar)).join('')}</div>`
	}
	return `<section id="time-off" class="time-off-panel" aria-labelledby="schedule-title"><div class="section-heading"><h2 id="schedule-title">Work schedule</h2></div><p class="guidance">Work normally has an 8-hour goal Monday–Friday and no goal on weekends. This calendar is read-only. It applies to Work, regardless of the selected track.</p>${panelNotice(panel)}${calendars}</section>`
}

function renderNextTimeOff(report: DashboardReport, selection: DashboardSelection, history: HistorySelection): string {
	const panel = report.upcoming_time_off
	const today = zonedCivilDate(report.as_of, report.timezone)
	const next = panel.state === 'unavailable' ? undefined : panel.data.find((day) => day.date >= today)
	return `<section aria-labelledby="next-time-off-title"><div class="section-heading"><h2 id="next-time-off-title">Next time off</h2><a href="${escapeHtml(dashboardUrl('schedule', selection, history))}">View schedule</a></div>${panelNotice(panel)}${panel.state === 'unavailable' ? '' : next ? `<p><time datetime="${next.date}">${escapeHtml(formatCivilDay(next.date))}</time> · ${next.target_minutes === 0 ? 'Full day off' : `Reduced Work goal: ${formatMinutes(next.target_minutes)}`}</p>` : '<p>No upcoming time off in the next three calendar months.</p>'}</section>`
}

function renderActivityDate(report: DashboardReport, selection: DashboardSelection, history: HistorySelection): string {
	const params = new URLSearchParams(dashboardUrl('activity', selection, history).split('?')[1])
	// A date change can enter another week, so the form starts without old-week filters.
	for (const key of ['date', 'project_ref', 'executor_ref']) params.delete(key)
	const hidden = [...params].map(([key, value]) => `<input type="hidden" name="${escapeHtml(key)}" value="${escapeHtml(value)}">`).join('')
	return `<form class="activity-date" method="get" action="/app/activity">${hidden}<label>Activity date <input type="date" name="date" value="${effectiveTimelineDate(report, selection)}" required></label><button type="submit" class="button">View day</button><a href="${escapeHtml(activityUrl(selection, zonedCivilDate(report.as_of, report.timezone), effectiveTimelineDate(report, selection), history))}">Today</a><p class="guidance">Changing the date with this form clears activity filters.</p></form>`
}

/* ---------- Filters ---------- */

function renderTrackSelector(track: Track): string {
	const options = (['work', 'play', 'all'] as const).map((value) =>
		`<label><input class="sr-only" type="radio" name="track" value="${value}" data-focus-key="track:${value}"${track === value ? ' checked' : ''}><span>${value === 'work' ? 'Work' : value === 'play' ? 'Play' : 'All'}<span class="track-check" aria-hidden="true">✓</span></span></label>`,
	).join('')
	const description = track === 'work' ? 'Work includes active Work projects.' : track === 'play' ? 'Play includes active Play projects, unlisted projects and Unassigned activity.' : 'All includes Work, Play and archived activity. Overlapping time counts once.'
	return `<div class="track-selector"><fieldset class="track-switch" aria-describedby="track-description"><legend>Track</legend><div class="track-options">${options}</div></fieldset><p id="track-description" class="guidance">${description}</p></div>`
}

function filterGroup(
	legend: string,
	name: 'projects' | 'executors',
	values: string[],
	selected: string[],
	disabled: boolean,
): string {
	const unavailable = selected.filter(value => !values.includes(value))
	return `<fieldset${disabled ? ' disabled' : ''}><legend>${legend}</legend><div class="filter-options">${[...values, ...unavailable]
		.map(
			(value) => `<label><input type="checkbox" name="${name}" value="${escapeHtml(value)}" ${selected.includes(value) ? 'checked' : ''} data-focus-key="${name}:${escapeHtml(value)}"> <span>${escapeHtml(value)}${unavailable.includes(value) ? ' · Unavailable here. Uncheck to remove.' : ''}</span></label>`,
		)
		.join('')}</div></fieldset>`
}

function groupFilters(report: DashboardReport, selected: string[], disabled: boolean): string {
	const groups = report.groups
	if (!groups || groups.state === 'unavailable' || !groups.data.length) return ''
	const remaining = new Set(report.available_projects)
	const buttons: string[] = []
	function addButton(label: string, color: string, projects: string[]) {
		if (!projects.length) return
		const count = projects.filter(project => selected.includes(project)).length
		const pressed = count === projects.length ? 'true' : count ? 'mixed' : 'false'
		buttons.push(`<button type="button" data-group-projects="${escapeHtml(JSON.stringify(projects))}" data-focus-key="group:${escapeHtml(label)}" aria-pressed="${pressed}"><span aria-hidden="true" class="group-dot color-${color}"></span>${escapeHtml(label)} <small>${count}/${projects.length}</small></button>`)
	}
	for (const group of groups.data) {
		const projects = group.projects.filter(project => remaining.delete(project))
		addButton(group.name + (group.archived ? ' · Archived' : ''), group.color ?? 'sky', projects)
	}
	addButton('Ungrouped', 'neutral', [...remaining])
	return buttons.length ? `<fieldset class="group-filters"${disabled ? ' disabled' : ''}><legend>Project groups</legend><div class="filter-options">${buttons.join('')}</div></fieldset>` : ''
}

function renderFilters(
	report: DashboardReport,
	selection: DashboardSelection,
	refreshing: boolean,
	forceDisabled: boolean,
): string {
	const disabled = forceDisabled || !sameIsoWeek(effectiveTimelineDate(report, selection), reportTimelineDate(report))
	return `<section class="filters" aria-labelledby="filters-title">
		<div class="section-heading"><div><p class="eyebrow">Filtered activity view</p><h2 id="filters-title">Filters</h2></div><button type="button" class="button" data-action="refresh" data-focus-key="refresh" ${refreshing ? 'disabled aria-disabled="true"' : ''}>${refreshing ? 'Refreshing…' : 'Refresh now'}</button></div>
		<p class="guidance"><strong>Options reflect activity in the selected ISO week.</strong> Choosing a day in another week clears filters. Activity is non-additive: concurrent project and executor values overlap and must not be added. Multiple values within a filter use OR; project and executor filters combine with AND. These filters do not change the track summary or its day-by-day totals.</p>
		<div class="filter-grid">${groupFilters(report, selection.projects, disabled)}${filterGroup('Projects', 'projects', report.available_projects, selection.projects, disabled)}${filterGroup('Executors', 'executors', report.available_executors, selection.executors, disabled)}</div>
	</section>`
}

/* ---------- Timeline ---------- */

function zonedMinute(value: string, timezone: string): number {
	const parts = formatterFor(timezone, {
		hour: '2-digit',
		minute: '2-digit',
		hourCycle: 'h23',
	}).formatToParts(new Date(value))
	const part = (type: 'hour' | 'minute') => Number(parts.find((item) => item.type === type)?.value ?? 0)
	return part('hour') * 60 + part('minute')
}

function zonedCivilDate(value: string, timezone: string): string {
	const parts = formatterFor(timezone, {
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).formatToParts(new Date(value))
	const part = (type: 'year' | 'month' | 'day') => parts.find((item) => item.type === type)?.value ?? ''
	return `${part('year')}-${part('month')}-${part('day')}`
}

type LaneSection = { label: string; lanes: TimelineLane[]; tag?: string; color?: GroupReport['color'] | 'neutral' }

function laneSections(lanes: TimelineLane[], groups?: GroupReport[]): LaneSection[] {
	const projects = lanes.filter(lane => lane.kind === 'project')
	const executors = lanes.filter(lane => lane.kind === 'executor')
	const sections: LaneSection[] = []
	if (groups?.length) {
		const remaining = new Set(projects)
		for (const group of groups) {
			const members = projects.filter(lane => group.projects.includes(lane.label))
			if (!members.length) continue
			for (const lane of members) remaining.delete(lane)
			const tag = group.archived ? 'Archived' : group.track === 'work' ? 'Work' : 'Play'
			sections.push({ label: group.name, tag, lanes: members, color: group.color })
		}
		if (remaining.size) sections.push({ label: 'Ungrouped', tag: 'Play', lanes: [...remaining], color: 'neutral' })
	} else if (projects.length) {
		sections.push({ label: 'By project', lanes: projects })
	}
	if (executors.length) sections.push({ label: 'By executor', lanes: executors })
	return sections
}

type GanttRow =
	| { kind: 'union' }
	| { kind: 'group'; section: LaneSection }
	| { kind: 'lane'; lane: TimelineLane; section: LaneSection }

function ganttRows(sections: LaneSection[]): GanttRow[] {
	const rows: GanttRow[] = [{ kind: 'union' }]
	for (const section of sections) {
		rows.push({ kind: 'group', section })
		for (const lane of section.lanes) rows.push({ kind: 'lane', lane, section })
	}
	return rows
}

function rowHeight(row: GanttRow): number {
	if (row.kind === 'union') return unionRowHeight
	return row.kind === 'group' ? groupRowHeight : laneRowHeight
}

/** Rounded bar spanning one interval of the zoned day. */
function ganttBar(
	start: string,
	end: string,
	top: number,
	height: number,
	className: string,
	title: string,
	timezone: string,
): string {
	const plotWidth = ganttRight - laneGutter
	const startMinute = zonedMinute(start, timezone)
	const endMinute = Math.max(startMinute + 1, zonedMinute(end, timezone))
	const x = laneGutter + (startMinute / 1440) * plotWidth
	const width = Math.max(3, ((endMinute - startMinute) / 1440) * plotWidth)
	return `<rect class="${className}" x="${x.toFixed(2)}" y="${top}" width="${width.toFixed(2)}" height="${height}" rx="4"><title>${escapeHtml(title)}</title></rect>`
}

function renderGantt(timeline: Timeline, timezone: string, asOf: string, sections: LaneSection[]): string {
	const rows = ganttRows(sections)
	const plotTop = ganttTopAxis
	const plotWidth = ganttRight - laneGutter
	const tops: number[] = []
	let cursor = plotTop
	for (const row of rows) {
		tops.push(cursor)
		cursor += rowHeight(row)
	}
	const plotHeight = Math.max(cursor - plotTop, unionRowHeight)
	const height = plotTop + plotHeight + ganttBottomAxis
	const minuteX = (minute: number) => laneGutter + (minute / 1440) * plotWidth

	const hours = [0, 3, 6, 9, 12, 15, 18, 21, 24]
	const gridlines = hours
		.map(
			(hour) =>
				`<line class="chart-grid" x1="${minuteX(hour * 60).toFixed(2)}" y1="${plotTop}" x2="${minuteX(hour * 60).toFixed(2)}" y2="${plotTop + plotHeight}"></line>`,
		)
		.join('')
	const ticks = hours
		.map(
			(hour) =>
				`<text x="${minuteX(hour * 60).toFixed(2)}" y="${plotTop - 8}" text-anchor="${hour === 0 ? 'start' : hour === 24 ? 'end' : 'middle'}">${String(hour).padStart(2, '0')}:00</text>`,
		)
		.join('')
	const baseline = `<line class="gantt-axis" x1="${laneGutter}" y1="${plotTop + plotHeight}" x2="${ganttRight}" y2="${plotTop + plotHeight}"></line>`

	// Everything right of the current minute is unobserved rather than idle.
	const sameDay = zonedCivilDate(asOf, timezone) === timeline.date
	const nowMinute = sameDay ? zonedMinute(asOf, timezone) : 1440
	const future =
		nowMinute >= 1440
			? ''
			: `<rect class="gantt-future" x="${minuteX(nowMinute).toFixed(2)}" y="${plotTop}" width="${(ganttRight - minuteX(nowMinute)).toFixed(2)}" height="${plotHeight}"></rect><line class="gantt-now" x1="${minuteX(nowMinute).toFixed(2)}" y1="${plotTop - 4}" x2="${minuteX(nowMinute).toFixed(2)}" y2="${plotTop + plotHeight}"><title>Now, ${escapeHtml(formatClock(asOf, timezone))}</title></line><text class="gantt-now-label" x="${minuteX(nowMinute).toFixed(2)}" y="${plotTop + plotHeight + 17}" text-anchor="middle">now</text>`

	const body = rows
		.map((row, index) => {
			const top = tops[index]!
			if (row.kind === 'group') {
				const { label, tag, lanes, color } = row.section
				if (!tag) return `<text class="gantt-group" x="0" y="${top + 16}">${escapeHtml(label)}</text>`
				return `<g class="color-${color ?? 'sky'}"><rect class="gantt-band" y="${top + 2}" width="${ganttRight}" height="${groupRowHeight - 4}" rx="4"></rect>
					<rect class="gantt-project" x="2" y="${top + 3}" width="3" height="${groupRowHeight + lanes.length * laneRowHeight - 6}" rx="1.5"></rect>
					<text class="gantt-label gantt-union-label" x="10" y="${top + 16}">${escapeHtml(truncate(label, 14))}<title>${escapeHtml(label)}</title></text>
					<text class="gantt-group" x="${laneGutter - 12}" y="${top + 16}" text-anchor="end">${tag}</text></g>`
			}
			const stripe = `<rect class="gantt-track" x="${laneGutter}" y="${top + 2}" width="${plotWidth}" height="${rowHeight(row) - 4}" rx="4"></rect>`
			if (row.kind === 'union') {
				const bars = timeline.intervals
					.map((interval) =>
						ganttBar(
							interval.start,
							interval.end,
							top + 8,
							unionRowHeight - 16,
							`gantt-bar gantt-union concurrency-${Math.min(interval.concurrency, 2)}`,
							`${formatClock(interval.start, timezone)}–${formatClock(interval.end, timezone)}; concurrency ${interval.concurrency}`,
							timezone,
						),
					)
					.join('')
				return `${stripe}<text class="gantt-label gantt-union-label" x="0" y="${top + 22}">All selected</text><text class="gantt-total" x="${laneGutter - 12}" y="${top + 22}" text-anchor="end">${formatMinutes(timeline.minutes)}</text>${bars}`
			}
			const bars = row.lane.intervals
				.map((interval) =>
					ganttBar(
						interval.start,
						interval.end,
						top + 6,
						laneRowHeight - 12,
						`gantt-bar gantt-${row.lane.kind}${row.section.color ? ` color-${row.section.color}` : ''}`,
						`${row.lane.label}: ${formatClock(interval.start, timezone)}–${formatClock(interval.end, timezone)}`,
						timezone,
					),
				)
				.join('')
			const indent = !!row.section.tag
			return `${stripe}<text class="gantt-label" x="${indent ? 18 : 0}" y="${top + 16}">${escapeHtml(truncate(row.lane.label, indent ? 15 : laneLabelChars))}<title>${escapeHtml(row.lane.label)}</title></text><text class="gantt-total" x="${laneGutter - 12}" y="${top + 16}" text-anchor="end">${formatMinutes(row.lane.minutes)}</text>${bars}`
		})
		.join('')

	const empty =
		timeline.intervals.length === 0
			? `<text class="gantt-empty" x="${(laneGutter + plotWidth / 2).toFixed(2)}" y="${(plotTop + plotHeight / 2 + 5).toFixed(2)}" text-anchor="middle">No activity recorded yet today</text>`
			: ''

	return `<svg class="gantt-chart" viewBox="0 0 ${chartWidth} ${height}" role="img" aria-labelledby="timeline-svg-title timeline-svg-desc"><title id="timeline-svg-title">Current-day activity timeline</title><desc id="timeline-svg-desc">Gantt lanes across a 24-hour ${escapeHtml(timezone)} day. The top lane is every selected interval unioned, shaded where raw evidence was concurrent. Below it, one lane per project and one lane per executor: bars are unioned within a lane, so overlap is only visible where bars in different lanes line up vertically. Project and executor lanes describe the same time and must not be added. The daily table below lists every value.</desc><rect class="gantt-plot" x="${laneGutter}" y="${plotTop}" width="${plotWidth}" height="${plotHeight}" rx="6"></rect>${gridlines}${future}${body}${empty}${baseline}${ticks}</svg>`
}

function laneEquivalent({ label, tag, lanes }: LaneSection, timezone: string): string {
	const heading = escapeHtml(label) + (tag ? ` · ${tag}` : '')
	const items = lanes
		.map(
			(lane) =>
				`<li><strong>${escapeHtml(lane.label)}</strong> · ${formatMinutes(lane.minutes)} · ${lane.intervals
					.map((interval) => `${formatClock(interval.start, timezone)}–${formatClock(interval.end, timezone)}`)
					.join(', ')}</li>`,
		)
		.join('')
	return `<h4>${heading}</h4><ul class="text-equivalent">${items}</ul>`
}

function renderTimelineData(timeline: Timeline, timezone: string, asOf: string, grouped: DashboardReport['groups']): string {
	const sections = laneSections(timeline.lanes, grouped?.state === 'unavailable' ? undefined : grouped?.data)
	const equivalents = timeline.intervals.length
		? `<ol class="text-equivalent">${timeline.intervals.map((interval) => `<li>${formatTimestamp(interval.start, timezone)}–${formatTimestamp(interval.end, timezone)}; concurrency ${interval.concurrency}</li>`).join('')}</ol>`
		: '<p>No activity intervals recorded today.</p>'
	const guidance = timeline.day_period.status === 'ACTIVITY' ? 'Select a group in History to compare its time with its schedule.'
		: grouped ? 'Each selected group adds its limit once. Executor filters only change recorded time.'
		: `Goals and limits apply to the selected track for ${escapeHtml(timeline.date)} and its full Monday–Sunday ${escapeHtml(timeline.week)} week, not separate project or executor quotas.`
	return `<div class="verdict-grid activity-period-grid">${verdictCard('Selected day', timeline.day_period)}${verdictCard('Selected ISO week', timeline.week_period)}</div><p class="guidance">Timeline worked totals follow the Project and Executor filters. ${guidance}</p><ul class="chart-legend"><li><span class="block-swatch" aria-hidden="true"></span>Single-source evidence</li><li><span class="block-swatch concurrent" aria-hidden="true"></span>Concurrent evidence</li><li><span class="block-swatch project" aria-hidden="true"></span>Project lane</li><li><span class="block-swatch executor" aria-hidden="true"></span>Executor lane</li></ul><p class="guidance">Lanes share one clock. Bars are unioned inside a lane, so a project lane and an executor lane that line up vertically describe the same minutes and must not be added.</p><p class="scroll-hint">Scroll the chart horizontally to see the full day.</p><div class="chart-scroll" tabindex="0" role="region" aria-label="Scrollable current-day timeline">${renderGantt(timeline, timezone, asOf, sections)}</div><details><summary>Timeline text equivalent</summary><h4>All selected activity</h4>${equivalents}${sections.map(section => laneEquivalent(section, timezone)).join('')}</details>`
}

function renderTimeline({ timeline: panel, timezone, as_of, groups }: DashboardReport): string {
	return `<section aria-labelledby="timeline-title"><div class="section-heading"><div><p class="eyebrow">Selected day · ${escapeHtml(timezone)}</p><h2 id="timeline-title" tabindex="-1">Activity timeline</h2></div></div>${panelNotice(panel)}${panel.state === 'unavailable' ? '' : renderTimelineData(panel.data, timezone, as_of, groups)}</section>`
}

/* ---------- Trend ---------- */

function renderRange(selection: DashboardSelection): string {
	const preset = selection.range.preset
	const buttons = ([7, 30, 90] as const)
		.map(
			(days) =>
				`<button type="button" data-range="${days}" data-focus-key="range:${days}" aria-pressed="${preset === days}">${days} days</button>`,
		)
		.join('')
	const custom = preset === 'custom' ? selection.range : { start_date: '', end_date: '' }
	return `<div class="range-controls" role="group" aria-label="Trend range">${buttons}<button type="button" data-range="custom" data-focus-key="range:custom" aria-pressed="${preset === 'custom'}">Custom</button></div>${preset === 'custom' ? `<div class="custom-range"><label>From <input type="date" name="start_date" value="${escapeHtml(custom.start_date)}" data-focus-key="start-date"></label><label>To <input type="date" name="end_date" value="${escapeHtml(custom.end_date)}" data-focus-key="end-date"></label><button type="button" class="button" data-action="apply-range" data-focus-key="apply-range">Apply range</button></div>` : ''}`
}

function breakdownLine(entries: readonly DayBreakdown[]): string {
	if (entries.length === 0) return 'None recorded'
	const shown = entries.slice(0, 3).map((entry) => `${escapeHtml(entry.label)} ${formatMinutes(entry.minutes)}`)
	const remaining = entries.length - shown.length
	return [...shown, ...(remaining > 0 ? [`+${remaining} more`] : [])].join(' · ')
}

function breakdownText(entries: readonly DayBreakdown[]): string {
	if (entries.length === 0) return 'None recorded'
	return entries.map((entry) => `${escapeHtml(entry.label)} ${formatMinutes(entry.minutes)}`).join('; ')
}

function activitySpan(day: DayDetail, timezone: string): string | null {
	if (day.first_activity_at === null || day.last_activity_at === null) return null
	return `${formatClock(day.first_activity_at, timezone)}–${formatClock(day.last_activity_at, timezone)}`
}

/** Inspectable detail for one heatmap cell: the day's verdict, then what it was made of. */
function dayCard(day: DayDetail, timezone: string): string {
	const period = day.period
	const display = periodPresentation(period)
	const span = activitySpan(day, timezone)
	const body =
		period.worked_minutes === 0
			? '<p class="tip-empty">No working time recorded.</p>'
			: `<dl class="tip-breakdown"><div><dt>Projects</dt><dd>${breakdownLine(day.projects)}</dd></div><div><dt>Executors</dt><dd>${breakdownLine(day.executors)}</dd></div></dl><p class="tip-meta">${day.interval_count} interval${day.interval_count === 1 ? '' : 's'}${span === null ? '' : ` · ${escapeHtml(span)}`}</p><p class="tip-note">Activity overlaps; never add it up.</p>`
	return `<p class="tip-date">${escapeHtml(formatCivilDay(day.date))}</p><p class="tip-total"><span class="tip-figure">${formatMinutes(period.worked_minutes)}</span><span class="tip-stamp">${display.label}</span></p><p class="tip-target">${display.policy} · ${display.caption}</p>${body}`
}

/**
 * Calendar heatmap of the globally unioned Overall series, as a CSS grid so a
 * hovered or focused day can open a detail card and selection can drive the
 * timeline. Columns are Monday-started weeks and intensity is quartered against
 * the busiest day. The daily values table carries the same numbers.
 */
function renderHeatmap(days: readonly DayDetail[], timezone: string, selectedDate: string, track: Track, selection: DashboardSelection, history: HistorySelection, group?: string): string {
	if (days.length === 0) return ''
	const first = weekdayIndex(days[0]!.date)
	if (first === null) return ''
	const selectedWeek = selectedDate === undefined ? undefined : isoWeekStart(selectedDate)
	const cellsData = days.map(day => {
		const row = group && day.allocation?.find(r => r.name === group)
		if (!row) return { minutes: day.period.worked_minutes }
		const excluded = history.scheduled && !row.policy?.minutes && !row.policy?.upper
		return { minutes: excluded ? 0 : Math.round(row.ms / 60000), row, excluded }
	})
	const busiest = Math.max(...cellsData.map(cell => cell.minutes))
	const columns = Math.ceil((first + days.length) / 7)
	const [density, columnStep] =
		columns <= 14
			? (['heat-roomy', 24] as const)
			: columns <= 27
				? (['heat-medium', 18] as const)
				: columns <= 40
					? (['heat-compact', 15] as const)
					: (['heat-dense', 12] as const)
	const pads = '<li class="heat-pad"></li>'.repeat(first)
	const cells = days
		.map((day, index) => {
			const column = Math.floor((first + index) / 7)
			// A centred card needs half its width on each side, so columns nearer
			// than that to an edge anchor to it instead.
			const anchor =
				column * columnStep < tipReach
					? ' tip-start'
					: (columns - 1 - column) * columnStep < tipReach
						? ' tip-end'
						: ''
			const { minutes, row, excluded } = cellsData[index]!
			const level = minutes === 0 ? 0 : Math.min(4, Math.ceil((minutes / busiest) * 4))
			const selected = day.date === selectedDate
			const inSelectedWeek = selectedWeek !== undefined && isoWeekStart(day.date) === selectedWeek
			if (row) {
				const { url, note } = groupDayLink(selection, day.date, excluded ? [] : Object.keys(row.projects), history)
				const label = `${day.date} · ${row.policy?.state ?? 'Outside commitment'} · ${excluded ? 'Excluded' : formatMinutes(minutes)}${note}`
				const action = url ? `href="${escapeHtml(url)}"` : 'role="img"'
				return `<li><a class="heat-cell heat-${level}${inSelectedWeek ? ' heat-selected-week' : ''}" ${action} aria-label="${label}"></a><div class="heat-tip${anchor}" aria-hidden="true">${label}</div></li>`
			}
			return `<li><a class="heat-cell heat-${level}${inSelectedWeek ? ' heat-selected-week' : ''}${selected ? ' heat-selected' : ''}" data-timeline-date="${escapeHtml(day.date)}" data-focus-key="timeline:${escapeHtml(day.date)}" href="${escapeHtml(activityUrl(selection, day.date, selectedDate, history))}" aria-label="Inspect ${escapeHtml(formatCivilDay(day.date))} in the activity timeline"></a><div class="heat-tip status-${periodPresentation(day.period).tone}${anchor}" aria-hidden="true">${dayCard(day, timezone)}</div></li>`
		})
		.join('')
	const monthLabels: string[] = []
	let labelled = ''
	for (let column = 0; column < columns; column += 1) {
		const day = days[Math.max(0, column * 7 - first)]
		const month = day === undefined ? '' : formatCivilMonth(day.date)
		monthLabels.push(month === labelled ? '<li></li>' : `<li>${escapeHtml(month)}</li>`)
		if (month !== labelled) labelled = month
	}
	const weekdays = ['Mon', '', 'Wed', '', 'Fri', '', '']
		.map((label) => `<li>${label}</li>`)
		.join('')
	const scope = group ? escapeHtml(group) : track === 'all' ? 'Overall' : track === 'work' ? 'Work' : 'Play'
	const summary = `Calendar heatmap of ${scope.toLowerCase()} minutes with overlaps merged from ${days[0]!.date} to ${days.at(-1)!.date}. Busiest day ${formatMinutes(busiest)}. Every value is listed in the daily values table below.`
	return `<div class="heatmap"><div class="heatmap-heading"><h3 id="heatmap-title">${scope} day-by-day</h3><p class="heatmap-hint">Hover for detail · select a day to inspect its timeline · outlined cells mark the selected week.</p></div><div class="heat-scroll"><div class="heat-board ${density}"><div class="heat-corner"></div><ol class="heat-months" aria-hidden="true">${monthLabels.join('')}</ol><ul class="heat-weekdays" aria-hidden="true">${weekdays}</ul><ol class="heat-grid" aria-label="${escapeHtml(summary)}">${pads}${cells}</ol></div></div><ul class="heat-scale"><li>Less</li><li><span class="heat-swatch heat-0" aria-hidden="true"></span></li><li><span class="heat-swatch heat-1" aria-hidden="true"></span></li><li><span class="heat-swatch heat-2" aria-hidden="true"></span></li><li><span class="heat-swatch heat-3" aria-hidden="true"></span></li><li><span class="heat-swatch heat-4" aria-hidden="true"></span></li><li>More · busiest ${formatMinutes(busiest)}</li></ul></div>`
}

function meetsTarget(period: ActivityPeriod): boolean {
	return period.status === 'LIMIT' ? period.worked_minutes <= period.target_minutes : period.worked_minutes >= period.target_minutes
}

function goalVerdict(period: ActivityPeriod, endDate: string, today: string): { label: string; tone: string } {
	if (endDate > today) return { label: 'Upcoming', tone: 'pending' }
	if (endDate === today) return { label: 'In progress', tone: 'pending' }
	if (period.status === 'LIMIT') {
		if (!period.target_minutes) return { label: 'Off', tone: 'rest' }
		return meetsTarget(period) ? { label: 'Within limit', tone: 'met' } : { label: 'Over limit', tone: 'short' }
	}
	if (period.target_minutes === 0) return { label: 'No goal', tone: 'rest' }
	return meetsTarget(period)
		? { label: 'Goal met', tone: 'met' }
		: { label: 'Below goal', tone: 'short' }
}

function historyViews(target: string) {
	return { calendar: `${target} calendar`, comparison: `${target} comparison`, progress: 'Weekly progress' }
}

function weeklyVerdict(week: Trend['weeks'][number], today: string): { label: string; tone: string } {
	return week.start_date <= today && week.end_date >= today
		? { label: 'In progress', tone: 'pending' }
		: goalVerdict(week.period, week.end_date, today)
}

function renderGoalComparison(trend: Trend, today: string, selection: DashboardSelection, history: HistorySelection, selectedDate: string, selectedWeek?: string): string {
	const targetName = trend.days[0]?.period.status === 'LIMIT' ? 'Limit' : 'Goal'
	const maximum = Math.max(2880, ...trend.weeks.flatMap((week) => [week.period.worked_minutes, week.period.target_minutes])) * 1.05
	const week = trend.weeks.find((week) => week.start_date === selectedWeek) ?? trend.weeks.at(-1)
	if (!week) return '<p>No weeks in this range.</p>'
	const choices = trend.weeks.map((candidate) => {
		const state = weeklyVerdict(candidate, today)
		const width = candidate.period.worked_minutes / maximum * 400
		const target = candidate.period.target_minutes / maximum * 400
		return `<button type="button" class="history-week-choice goal-${state.tone}" data-history-week="${candidate.start_date}" data-focus-key="history-week:${candidate.start_date}" aria-pressed="${candidate === week}"><span class="history-week-heading"><strong>${formatCivilDate(candidate.start_date)} – ${formatCivilDate(candidate.end_date)}</strong><span class="goal-state">${state.label}</span></span><svg viewBox="0 0 400 30" aria-hidden="true"><rect class="history-rail" x="0" y="5" width="400" height="20" rx="4"></rect><rect class="history-fill" x="0" y="5" width="${width.toFixed(2)}" height="20" rx="4"></rect><line class="history-goal-line" x1="${target.toFixed(2)}" x2="${target.toFixed(2)}" y1="0" y2="30"></line></svg><span>${formatMinutes(candidate.period.worked_minutes)} / ${formatMinutes(candidate.period.target_minutes)} ${targetName.toLowerCase()}</span></button>`
	}).join('')
	const dailyMaximum = Math.max(600, ...week.days.flatMap((day) => [day.period.worked_minutes, day.period.target_minutes])) * 1.05
	const columns = week.days.map((day) => {
		const state = goalVerdict(day.period, day.date, today)
		const height = day.period.worked_minutes / dailyMaximum * 150
		const target = 175 - day.period.target_minutes / dailyMaximum * 150
		return `<a class="history-day-column goal-${state.tone}" data-timeline-date="${day.date}" data-focus-key="timeline:${day.date}" href="${escapeHtml(activityUrl(selection, day.date, selectedDate, history))}" aria-label="${escapeHtml(`${formatCivilDay(day.date)}: ${formatMinutes(day.period.worked_minutes)}. ${targetName} ${formatMinutes(day.period.target_minutes)}. ${state.label}. Inspect timeline.`)}"><strong>${day.date > today ? '—' : formatMinutes(day.period.worked_minutes)}</strong><svg viewBox="0 0 48 180" aria-hidden="true"><line class="chart-grid" x1="0" x2="48" y1="175" y2="175"></line>${day.date > today ? '' : `<rect class="history-fill" x="9" y="${(175 - height).toFixed(2)}" width="30" height="${height.toFixed(2)}" rx="4"></rect>`}${day.period.target_minutes === 0 ? '' : `<line class="history-goal-line" x1="0" x2="48" y1="${target.toFixed(2)}" y2="${target.toFixed(2)}"></line>`}</svg><time datetime="${day.date}">${escapeHtml(formatCivilDay(day.date))}</time><small>${day.period.target_minutes === 0 ? targetName === 'Limit' ? 'Off' : 'No goal' : `${targetName} ${formatMinutes(day.period.target_minutes)}`}</small><span class="goal-state">${state.label}</span></a>`
	}).join('')
	const dailyRows = week.days.map((day) => `<tr><th scope="row">${day.date}</th><td>${formatMinutes(day.period.worked_minutes)}</td><td>${formatMinutes(day.period.target_minutes)}</td><td>${goalVerdict(day.period, day.date, today).label}</td></tr>`).join('')
	return `<p class="guidance">Compare weekly Work on one scale. Select a week to see its daily Work. Dashed marks show ${targetName.toLowerCase()}s; extra Work remains visible above them.</p><div class="history-comparison"><div><h3>Weekly Work against ${targetName.toLowerCase()}s</h3><div class="history-week-choices">${choices}</div></div><div class="history-daily-panel"><h3>Week of ${escapeHtml(formatCivilDate(week.start_date))}</h3><p class="guidance">Daily Work · Select a day to inspect its timeline.</p><div class="history-day-columns">${columns}</div><details><summary>View this week’s daily values</summary><div class="table-scroll"><table><caption>Daily Work for the full selected week</caption><thead><tr><th scope="col">Date</th><th scope="col">Worked</th><th scope="col">${targetName}</th><th scope="col">Status</th></tr></thead><tbody>${dailyRows}</tbody></table></div></details></div></div>`
}

function renderWeeklyProgress(trend: Trend, today: string): string {
	const targetName = trend.days[0]?.period.status === 'LIMIT' ? 'Limit' : 'Goal'
	const maximum = Math.ceil(Math.max(2880, ...trend.weeks.flatMap((week) => [week.period.worked_minutes, week.period.target_minutes])) / 60) * 60
	const y = (minutes: number) => (158 - minutes / maximum * 140).toFixed(2)
	const cards = trend.weeks.map((week) => {
		const state = weeklyVerdict(week, today)
		let goal = 0
		const actual: string[] = week.start_date <= today ? ['38,158'] : []
		const goals = ['38,158']
		const rows = week.days.map((day, index) => {
			goal += day.period.target_minutes
			const x = 38 + (index + 1) / 7 * 230
			goals.push(`${x.toFixed(2)},${y(goal)}`)
			if (day.date <= today) actual.push(`${x.toFixed(2)},${y(day.cumulative_minutes)}`)
			return `<tr><th scope="row">${day.date}</th><td>${day.date > today ? 'Upcoming' : formatMinutes(day.cumulative_minutes)}</td><td>${formatMinutes(goal)}</td></tr>`
		}).join('')
		const axes = [0, maximum / 2, maximum].map((value) => `<line class="chart-grid" x1="38" x2="268" y1="${y(value)}" y2="${y(value)}"></line><text x="32" y="${Number(y(value)) + 4}" text-anchor="end">${value / 60}h</text>`).join('')
		const labels = ['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((label, index) => `<text x="${(38 + (index + 1) / 7 * 230).toFixed(2)}" y="181" text-anchor="middle">${label}</text>`).join('')
		return `<article class="history-progress-card goal-${state.tone}"><div class="history-week-heading"><h3>${formatCivilDate(week.start_date)} – ${formatCivilDate(week.end_date)}</h3><span class="goal-state">${state.label}</span></div><p>${formatMinutes(week.period.worked_minutes)} / ${formatMinutes(week.period.target_minutes)} ${targetName.toLowerCase()}</p><svg viewBox="0 0 280 194" role="img" aria-label="${escapeHtml(`Week of ${week.start_date}: cumulative Work versus cumulative ${targetName.toLowerCase()}. ${state.label}. Exact cumulative values follow.`)}">${axes}${labels}<polyline class="history-goal-line" points="${goals.join(' ')}"></polyline>${actual.length === 0 ? '' : `<polyline class="history-actual-line" points="${actual.join(' ')}"></polyline>`}</svg><button type="button" class="button" data-history-week="${week.start_date}" data-focus-key="history-week:${week.start_date}">Inspect daily values</button><details><summary>View cumulative values</summary><div class="table-scroll"><table><caption>Cumulative Work and ${targetName.toLowerCase()} from Monday</caption><thead><tr><th scope="col">Date</th><th scope="col">Worked</th><th scope="col">${targetName}</th></tr></thead><tbody>${rows}</tbody></table></div></details></article>`
	}).join('')
	return `<p class="guidance">Solid line: cumulative Work. Wide dashed line: cumulative ${targetName.toLowerCase()}. All weeks share a 0–${maximum / 60}h scale. Days off flatten the ${targetName.toLowerCase()}. Future dates have no actual line.</p><div class="history-progress-grid">${cards}</div>`
}

function renderWorkHistory(trend: Trend, today: string, history: HistorySelection, selectedDate: string, selection: DashboardSelection): string {
	const limited = trend.days[0]?.period.status === 'LIMIT'
	const targetName = limited ? 'Limit' : 'Goal'
	const legend = limited
		? '<span class="goal-met">✓ Within limit</span><span class="goal-short">↑ Over limit</span><span>Off</span>'
		: '<span class="goal-met">✓ Goal met</span><span class="goal-short">↓ Below goal</span><span>No goal / day off</span>'
	const days = new Map(trend.days.map((day) => [day.date, day]))
	const completedDays = trend.days.filter((day) => day.date < today && day.period.target_minutes > 0)
	const completedWeeks = trend.weeks.filter((week) => week.end_date < today && week.start_date >= trend.start_date && week.end_date <= trend.end_date && week.period.target_minutes > 0)
	const rate = (periods: readonly { period: ActivityPeriod }[], unit: string) => {
		const met = periods.filter(({ period }) => meetsTarget(period)).length
		return `<strong>${periods.length === 0 ? '—' : `${Math.round(met / periods.length * 100)}%`}</strong><span>${met} of ${periods.length} completed ${unit} ${limited ? 'within limit' : 'met'}</span>`
	}
	const rows = trend.weeks.map((week) => {
		const partial = week.start_date < trend.start_date || week.end_date > trend.end_date
		const verdict = weeklyVerdict(week, today)
		const cells = Array.from({ length: 7 }, (_, index) => {
			const date = new Date(`${week.start_date}T00:00:00Z`)
			date.setUTCDate(date.getUTCDate() + index)
			const key = date.toISOString().slice(0, 10)
			const day = days.get(key)
			if (!day) return '<div class="goal-day goal-outside"><span aria-hidden="true">·</span><span class="sr-only">Outside selected range</span></div>'
			const state = goalVerdict(day.period, key, today)
			const amount = formatMinutes(day.period.worked_minutes)
			const goal = `${targetName} ${formatMinutes(day.period.target_minutes)}`
			const label = `${formatCivilDay(key)}: ${amount}. ${goal}. ${state.label}. Inspect timeline.`
			return `<a class="goal-day goal-${state.tone}" data-timeline-date="${key}" data-focus-key="timeline:${key}" data-selected="${key === selectedDate}" href="${escapeHtml(activityUrl(selection, key, selectedDate, history))}"${key === today ? ' aria-current="date"' : ''} aria-label="${escapeHtml(label)}"><time datetime="${key}">${Number(key.slice(8))} ${escapeHtml(formatCivilMonth(key).split(' ')[0]!)}</time><strong>${amount}</strong><small>${day.period.target_minutes === 0 ? targetName === 'Limit' ? 'Off' : 'No goal' : goal}</small><span class="goal-state">${key === today ? 'Today' : key > today ? 'Future' : state.label}</span></a>`
		}).join('')
		return `<li class="goal-week"><div class="goal-week-name"><strong>Week of</strong><time datetime="${week.start_date}">${escapeHtml(formatCivilDay(week.start_date))}</time></div>${cells}<div class="goal-week-total goal-${verdict.tone}"><strong>${formatMinutes(week.period.worked_minutes)}</strong><span>of ${formatMinutes(week.period.target_minutes)} ${targetName.toLowerCase()}</span><span class="goal-state">${verdict.label}</span>${partial ? '<small>Full week · outside-range days included</small>' : ''}</div></li>`
	}).join('')
	const weeklyRows = trend.weeks.map((week) => `<tr><th scope="row">${week.start_date} – ${week.end_date}</th><td>${formatMinutes(week.period.worked_minutes)}</td><td>${formatMinutes(week.period.target_minutes)}</td><td>${weeklyVerdict(week, today).label}</td></tr>`).join('')
	const total = trend.days.reduce((sum, day) => sum + day.period.worked_minutes, 0)
	const switcher = `<fieldset class="track-switch history-switch"><legend>History view</legend><div class="track-options">${Object.entries(historyViews(targetName)).map(([value, label]) => `<label><input class="sr-only" type="radio" name="history_view" value="${value}" aria-controls="history-visual" data-focus-key="history:${value}"${history.view === value ? ' checked' : ''}><span><span class="track-check" aria-hidden="true">✓</span>${label}</span></label>`).join('')}</div></fieldset>`
	const visual = history.view === 'comparison'
		? renderGoalComparison(trend, today, selection, history, selectedDate, history.week ?? isoWeekStart(selectedDate))
		: history.view === 'progress'
			? renderWeeklyProgress(trend, today)
			: `<div class="goal-heading" aria-hidden="true"><span></span>${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Full week'].map((day) => `<span>${day}</span>`).join('')}</div><ol class="goal-weeks" role="list">${rows}</ol>`
	return `<div class="goal-calendar">${switcher}<p class="guidance">${trend.start_date} – ${trend.end_date} · Work ${targetName.toLowerCase()}s use the full track, without Project or Executor filters.</p><div class="goal-scores"><div>${rate(completedDays, 'days')}</div><div>${rate(completedWeeks, 'weeks')}</div><div><strong>${formatMinutes(total)}</strong><span>Work recorded in this range</span></div></div><p class="goal-legend">${legend}<span class="goal-pending">In progress / upcoming</span></p><div id="history-visual" data-history-view="${history.view}">${visual}</div><p class="guidance">Rates include only completed days and full weeks inside this range with a positive ${targetName.toLowerCase()}. Today and the current week stay in progress. ${limited ? 'Current group schedules and date exceptions apply to past dates.' : 'Days off and half-days adjust goals. Weekend Work counts toward the weekly goal.'} Full-week charts and totals include days outside this range. No recorded activity counts as zero; record coverage is not known.</p><details><summary>View weekly values</summary><div class="table-scroll"><table><caption>Full Monday–Sunday Work totals, including days outside the selected range</caption><thead><tr><th scope="col">Week</th><th scope="col">Worked</th><th scope="col">${targetName}</th><th scope="col">Status</th></tr></thead><tbody>${weeklyRows}</tbody></table></div></details></div>`
}

function renderTrendData(trend: Trend, timezone: string, asOf: string, selectedDate: string, track: Track, history: HistorySelection, selection: DashboardSelection): string {
	const plotTop = 20
	const plotBottom = chartHeight - 60
	const plotLeft = 62
	const plotRight = chartWidth - 96
	const allPoints = trend.series.flatMap((series) => series.points)
	const maximum = Math.max(1, ...allPoints.map((point) => point.minutes))
	const dates = [...new Set(trend.series.flatMap((series) => series.points.map((point) => point.date)))].sort()
	const dateIndex = new Map(dates.map((date, index) => [date, index]))
	const pointCount = Math.max(2, dates.length)
	const positionOf = (index: number, minutes: number) => ({
		x: plotLeft + (index / (pointCount - 1)) * (plotRight - plotLeft),
		y: plotTop + (1 - minutes / maximum) * (plotBottom - plotTop),
	})
	const lines = trend.series
		.map((series, index) => {
			const points = series.points
				.map((point, pointIndex) => {
					const { x, y } = positionOf(dateIndex.get(point.date) ?? pointIndex, point.minutes)
					return `${x.toFixed(2)},${y.toFixed(2)}`
				})
				.join(' ')
			return `<polyline points="${points}" class="trend-line series-${index % 4}" vector-effect="non-scaling-stroke"><title>${escapeHtml(series.kind)}: ${escapeHtml(series.label)}</title></polyline>`
		})
		.join('')
	const endpoints = trend.series
		.map((series, index) => {
			const last = series.points.at(-1)
			if (!last) return ''
			const { x, y } = positionOf(dateIndex.get(last.date) ?? series.points.length - 1, last.minutes)
			const value = formatMinutes(last.minutes)
			const tagWidth = Math.max(46, value.length * 9 + 12)
			return `<circle class="trend-dot series-${index % 4}" cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="5"></circle><rect class="trend-tag" x="${(x + 9).toFixed(2)}" y="${(y - 12).toFixed(2)}" width="${tagWidth}" height="24" rx="7"></rect><text class="trend-tag-text" x="${(x + 15).toFixed(2)}" y="${(y + 5).toFixed(2)}">${value}</text>`
		})
		.join('')
	const hoverTargets = dates
		.map((date, datePosition) => {
			const x = positionOf(datePosition, 0).x
			const left = datePosition === 0 ? plotLeft : (positionOf(datePosition - 0.5, 0).x + x) / 2
			const right = datePosition === dates.length - 1 ? plotRight : (x + positionOf(datePosition + 0.5, 0).x) / 2
			const values = trend.series
				.map((series, seriesIndex) => {
					const point = series.points.find((candidate) => candidate.date === date)
					if (!point) return ''
					const { y } = positionOf(datePosition, point.minutes)
					const value = formatMinutes(point.minutes)
					const tagWidth = Math.max(46, value.length * 9 + 12)
					const tagY = Math.max(plotTop, Math.min(plotBottom - 24, y - 12))
					return `<circle class="trend-hover-dot series-${seriesIndex % 4}" cx="${x.toFixed(2)}" cy="${y.toFixed(2)}" r="5"></circle><rect class="trend-hover-tag series-${seriesIndex % 4}" x="${(x + 9).toFixed(2)}" y="${tagY.toFixed(2)}" width="${tagWidth}" height="24" rx="7"></rect><text class="trend-hover-tag-text" x="${(x + 15).toFixed(2)}" y="${(tagY + 17).toFixed(2)}">${value}</text>`
				})
				.join('')
			const label = trend.series
				.map((series) => {
					const point = series.points.find((candidate) => candidate.date === date)
					return point === undefined ? null : `${series.kind} ${series.label}: ${formatMinutes(point.minutes)}`
				})
				.filter((entry): entry is string => entry !== null)
				.join(', ')
			return `<g class="trend-hover" tabindex="0" aria-label="${escapeHtml(`${date}: ${label}`)}"><title>${escapeHtml(`${date}: ${label}`)}</title><rect class="trend-hit" x="${left.toFixed(2)}" y="${plotTop}" width="${(right - left).toFixed(2)}" height="${plotBottom - plotTop}"></rect><line class="trend-hover-line" x1="${x.toFixed(2)}" y1="${plotTop}" x2="${x.toFixed(2)}" y2="${plotBottom}"></line>${values}</g>`
		})
		.join('')
	const axes = [maximum, Math.round(maximum / 2), 0]
		.map((minutes, index) => {
			const y = plotTop + index * ((plotBottom - plotTop) / 2)
			return `<line x1="${plotLeft}" y1="${y}" x2="${plotRight}" y2="${y}" class="chart-grid"></line><text x="${plotLeft - 8}" y="${y + 5}" text-anchor="end">${formatMinutes(minutes)}</text>`
		})
		.join('')
	const dateLabels = `<text x="${plotLeft}" y="${chartHeight - 18}" text-anchor="start">${escapeHtml(trend.start_date)}</text><text x="${plotRight}" y="${chartHeight - 18}" text-anchor="end">${escapeHtml(trend.end_date)}</text>`
	const legend = trend.series
		.map(
			(series, index) =>
				`<li><span class="legend-line series-${index % 4}" aria-hidden="true"></span><strong>${escapeHtml(series.kind)}</strong>: ${escapeHtml(series.label)}</li>`,
		)
		.join('')
	const details = new Map(trend.days.map((day) => [day.date, day]))
	const headings = trend.series
		.map((series) => `<th scope="col">${escapeHtml(series.kind)}: ${escapeHtml(series.label)}</th>`)
		.join('')
	const valuesBySeries = trend.series.map(
		(series) => new Map(series.points.map((point) => [point.date, point.minutes])),
	)
	const rows = dates
		.map((date) => {
			const day = details.get(date)
			const detailCells =
				day === undefined
					? '<td>No data</td><td>No data</td><td>No data</td><td>No data</td><td>No data</td><td>No data</td>'
					: `<td>${periodPresentation(day.period).policy}</td><td>${periodPresentation(day.period).label}</td><td>${day.interval_count}</td><td>${escapeHtml(activitySpan(day, timezone) ?? 'No activity')}</td><td>${breakdownText(day.projects)}</td><td>${breakdownText(day.executors)}</td>`
			return `<tr><th scope="row">${escapeHtml(date)}</th>${valuesBySeries.map((values) => `<td>${values.has(date) ? formatMinutes(values.get(date)!) : 'No data'}</td>`).join('')}${detailCells}</tr>`
		})
		.join('')
	const comparison = `<ul class="chart-legend">${legend}</ul><p class="scroll-hint">Scroll the chart horizontally to see the full range.</p><div class="chart-scroll" tabindex="0" role="region" aria-label="Scrollable daily activity trend"><svg class="trend-chart" viewBox="0 0 ${chartWidth} ${chartHeight}" role="img" aria-labelledby="trend-svg-title trend-svg-desc"><title id="trend-svg-title">Daily activity trend</title><desc id="trend-svg-desc">Separate, non-stacked lines. Series overlap and are not additive. Hover or focus a day to see that day’s value on every line. The labelled dot on each line is its most recent day.</desc>${axes}${dateLabels}${lines}${endpoints}${hoverTargets}</svg></div>`
	return `${track === 'work' && trend.days[0]?.period.status !== 'ACTIVITY' ? `${renderWorkHistory(trend, zonedCivilDate(asOf, timezone), history, selectedDate, selection)}<details><summary>Compare activity series</summary>${comparison}</details>` : `${comparison}${renderHeatmap(trend.days, timezone, selectedDate, track, selection, history)}`}<details><summary>View daily values</summary><p class="guidance">Exact values behind the chart, provided for comparison and as a text alternative. Day details describe the selected track with overlaps merged. Project and executor activity overlap and must not be added.</p><div class="table-scroll"><table><caption>Daily working time by date and series</caption><thead><tr><th scope="col">Date</th>${headings}<th scope="col">Goal or limits</th><th scope="col">Status</th><th scope="col">Intervals</th><th scope="col">First–last</th><th scope="col">Project activity</th><th scope="col">Executor activity</th></tr></thead><tbody>${rows}</tbody></table></div></details>`
}

function renderTrend(
	panel: DashboardReport['trend'],
	selection: DashboardSelection,
	timezone: string,
	asOf: string,
	selectedDate: string,
	history: HistorySelection,
): string {
	const goals = selection.track === 'work' && panel.state !== 'unavailable' && panel.data.days[0]?.period.status !== 'ACTIVITY'
	const targetName = goals && panel.data.days[0]?.period.status === 'LIMIT' ? 'Limit' : 'Goal'
	return `<section aria-labelledby="trend-title"><div class="section-heading"><div><p class="eyebrow">${goals ? `Work · Historical ${targetName.toLowerCase()}s` : 'Independent, non-stacked series'}</p><h2 id="trend-title">${goals ? historyViews(targetName)[history.view] : 'Activity trend'}</h2></div>${renderRange(selection)}</div>${panelNotice(panel)}${panel.state === 'unavailable' ? '' : renderTrendData(panel.data, timezone, asOf, selectedDate, selection.track ?? 'all', history, selection)}</section>`
}

/* ---------- Executors ---------- */

function executorCard(executor: ExecutorSummary, timezone: string): string {
	const state =
		executor.credential_state === 'not-applicable'
			? executor.label === CLAIMED_TURNS_LABEL ? 'Imported history' : 'Managed workload identity'
			: `Credential ${executor.credential_state}`
	return `<article class="executor-card"><h3>${escapeHtml(executor.label)}</h3><dl><div><dt>Last activity</dt><dd>${formatTimestamp(executor.last_activity_at, timezone)}</dd></div><div><dt>Last synchronized</dt><dd>${formatTimestamp(executor.last_synchronized_at, timezone)}</dd></div><div><dt>Access</dt><dd><span class="credential credential-${executor.credential_state}">${escapeHtml(state)}</span></dd></div></dl></article>`
}

function renderExecutors(panel: DashboardReport['executors'], timezone: string): string {
	return `<section aria-labelledby="executors-title"><div class="section-heading"><div><p class="eyebrow">Operational context, not presence</p><h2 id="executors-title">Executors</h2></div></div><p class="guidance">Last activity is evidence, not an online/offline health signal. Last synchronized records when evidence reached Cukup.</p>${panelNotice(panel)}${panel.state === 'unavailable' ? '' : `<div class="executor-grid">${panel.data.map((executor) => executorCard(executor, timezone)).join('')}</div>`}</section>`
}

const liveLabels = { running: 'Running', 'awaiting-approval': 'Awaiting approval', unconfirmed: 'Unconfirmed', stopped: 'Not running' }

function liveBadge(state: LiveProject['state']) {
	return `<span class="live-state live-${state}">${liveLabels[state]}</span>`
}

function hasWorkMinimum(group: GroupReport) {
	return group.track === 'work' && group.limit === 'minimum'
}

function projectBars(report: DashboardReport, groups: GroupReport[]) {
	const today = zonedCivilDate(report.as_of, report.timezone)
	const projects = report.today_projects ?? (report.trend.state === 'ready' ? report.trend.data.days.find(day => day.date === today)?.projects : undefined)
	const minutes = new Map(projects?.map(p => [p.label, p.minutes]))
	const bars = new Map<string, string>()
	for (const group of groups) {
		const goal = group.limit === 'minimum'
		const range = group.limit === 'range'
		const target = range ? group.schedule.find(day => day.date === today)?.upper : group.today_limit
		if (!target || group.archived || (group.projects.length > 1 && !projects)) continue
		const kind = goal ? 'goal' : range ? 'range' : group.limit === 'soft' ? 'soft limit' : 'hard limit'
		const label = `${group.projects.length > 1 ? 'shared ' : ''}${kind}`
		const amount = range ? `${formatMinutes(group.today_limit!)}–${formatMinutes(target)}` : formatMinutes(target)
		for (const name of group.projects) {
			const worked = group.projects.length === 1 ? group.today : minutes.get(name) ?? 0
			const text = `${formatMinutes(worked)} / ${amount} · ${label}`
			const html = `<span class="project-progress">${text}<progress class="goal ${goal ? 'project-goal' : 'project-limit'}" aria-label="${escapeHtml(name)} today: ${text}" value="${Math.min(worked, target)}" max="${target}"></progress></span>`
			bars.set(name, html)
		}
	}
	return bars
}

function renderLive(report: DashboardReport, groups: GroupReport[], bars = projectBars(report, groups)) {
	const live = report.live!
	const byProject = new Map(live.map(p => [p.project, p]))
	const unassigned = byProject.get('Unassigned')?.state
	const uncertain = unassigned === 'running' || unassigned === 'awaiting-approval'
	const warnings: string[] = []
	const cards = groups.map((group, index) => {
		const projects = group.projects.map(name => {
			const project = byProject.get(name)
			return uncertain && project?.state === 'stopped' ? { ...project, state: 'unconfirmed' as const } : project
		})
		const state = liveStates.find(s => projects.some(p => (p?.state ?? 'unconfirmed') === s))
		if (!state) return { badge: '', warn: false }
		const left = (group.today_limit ?? 0) - group.today
		const warn = !group.archived && group.limit === 'minimum' && left > 0 && state === 'stopped'
		if (warn) warnings.push(`<div class="live-warning"><strong>${escapeHtml(group.name)} is not running.</strong> <span>${formatMinutes(left)} left to reach today’s minimum.</span> <a href="#live-group-${index}">View progress</a></div>`)
		const rows = projects.map((p, i) => `<li>${escapeHtml(group.projects[i]!)} · ${p ? `${liveLabels[p.state]} · ${formatTimestamp(p.observed_at, report.timezone)}` : 'No recent update'}</li>`).join('')
		return { warn, badge: `<details class="live-detail"><summary data-focus-key="live:${escapeHtml(group.name)}" aria-label="${escapeHtml(group.name)}: ${liveLabels[state]}">${liveBadge(state)}</summary><ul>${rows}</ul></details>` }
	})
	const priority = new Set(groups.filter(hasWorkMinimum).flatMap(group => group.projects))
	const first = live.find(p => p.state !== 'stopped' && priority.has(p.project))?.state
	const states = liveStates.filter(s => s !== 'stopped').sort((a, b) => Number(b === first) - Number(a === first))
	const lanes = states.map(state => {
		const matches = live.filter(p => p.state === state)
			.sort((a, b) => Number(priority.has(b.project)) - Number(priority.has(a.project)))
		if (!matches.length) return ''
		const rows = matches.map(p => {
			const index = groups.findIndex(group => group.projects.includes(p.project))
			const name = escapeHtml(p.project)
			const project = index < 0 ? name : `<a href="#live-group-${index}">${name}</a>`
			const seconds = Math.floor((Date.parse(report.as_of) - Date.parse(p.observed_at)) / 1000)
			const age = seconds < 60 ? `${seconds}s` : formatMinutes(Math.floor(seconds / 60))
			return `<li><strong>${project}</strong><time datetime="${escapeHtml(p.observed_at)}">${state === 'awaiting-approval' ? 'Asked' : 'Seen'} ${age} ago</time>${bars.get(p.project) ?? ''}</li>`
		}).join('')
		return `<div><h3>${liveBadge(state)} ${matches.length}</h3><ul>${rows}</ul>${state === 'unconfirmed' ? '<p class="guidance">No recent update. Work may still be running.</p>' : ''}</div>`
	}).join('')
	const note = uncertain ? '<p class="guidance">Some activity has no project. Minimum warnings are paused until Cukup can confirm which groups stopped.</p>' : ''
	const body = lanes ? `${note}<div class="live-lanes">${lanes}</div>` : '<p class="guidance">No running projects reported.</p>'
	return { cards, section: `<section class="live-panel" aria-labelledby="live-title"><div class="section-heading"><h2 id="live-title">Live now</h2><span>As of ${formatClock(report.as_of, report.timezone)} WIB</span></div>${warnings.join('')}${body}</section>` }
}

function renderGroups(report: DashboardReport, page: DashboardPage): string {
	const panel = report.groups
	if (!panel) return page === 'overview' && report.live ? renderLive(report, []).section : ''
	if (page === 'activity') return ''
	if (panel.state === 'unavailable') return panelNotice(panel)
	const track = report.track ?? 'all'
	const groups = panel.data.filter(group => {
		if (track !== 'all' && group.track !== track) return false
		if (!group.periods) return !group.archived || page === 'history' && track === 'all'
		if (page === 'history') return group.range || group.periods.some(p => p.start <= group.end_date && (!p.end || p.end >= group.start_date))
		return page === 'schedule' ? group.schedule.length : group.today_limit !== undefined
	})
	if (page === 'overview') groups.sort((a, b) => Number(hasWorkMinimum(b)) - Number(hasWorkMinimum(a)))
	const bars = page === 'overview' && panel.state === 'ready' ? projectBars(report, groups) : undefined
	const heading = page === 'schedule' ? 'Group schedules' : 'Project groups'
	const live = page === 'overview' && panel.state === 'ready' && report.live ? renderLive(report, groups, bars) : undefined
	const row = (label: string, value: string) => `<div><dt>${label}</dt><dd>${value}</dd></div>`
	const cards = groups.map((group, index) => {
		const kind = group.archived ? 'Archived' : group.limit === 'minimum' ? 'Minimum' : group.limit === 'range' ? 'Target range' : group.limit === 'hard' ? 'Hard limit' : group.limit === 'soft' ? 'Soft limit' : 'No limit'
		function usage(label: string, minutes: number, limit?: number): string {
			if (limit === undefined) return row(label, formatMinutes(minutes))
			if (group.limit === 'minimum') {
				if (!limit) return row(label, `${formatMinutes(minutes)} · Off`)
				const amount = `${formatMinutes(minutes)} of ${formatMinutes(limit)}`
				const state = minutes >= limit ? '<strong><span aria-hidden="true">✓</span> Target met</strong>' : `${formatMinutes(limit - minutes)} to go`
				const progress = `<progress class="goal project-goal" aria-label="${escapeHtml(`${group.name} · ${label}: ${amount}`)}" value="${Math.min(minutes, limit)}" max="${limit}"></progress>`
				return `<div><dt>${label}</dt><dd>${amount} · ${state}</dd><dd class="group-meter">${progress}</dd></div>`
			}
			if (group.limit === 'range') {
				const maximum = label === 'Today'
					? group.schedule.find(d => d.date === zonedCivilDate(report.as_of, report.timezone))?.upper
					: group.schedule.reduce((n, d) => n + (d.upper ?? d.minutes), 0)
				if (maximum === undefined) return row(label, formatMinutes(minutes))
				if (!maximum) return row(label, `${formatMinutes(minutes)} · Off`)
				const target = limit === maximum ? `Target ${formatMinutes(limit)}` : `Target ${formatMinutes(limit)} to ${formatMinutes(maximum)}`
				const state = minutes < limit ? `${formatMinutes(limit - minutes)} to go`
					: minutes > maximum ? `<strong class="group-warning">${formatMinutes(minutes - maximum)} above target</strong>`
					: `<strong><span aria-hidden="true">✓</span> ${limit === maximum ? 'Target met' : 'In range'}</strong>`
				const meter = timeMeter(minutes, limit, `${group.name} · ${label}`, target, maximum, `range-${index}-${label === 'Today' ? 'day' : 'week'}`)
				return `<div><dt>${label}</dt><dd>${formatMinutes(minutes)} · ${target}<span class="group-range">${state}</span></dd><dd class="group-meter target-range color-${group.color ?? 'sky'}">${meter}</dd></div>`
			}
			const allowance = limit === 0 ? 'Off' : `Limit ${formatMinutes(limit)}`
			const text = `${formatMinutes(minutes)} · ${allowance}`
			const hard = group.limit === 'hard'
			const tone = minutes <= limit ? 'complete' : hard ? 'over' : 'under'
			const meter = timeMeter(minutes, limit, `${group.name} · ${label}`, allowance)
			let notice = ''
			if (minutes > limit) {
				const excess = formatMinutes(minutes - limit)
				notice = hard
					? `<strong class="group-warning">Warning: ${excess} over the limit</strong>`
					: `<span class="group-reminder">Reminder: ${excess} over the limit</span>`
			}
			return `<div class="status-${tone}"><dt>${label}</dt><dd>${text}${notice}</dd>${meter ? `<dd class="group-meter">${meter}</dd>` : ''}</div>`
		}
		const projects = group.projects.length > 1 && bars?.has(group.projects[0]!)
			? group.projects.map(name => `<span class="project-row"><strong>${escapeHtml(name)}</strong>${bars.get(name)}</span>`).join('')
			: group.projects.length ? escapeHtml(group.projects.join(', ')) : 'No projects assigned yet'
		const showRows = group.projects.length > 0 || page === 'schedule' || (page === 'overview' && group.limit)
		const rows = !showRows ? ''
			: page === 'history' ? row(`${escapeHtml(group.start_date)}<span class="group-range">to ${escapeHtml(group.end_date)}</span>`, formatMinutes(group.range))
			: page === 'schedule' ? group.schedule.map(day => row(formatCivilDay(day.date), day.minutes || day.upper ? formatMinutes(day.minutes) + (day.upper ? ` to ${formatMinutes(day.upper)}` : '') : day.state ?? 'Off')).join('')
			: usage('Today', group.today, group.today_limit) + usage('This week', group.week, group.week_limit)
		const activity = live?.cards[index]
		const title = `<h3><span aria-hidden="true" class="group-dot color-${group.color ?? 'sky'}"></span>${escapeHtml(group.name)} · ${kind}</h3>`
		const header = activity ? `<div class="live-heading">${title}${activity.badge}</div>` : title
		return `<article class="executor-card${activity?.warn ? ' live-below' : ''}"${activity ? ` id="live-group-${index}"` : ''}>${header}<dl>${row(group.track === 'work' ? 'Work' : 'Play', projects)}${rows}</dl></article>`
	}).join('')
	const note = page === 'history' ? 'Each group counts its own time. Overlaps count once in the combined chart.'
		: page === 'schedule' ? 'This week in Jakarta. Each group has its own days off.'
		: 'Each group counts overlapping time once. Time continues to count after a warning or reminder.'
	const edit = report.read_only ? '' : '<a class="button" href="/app/groups">Edit groups</a>'
	return `${live?.section ?? ''}<section aria-labelledby="groups-title"><div class="section-heading"><h2 id="groups-title">${heading}</h2>${edit}</div>${panelNotice(panel)}<p class="guidance">${note}</p>${cards ? `<div class="executor-grid">${cards}</div>` : '<p>No active groups in this track.</p>'}</section>`
}

/* ---------- Document ---------- */

export function renderDashboardContent(
	report: DashboardReport,
	selection: DashboardSelection,
	refreshing = false,
	filtersDisabled = false,
	navigation: DashboardNavigation = { page: 'overview', history: { view: 'calendar' } },
): string {
	const { page } = navigation
	const history = { ...navigation.history, refs: report.filter_refs }
	const visiblePanels: Panel<unknown>[] = page === 'overview' ? [report.overall, report.upcoming_time_off]
		: page === 'history' ? [report.trend]
			: page === 'activity' ? [report.timeline, report.executors] : [report.upcoming_time_off]
	if (report.groups && page !== 'activity') visiblePanels.push(report.groups)
	const partial = visiblePanels.some((panel) => panel.state !== 'ready')
	const selectedDate = effectiveTimelineDate(report, selection)
	const track = selection.track ?? 'all'
	let content: string
	if ((page !== 'schedule' || report.groups) && track !== (report.track ?? 'all')) {
		content = `<div class="panel-notice" role="status" aria-busy="${refreshing}">${refreshing ? 'Loading selected track…' : 'Selected track could not be loaded. <button type="button" class="button" data-action="refresh" data-focus-key="retry-track">Retry</button>'}</div>`
	} else if (page === 'overview') {
		const unavailable = report.live === null ? '<section class="live-panel"><h2>Live now</h2><p role="status">Live status unavailable. Check again after the next refresh.</p></section>' : ''
		content = `${renderOverall(report, track)}${unavailable}${renderGroups(report, page)}<div class="overview-actions"><a class="button" href="${escapeHtml(dashboardUrl('history', selection, history))}">Explore history</a><a class="button" href="${escapeHtml(dashboardUrl('activity', selection, history))}">Inspect activity</a></div>${report.groups ? '' : renderNextTimeOff(report, selection, history)}`
	} else if (page === 'history') {
		const trend = report.trend.state !== 'unavailable' && report.trend.data
		const groups = report.groups && report.groups.state !== 'unavailable' && report.groups.data
		const dated = groups && groups.some(g => g.periods)
		content = ''
		if (dated && trend && groups && trend.days[0]?.allocation) {
			content = `<section><div class="section-heading"><h2 id="retro-title">Time by group</h2>${renderRange(selection)}</div>${panelNotice(report.trend)}${retrospective(trend, groups, selection, history, zonedCivilDate(report.as_of, report.timezone))}</section>`
		}
		const focused = groups && trend && dated ? trend.days[0]?.allocation?.find(row => row.name === groups[Number(history.group)]?.name)?.name : undefined
		if (!focused) content += renderGroups(report, page)
		if (!dated || !trend) {
			content += renderTrend(report.trend, selection, report.timezone, report.as_of, selectedDate, history)
		} else if (!focused || (trend.first_project_date && trend.end_date >= trend.first_project_date)) {
			const scope = focused ? escapeHtml(focused) : track === 'all' ? 'All activity' : track === 'work' ? 'Work' : 'Play'
			content += `<section><h2 id="trend-title">${scope} · daily activity</h2>${renderHeatmap(trend.days, report.timezone, selectedDate, track, selection, history, focused)}</section>`
		}
	} else if (page === 'activity') {
		content = `${renderActivityDate(report, selection, history)}${renderFilters(report, selection, refreshing, filtersDisabled)}${renderTimeline(report)}${renderExecutors(report.executors, report.timezone)}`
	} else {
		const calendar = renderTimeOff(report, navigation.calendar ?? {})
		const shortcut = report.groups && calendar ? '<a href="#time-off">Jump to days off</a>' : ''
		content = shortcut + renderGroups(report, page) + calendar
	}
	const links = (Object.keys(dashboardPages) as DashboardPage[]).map((key) => `<a href="${escapeHtml(dashboardUrl(key, selection, history))}" data-focus-key="page:${key}"${page === key ? ' aria-current="page"' : ''}>${dashboardPages[key].label}</a>`).join('')
	return `<a class="skip-link" href="#main-content">Skip to content</a><header class="masthead"><div><p class="eyebrow">Personal dashboard</p><div class="wordmark"><span class="wordmark-name">Cukup</span><span class="wordmark-tag">${escapeHtml(report.timezone)}</span></div></div><div class="freshness ${partial ? 'freshness-partial' : ''}"><span class="freshness-mark" aria-hidden="true"></span><span>${partial ? '<strong>Partial report.</strong> ' : ''}Authoritative as of <time datetime="${escapeHtml(report.as_of)}">${formatTimestamp(report.as_of, report.timezone)}</time></span><span class="sr-only" role="status" aria-live="polite">${refreshing ? 'Refreshing dashboard' : partial ? 'Dashboard has stale or unavailable panels' : 'Dashboard up to date'}</span></div></header><div class="app-toolbar"><nav class="app-navigation" aria-label="Primary">${links}</nav>${renderTrackSelector(track)}</div><main id="main-content" tabindex="-1"><div class="page-intro"><h1>${dashboardPages[page].label}</h1><p class="guidance">${dashboardPages[page].description}</p></div>${content}</main><footer class="page-footer"><p>Cukup reports Working Time, never prompts or content. Work and Play can overlap; their totals must not be added.</p></footer>`
}

export function renderDashboardDocument(
	report: DashboardReport,
	selection: DashboardSelection,
	nonce?: string,
	navigation: DashboardNavigation = { page: 'overview', history: { view: 'calendar' } },
): string {
	const serialized = JSON.stringify({ report, selection, navigation }).replaceAll('<', '\\u003c')
	const nonceAttribute = nonce ? ` nonce="${escapeHtml(nonce)}"` : ''
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${dashboardPages[navigation.page].label} · Cukup</title><link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/dashboard.css"></head><body><form class="session-actions" method="post" action="/logout"><a href="/app/phone">Phone access</a><button type="submit">Sign out</button></form><div id="dashboard-app">${renderDashboardContent(report, selection, false, false, navigation)}</div><script id="dashboard-data" type="application/json"${nonceAttribute}>${serialized}</script><script type="module" src="/assets/dashboard.js"></script></body></html>`
}
