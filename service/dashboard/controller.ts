import {
	effectiveTimelineDate,
	maxFilterValues,
	reportTimelineDate,
	sameIsoWeek,
	type DashboardReport,
	type DashboardSelection,
	type DashboardTransport,
	type Panel,
	type Track,
} from './report.ts'

export interface DashboardView {
	render(
		report: DashboardReport,
		selection: DashboardSelection,
		refreshing: boolean,
		filtersDisabled: boolean,
	): void
	announce(message: string): void
}

export interface DashboardClock {
	now(): number
	setTimeout(callback: () => void, delayMs: number): unknown
	clearTimeout(handle: unknown): void
}

export interface DashboardVisibility {
	isVisible(): boolean
	subscribe(callback: () => void): () => void
}

const pollingIntervalMs = 30_000

function stalePanel<T>(panel: Panel<T>, lastSuccessfulAt: string): Panel<T> {
	if (panel.state === 'unavailable') return panel
	return {
		state: 'stale',
		data: panel.data,
		last_successful_at: panel.state === 'stale' ? panel.last_successful_at : lastSuccessfulAt,
		message: 'Refresh failed. Showing the last successful values.',
	}
}

export function preserveReportAsStale(report: DashboardReport): DashboardReport {
	return {
		...report,
		live: report.live === undefined ? undefined : null,
		...(report.groups && { groups: stalePanel(report.groups, report.as_of) }),
		overall: stalePanel(report.overall, report.as_of),
		...(report.next_work_day_off && { next_work_day_off: stalePanel(report.next_work_day_off, report.as_of) }),
		upcoming_time_off: stalePanel(report.upcoming_time_off, report.as_of),
		timeline: stalePanel(report.timeline, report.as_of),
		trend: stalePanel(report.trend, report.as_of),
		executors: stalePanel(report.executors, report.as_of),
	}
}

export class DashboardController {
	private report: DashboardReport
	private selection: DashboardSelection
	private loadedSelection: DashboardSelection | undefined
	private nextPollAt: number
	private timer: unknown | undefined
	private refreshing = false
	private refreshQueued = false
	private filtersBlocked = false
	private unsubscribeVisibility: (() => void) | undefined

	constructor(
		report: DashboardReport,
		selection: DashboardSelection,
		private readonly transport: DashboardTransport,
		private readonly view: DashboardView,
		private readonly visibility: DashboardVisibility,
		private readonly clock: DashboardClock,
	) {
		this.report = report
		this.selection = structuredClone(selection)
		this.loadedSelection = this.selection
		this.nextPollAt = this.clock.now() + pollingIntervalMs
	}

	canReuseReport(): boolean {
		return !this.refreshing && this.loadedSelection === this.selection && this.clock.now() < this.nextPollAt
	}

	start(): void {
		if (this.unsubscribeVisibility) return
		this.unsubscribeVisibility = this.visibility.subscribe(() => this.visibilityChanged())
		this.schedulePoll()
	}

	stop(): void {
		this.clearPoll()
		this.unsubscribeVisibility?.()
		this.unsubscribeVisibility = undefined
	}

	async refresh(): Promise<void> {
		if (this.refreshing) {
			this.refreshQueued = true
			this.view.render(this.report, this.selection, true, this.filtersBlocked)
			return
		}
		this.clearPoll()
		this.refreshing = true
		this.view.render(this.report, this.selection, true, this.filtersBlocked)
		const requested = structuredClone(this.selection)
		try {
			const report = await this.transport.load(requested)
			if (!sameSelection(requested, this.selection)) {
				this.refreshQueued = true
				return
			}
			if (
				requested.timeline_date === undefined &&
				!sameIsoWeek(reportTimelineDate(this.report), reportTimelineDate(report)) &&
				(requested.projects.length > 0 || requested.executors.length > 0)
			) {
				this.selection = { ...this.selection, projects: [], executors: [] }
				this.filtersBlocked = true
				this.refreshQueued = true
				return
			}
			this.report = report
			this.loadedSelection = this.selection
			this.filtersBlocked = false
			this.view.announce('Dashboard updated')
		} catch {
			if (!sameSelection(requested, this.selection)) {
				this.refreshQueued = true
				return
			}
			this.loadedSelection = undefined
			this.report = preserveReportAsStale(this.report)
			this.view.announce((this.report.track ?? 'all') === (this.selection.track ?? 'all')
				? 'Dashboard refresh failed; last successful values remain visible'
				: 'Selected track could not be loaded. Retry or select another track.')
		} finally {
			this.refreshing = false
			this.nextPollAt = this.clock.now() + pollingIntervalMs
			this.view.render(this.report, this.selection, false, this.filtersBlocked)
			if (this.refreshQueued) {
				this.refreshQueued = false
				await this.refresh()
			} else {
				this.schedulePoll()
			}
		}
	}

	async setFilter(kind: 'projects' | 'executors', value: string | string[], checked: boolean): Promise<void> {
		const changes = Array.isArray(value) ? value : [value]
		const values = new Set(this.selection[kind])
		const available = kind === 'projects' ? this.report.available_projects : this.report.available_executors
		const optionsAreCurrent = sameIsoWeek(
			effectiveTimelineDate(this.report, this.selection),
			reportTimelineDate(this.report),
		)
		if (checked && (this.filtersBlocked || !optionsAreCurrent || changes.some(item => !available.includes(item)))) return
		for (const item of changes) {
			if (checked) values.add(item)
			else values.delete(item)
		}
		if (values.size > maxFilterValues) {
			this.view.render(this.report, this.selection, this.refreshing, this.filtersBlocked)
			this.view.announce(`Select no more than ${maxFilterValues} ${kind}.`)
			return
		}
		this.selection = { ...this.selection, [kind]: [...values] }
		await this.refresh()
	}

	async setTrack(track: Track): Promise<void> {
		if (track === (this.selection.track ?? 'all')) return
		this.selection = { ...this.selection, track, projects: [], executors: [] }
		this.filtersBlocked = true
		await this.refresh()
	}

	async setPresetRange(preset: 7 | 30 | 90): Promise<void> {
		this.selection = { ...this.selection, range: { preset } }
		await this.refresh()
	}

	async setTimelineDate(date: string): Promise<void> {
		const changingWeek = !sameIsoWeek(effectiveTimelineDate(this.report, this.selection), date)
		this.filtersBlocked = false
		this.selection = {
			...this.selection,
			...(changingWeek ? { projects: [], executors: [] } : {}),
			timeline_date: date,
		}
		await this.refresh()
	}

	showCustomRange(): void {
		const trend = this.report.trend
		const dates = trend.state === 'unavailable' ? { start_date: '', end_date: '' } : trend.data
		this.selection = {
			...this.selection,
			range: { preset: 'custom', start_date: dates.start_date, end_date: dates.end_date },
		}
		this.view.render(this.report, this.selection, false, this.filtersBlocked)
	}

	async applyCustomRange(startDate: string, endDate: string): Promise<void> {
		const durationDays = (Date.parse(`${endDate}T00:00:00Z`) - Date.parse(`${startDate}T00:00:00Z`)) / 86_400_000
		if (!startDate || !endDate || startDate > endDate || !Number.isFinite(durationDays) || durationDays > 365) {
			this.view.announce('Choose a valid custom date range of no more than 366 days')
			return
		}
		this.selection = {
			...this.selection,
			range: { preset: 'custom', start_date: startDate, end_date: endDate },
		}
		await this.refresh()
	}

	getSelection(): DashboardSelection {
		return structuredClone(this.selection)
	}

	private visibilityChanged(): void {
		if (this.visibility.isVisible()) this.schedulePoll()
		else this.clearPoll()
	}

	private schedulePoll(): void {
		if (this.timer !== undefined || this.refreshing || !this.visibility.isVisible()) return
		const remaining = this.nextPollAt - this.clock.now()
		if (remaining <= 0) {
			void this.refresh()
			return
		}
		this.timer = this.clock.setTimeout(() => {
			this.timer = undefined
			void this.refresh()
		}, remaining)
	}

	private clearPoll(): void {
		if (this.timer === undefined) return
		this.clock.clearTimeout(this.timer)
		this.timer = undefined
	}
}

function sameSelection(left: DashboardSelection, right: DashboardSelection): boolean {
	return JSON.stringify(left) === JSON.stringify(right)
}
