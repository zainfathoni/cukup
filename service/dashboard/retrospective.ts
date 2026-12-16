import { defaultGroupColor } from '../group-colors.ts'
import { dashboardUrl, groupDayLink, type HistorySelection } from './navigation.ts'
import { isoWeekStart, type DashboardSelection, type GroupReport, type Trend } from './report.ts'
import { escapeHtml as esc, formatMinutes } from './render.ts'

const duration = (ms: number) => formatMinutes(Math.round(ms / 60_000))
const shortDate = (date: string) => date.slice(5)
type Parts = Map<string, { ms: number; shared: number }>

export function retrospective(trend: Trend, groups: GroupReport[], selection: DashboardSelection,
	history: HistorySelection, today: string) {
	const candidates = groups.filter(g => !selection.track || selection.track === 'all' || g.track === selection.track)
	const group = candidates.find(g => g === groups[Number(history.group)])
	const link = (label: string, change: Partial<HistorySelection>, current: boolean, range = selection.range) =>
		`<a ${current ? 'aria-current="true"' : ''} href="${esc(dashboardUrl('history', { ...selection, range }, { ...history, ...change }))}">${esc(label)}</a>`
	const filters = [link('All groups', { group: undefined, scheduled: false }, !group)]
	const periods: string[] = []
	for (const g of candidates) {
		const reference = String(groups.indexOf(g))
		if (g.range || g === group || (g.periods?.some(p => p.start <= trend.end_date && (!p.end || p.end >= trend.start_date)) ?? !g.archived)) {
			filters.push(link(g.name, { group: reference, scheduled: false }, g === group))
		}
		for (const p of g.periods ?? []) {
			const end = p.end && p.end < today ? p.end : today
			if (end < p.start || Date.parse(end) - Date.parse(p.start) > 365 * 86400000) continue
			periods.push(link(`${g.name} · ${p.start} to ${end}`, { group: reference, scheduled: false, step: undefined, percent: false },
				g === group && trend.start_date === p.start && trend.end_date === end, { preset: 'custom', start_date: p.start, end_date: end }))
		}
	}
	const navigation = `<nav aria-label="History groups">${filters.join('')}</nav>
		${periods.length ? `<details><summary>View a full commitment, including past groups</summary><nav>${periods.join('')}</nav></details>` : ''}`
	if (group && (!trend.first_project_date || trend.end_date < trend.first_project_date)) {
		return `<div class="retro">${navigation}<h3>${esc(group.name)} · Incomplete records</h3><p>No project labels are available for this period. Cukup cannot compare this group with its target.</p></div>`
	}
	const step = history.step ?? (trend.days.length <= 31 ? 'day' : trend.days.length <= 183 ? 'week' : 'month')
	const scheduled = group && history.scheduled
	const colors = new Map<string, string>()
	const days = trend.days.map(day => {
		const rows = day.allocation!.filter(row => !group || row.name === group.name)
		const parts: Parts = new Map()
		const policies = rows.flatMap(r => r.policy ? [r.policy] : [])
		let ms = 0, rest = 0, outside = 0
		for (const row of rows) {
			if (!row.policy) outside += group ? row.ms : row.share
			else if (!row.policy.minutes && !row.policy.upper) rest += row.ms
			if (!row.ms || scheduled && !row.policy?.minutes && !row.policy?.upper) continue
			ms += group ? row.ms : row.share
			if (group) {
				for (const [project, value] of Object.entries(row.projects)) {
					colors.set(project, defaultGroupColor(group.projects.indexOf(project)))
					parts.set(project, { ms: value, shared: 0 })
				}
				if (row.projectOverlap) parts.set('', { ms: row.projectOverlap, shared: row.projectOverlap })
			} else {
				const key = row.name ?? ''
				colors.set(key, row.color ?? 'neutral')
				parts.set(key, { ms: row.share, shared: row.sharedShare })
			}
		}
		return { date: day.date, parts, ms, rest, outside, policies, missing: day.missing_project }
	})
	function sum(items: typeof days) {
		const kinds = new Set<string>()
		const parts: Parts = new Map()
		let ms = 0, rest = 0, outside = 0, target = 0, upper = 0
		for (const d of items) {
			ms += d.ms
			rest += d.rest
			outside += d.outside
			for (const [key, value] of d.parts) {
				const part = parts.get(key) ?? { ms: 0, shared: 0 }
				part.ms += value.ms
				part.shared += value.shared
				parts.set(key, part)
			}
			for (const p of d.policies) {
				kinds.add(p.limit === 'minimum' ? 'Target' : p.limit === 'range' ? 'Range' : 'Limit')
				target += p.minutes
				upper += p.upper ?? p.minutes
			}
		}
		const kind = kinds.size === 1 ? [...kinds][0] : undefined
		const label = !kind ? kinds.size ? 'Mixed policies' : 'No commitment' : `${kind} ${formatMinutes(target)}${kind === 'Range' ? ` to ${formatMinutes(upper)}` : ''}`
		const shared = [...parts.values()].reduce((n, part) => n + part.shared, 0)
		return { ms, rest, outside, parts, target, upper, kind, label, shared, missing: items.some(d => d.missing), start: items[0]!.date, end: items.at(-1)!.date }
	}
	const total = sum(days)
	const keys = [...colors.keys()]
	if (group && total.shared) keys.splice(1, 0, '')
	const partLabel = (key: string) => group ? key ? `${key} only` : group.projects.length === 2 ? 'Both projects' : 'Multiple projects' : key || 'Ungrouped'
	const counted = (b: typeof total) => b.ms - (scheduled ? 0 : b.outside)
	function comparison(b: typeof total) {
		if (!group || !b.kind || !b.upper) return ''
		const value = counted(b)
		if (b.missing || !trend.first_project_date || b.start < trend.first_project_date) {
			if (b.kind === 'Target' && value >= b.target * 60000) {
				return ` · Labelled time alone meets the target${value > b.target * 60000 ? ` by ${duration(value - b.target * 60000)}` : ''}. Some records lack project labels.`
			}
			return ' · Incomplete records'
		}
		if (b.kind !== 'Target' && value > b.upper * 60000) return ` · ${duration(value - b.upper * 60000)} above limit`
		if (b.kind !== 'Limit' && value >= b.target * 60000) return value === b.target * 60000 || b.kind === 'Range' ? ' · Target met' : ` · ${duration(value - b.target * 60000)} above target`
		if (b.end >= today) return b.start > today ? ' · Upcoming' : ' · In progress'
		return b.kind === 'Limit' ? ' · Within limit' : ` · ${duration(b.target * 60000 - value)} below target`
	}
	const buckets = new Map<string, typeof days>()
	for (const d of days) {
		const key = step === 'day' ? d.date : step === 'week' ? isoWeekStart(d.date) : d.date.slice(0, 7)
		if (!buckets.has(key)) buckets.set(key, [])
		buckets.get(key)!.push(d)
	}
	const bars = [...buckets.values()].map(sum)
	const scale = Math.max(60, ...bars.map(b => Math.max(b.ms / 60000, b.kind ? b.upper : 0)))
	const chart = bars.map(b => {
		const height = (ms: number) => 150 * ms / (history.percent ? b.ms || 1 : scale * 60000)
		let y = 158
		const stack = keys.map(key => {
			const part = b.parts.get(key)
			if (!part) return ''
			const h = height(part.ms)
			y -= h
			return `<rect class="color-${colors.get(key) ?? 'neutral'}" x="6" y="${y}" width="32" height="${h}"/>` +
				(part.shared ? `<rect fill="url(#shared-time)" x="6" y="${y}" width="32" height="${height(part.shared)}"/>` : '')
		}).join('')
		const marks = !history.percent && b.kind ? [...new Set([b.target, b.upper])].map(t => `<path d="M0 ${158-height(t*60000)}h44"/>`).join('') : ''
		const range = b.start === b.end ? b.start : `${b.start} to ${b.end}`
		const { url, note } = step !== 'day'
			? { note: '', url: dashboardUrl('history', { ...selection, range: { preset: 'custom', start_date: b.start, end_date: b.end } }, { ...history, step: 'day' }) }
			: group ? groupDayLink(selection, b.start, [...b.parts.keys()].filter(Boolean), history)
			: { note: '', url: dashboardUrl('activity', { ...selection, timeline_date: b.start, projects: [], executors: [] }, history) }
		const desc = `${range}: ${duration(b.ms)} including ${duration(b.shared)} shared · ${b.label}${comparison(b)}${note}`
		const action = url ? `href="${esc(url)}"` : 'role="img"'
		return `<a ${action} aria-label="${esc(desc)}" title="${esc(desc)}"><svg viewBox="0 0 44 162" preserveAspectRatio="none" aria-hidden="true">${stack}${marks}</svg>${shortDate(b.start)}</a>`
	}).join('')
	const legend = keys.map(key => `<span><i class="group-dot ${group && !key ? 'shared-key' : `color-${colors.get(key)}`}"></i>${esc(partLabel(key))}${group ? ` · ${duration(total.parts.get(key)!.ms)}` : ''}</span>`).join('')
	const controls = (['day','week','month'] as const).map(s => link(s, { step: s }, step === s)).join('') +
		link('Hours', { percent: false }, !history.percent) + link('Share', { percent: true }, !!history.percent)
	const values = bars.map(b => `<tr><th>${b.start} to ${b.end}</th><td>${duration(b.ms)}</td><td>${b.label}${comparison(b)}</td>${keys.map(key => {
		const { ms, shared } = b.parts.get(key) ?? { ms: 0, shared: 0 }
		return `<td>${history.percent ? `${Math.round(100 * ms / (b.ms || 1))}%` : duration(ms)}${!group && shared ? ` (${duration(shared)} shared)` : ''}</td>`
	}).join('')}</tr>`).join('')
	const daily = days.map(d => {
		const day = sum([d])
		const label = group && d.policies[0]?.state !== 'Scheduled' ? d.policies[0]?.state ?? 'Outside commitment' : day.label + comparison(day)
		return `<tr><th>${d.date}</th><td>${duration(d.ms)}</td><td>${label}</td></tr>`
	}).join('')
	let cumulative = ''
	if (group && total.kind && days.length > 1) {
		const max = Math.max(total.upper, counted(total) / 60000, 1)
		let actual = 0, target = 0, upper = 0
		const lines = ['0,150','0,150','0,150']
		for (const [index,d] of days.entries()) {
			if (d.policies.length) actual += d.ms / 60000
			target += d.policies[0]?.minutes ?? 0
			upper += d.policies[0]?.upper ?? d.policies[0]?.minutes ?? 0
			for (const [i,value] of [actual,target,upper].entries()) {
				if (i || d.date <= today) lines[i] += ` ${600*(index+1)/days.length},${150-145*value/max}`
			}
		}
		cumulative = `<h3>Cumulative time</h3><p class="guidance">Solid: ${duration(counted(total))} within commitments. Dashed: ${total.label}. Scale: 0 to ${formatMinutes(Math.ceil(max))}.</p>
			<svg class="running-total" viewBox="0 0 600 154" preserveAspectRatio="none" role="img" aria-label="Cumulative ${duration(counted(total))} · ${total.label}">${lines.slice(0,total.kind === 'Range' ? 3 : 2).map((p,i) => `<polyline class="history-${i ? 'goal' : 'actual'}-line" points="${p}"/>`).join('')}</svg><div class="retro-axis"><span>${total.start}</span><span>${total.end}</span></div>`
	}
	return `<div class="retro">${navigation}
		<h3>${esc(group?.name ?? 'All groups')} · ${duration(total.ms)} recorded</h3>
		<p>${total.start} to ${total.end} · ${total.label}${comparison(total)}</p>
		${trend.first_project_date && total.start < trend.first_project_date ? `<p class="guidance">Project labels began ${trend.first_project_date}. Earlier records are incomplete.</p>` : ''}
		${group ? `<p class="guidance">${duration(total.rest)} on rest days or days off · ${duration(total.outside)} outside commitments.</p><nav>${link('All days', { scheduled: false }, !scheduled)}${link('Scheduled days only', { scheduled: true }, !!scheduled)}</nav>` : ''}
		<nav aria-label="Chart scale">${controls}</nav><div class="retro-key">${legend}${!group && total.shared ? `<span><i class="group-dot shared-key"></i>Overlap with other groups · ${duration(total.shared)} included</span>` : ''}</div>
		<svg width="0" height="0" aria-hidden="true"><defs><pattern id="shared-time" width="6" height="6" patternUnits="userSpaceOnUse"><path d="M-1 1L1 -1M0 6L6 0M5 7L7 5" stroke="white" stroke-width="2"/></pattern></defs></svg>
		<div class="retro-bars">${chart}</div><p class="guidance">${history.percent ? 'Each bar shows shares of recorded time.' : `Scale: 0 to ${formatMinutes(Math.ceil(scale))}. Marks show compatible schedules.`} Select a bar with activity for detail. ${group ? 'Overlap counts once. Only projects in this group affect the chart.' : 'For display only, the chart splits each shared minute equally among active groups in this view. This does not change group totals.'} Periods stop at the selected dates.</p>
		${cumulative}<details><summary>Chart values and daily schedule</summary><div class="table-scroll"><table><thead><tr><th>Period</th><th>Recorded</th><th>Schedule</th>${keys.map(key=>`<th>${esc(partLabel(key))}</th>`).join('')}</tr></thead><tbody>${values}</tbody></table><table><thead><tr><th>Date</th><th>Recorded</th><th>Schedule</th></tr></thead><tbody>${daily}</tbody></table></div></details>
		<p class="guidance">Working Time counts Amp turns and any applicable grace time. It does not measure attention. Missing project labels can leave gaps. Group totals include shared time and must not be added.</p></div>`
}
