import { maxFilterValues, sameIsoWeek, type DashboardReport, type DashboardSelection } from './report.ts'

export const dashboardPages = {
	overview: { path: '/app', label: 'Overview', description: 'Today and this week, at a glance.' },
	history: { path: '/app/history', label: 'History', description: 'Daily activity over time.' },
	activity: { path: '/app/activity', label: 'Activity', description: 'Inspect a day and the activity behind its total.' },
	schedule: { path: '/app/schedule', label: 'Schedule', description: 'Review workdays and days off.' },
} as const

export type DashboardPage = keyof typeof dashboardPages
export type HistorySelection = {
	refs?: DashboardReport['filter_refs']
	view: 'calendar' | 'comparison' | 'progress'
	week?: string
	group?: string
	step?: 'day' | 'week' | 'month'
	percent?: boolean
	scheduled?: boolean
}
export type CalendarSelection = { date?: string; group?: string }
export type DashboardNavigation = { page: DashboardPage; history: HistorySelection; calendar?: CalendarSelection }

export function navigationFromUrl(url: URL): DashboardNavigation | undefined {
	const page = (Object.keys(dashboardPages) as DashboardPage[]).find((page) => dashboardPages[page].path === url.pathname)
	if (!page) return undefined
	const view = url.searchParams.get('view')
	const week = url.searchParams.get('week')
	const group = url.searchParams.get('group')
	const step = url.searchParams.get('step')
	return {
		page,
		history: {
			...(group && /^\d+$/.test(group) && { group }),
			...(step === 'day' || step === 'week' || step === 'month' ? { step } : {}),
			...(url.searchParams.has('percent') && { percent: true }),
			...(url.searchParams.has('scheduled') && { scheduled: true }),
			view: view === 'comparison' || view === 'progress' ? view : 'calendar',
			...(week && /^\d{4}-\d{2}-\d{2}$/.test(week) && Number.isFinite(Date.parse(`${week}T00:00:00Z`)) ? { week } : {}),
		},
	}
}

/** The server validates these untrusted query values with parseDashboardSelection. */
export function selectionFromUrl(url: URL, defaults: DashboardSelection): unknown {
	const params = url.searchParams
	const range = params.get('range')
	return {
		...defaults,
		...(params.has('track') ? { track: params.get('track') } : {}),
		...(params.has('date') ? { timeline_date: params.get('date') } : {}),
		projects: params.has('project') ? params.getAll('project') : defaults.projects,
		executors: params.has('executor') ? params.getAll('executor') : defaults.executors,
		range: range === null ? defaults.range : range === 'custom'
			? { preset: 'custom', start_date: params.get('start'), end_date: params.get('end') }
			: { preset: Number(range) },
	}
}

export function dashboardUrl(page: DashboardPage, selection: DashboardSelection, history: HistorySelection = { view: 'calendar' }): string {
	const params = new URLSearchParams()
	if (selection.track !== undefined) params.set('track', selection.track)
	params.set('range', String(selection.range.preset))
	if (selection.range.preset === 'custom') {
		params.set('start', selection.range.start_date)
		params.set('end', selection.range.end_date)
	}
	if (selection.timeline_date !== undefined) params.set('date', selection.timeline_date)
	for (const kind of ['project', 'executor'] as const) {
		for (const label of selection[`${kind}s`]) {
			const refs = history.refs?.[kind]
			if (refs && Object.hasOwn(refs, label)) params.append(`${kind}_ref`, refs[label]!)
		}
	}
	if (history.view !== 'calendar') params.set('view', history.view)
	if (history.week !== undefined) params.set('week', history.week)
	if (history.group) params.set('group', history.group)
	if (history.step) params.set('step', history.step)
	if (history.percent) params.set('percent', '1')
	if (history.scheduled) params.set('scheduled', '1')
	return `${dashboardPages[page].path}?${params}`
}

export function groupDayLink(selection: DashboardSelection, date: string, projects: string[], history: HistorySelection) {
	if (projects.length > maxFilterValues) return { note: ` · Activity accepts up to ${maxFilterValues} projects. Select fewer projects in Activity.` }
	if (!projects.length) return { note: '' }
	return { note: '', url: dashboardUrl('activity', { ...selection, timeline_date: date, projects, executors: [] }, history) }
}

export function activityUrl(selection: DashboardSelection, date: string, currentDate: string, history: HistorySelection): string {
	return dashboardUrl('activity', {
		...selection,
		timeline_date: date,
		...(!sameIsoWeek(currentDate, date) ? { projects: [], executors: [] } : {}),
	}, history)
}
