import { DashboardController, type DashboardView } from './controller.ts'
import { renderDashboardContent } from './render.ts'
import { dashboardPages, dashboardUrl, navigationFromUrl, type DashboardNavigation, type HistorySelection } from './navigation.ts'
import type { DashboardReport, DashboardSelection, DashboardTransport } from './report.ts'

type InitialData = { report: DashboardReport; selection: DashboardSelection; navigation: DashboardNavigation }

export class HttpDashboardTransport implements DashboardTransport {
	constructor(private readonly endpoint = '/dashboard/report') {}

	async load(selection: DashboardSelection): Promise<DashboardReport> {
		const response = await fetch(this.endpoint, {
			method: 'POST',
			credentials: 'same-origin',
			headers: { 'content-type': 'application/json', accept: 'application/json' },
			body: JSON.stringify(selection),
		})
		if (response.status === 401) {
			document.body.replaceChildren()
			window.location.replace('/')
		}
		if (!response.ok) throw new Error('Dashboard report request failed')
		return (await response.json()) as DashboardReport
	}
}

class DomDashboardView implements DashboardView {
	private readonly announcements: HTMLElement
	private lastFocused: string | undefined
	private navigation: DashboardNavigation
	private lastRender: Parameters<DashboardView['render']>

	constructor(private readonly root: HTMLElement, initial: InitialData) {
		this.navigation = initial.navigation
		this.navigation.history.refs = initial.report.filter_refs
		this.lastRender = [initial.report, initial.selection, false, false]
		this.announcements = document.createElement('div')
		this.announcements.className = 'sr-only'
		this.announcements.setAttribute('role', 'status')
		this.announcements.setAttribute('aria-live', 'polite')
		document.body.append(this.announcements)
	}

	render(
		report: DashboardReport,
		selection: DashboardSelection,
		refreshing: boolean,
		filtersDisabled: boolean,
	): void {
		if (report.track !== this.lastRender[0].track) delete this.navigation.calendar
		this.lastRender = [report, selection, refreshing, filtersDisabled]
		this.navigation.history.refs = report.filter_refs
		if (document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement)) {
			this.lastFocused = document.activeElement.dataset.focusKey
		}
		window.history.replaceState(null, '', dashboardUrl(this.navigation.page, selection, this.navigation.history))
		const expanded = new Set([...this.root.querySelectorAll<HTMLElement>('.live-detail[open] summary')].map(el => el.dataset.focusKey))
		this.root.innerHTML = renderDashboardContent(report, selection, refreshing, filtersDisabled, this.navigation)
		for (const detail of this.root.querySelectorAll<HTMLDetailsElement>('.live-detail')) {
			detail.open = expanded.has(detail.querySelector('summary')?.dataset.focusKey)
		}
		if (this.lastFocused && (!refreshing || this.lastFocused.startsWith('track:') || this.lastFocused.startsWith('time-off:'))) {
			for (const element of this.root.querySelectorAll<HTMLElement>('[data-focus-key]')) {
				if (element.dataset.focusKey === this.lastFocused) {
					element.focus()
					break
				}
			}
		}
	}

	showPage(url: URL, push: boolean): boolean {
		const next = navigationFromUrl(url)
		const [, selection] = this.lastRender
		if (!next || url.origin !== location.origin) return false
		next.history.refs = this.lastRender[0].filter_refs
		// A day link or an older history entry can require different report data.
		const target = url.pathname + url.search
		if (target !== dashboardUrl(next.page, selection, next.history)) return false
		if (push) {
			if (next.page === this.navigation.page) return false
			// Direct loads can omit default query parameters. Normalize before Back.
			history.replaceState(null, '', dashboardUrl(this.navigation.page, selection, this.navigation.history))
			history.pushState(null, '', target)
		}
		next.calendar = this.navigation.calendar
		this.navigation = next
		document.title = document.title.replace(/^[^·]+/, `${dashboardPages[next.page].label} `)
		this.lastFocused = undefined
		this.root.innerHTML = renderDashboardContent(...this.lastRender, next)
		this.root.querySelector<HTMLElement>('main')?.focus({ preventScroll: true })
		if (push) window.scrollTo(0, 0)
		return true
	}

	showCalendar({ calendarGroup, calendarDate }: DOMStringMap): void {
		const calendar = this.navigation.calendar ??= {}
		if (calendarGroup !== undefined) calendar.group = calendarGroup
		if (calendarDate) calendar.date = calendarDate
		this.render(...this.lastRender)
		this.announce(this.root.querySelector('.calendar-detail')?.textContent ?? '')
	}

	showHistory(view: HistorySelection['view'], week = this.navigation.history.week): void {
		this.navigation.history = { ...this.navigation.history, view, week }
		this.render(...this.lastRender)
		this.announce(`${this.root.querySelector('#trend-title')?.textContent ?? 'History'} shown${week ? `, week of ${week}` : ''}.`)
	}

	announce(message: string): void {
		this.announcements.textContent = ''
		requestAnimationFrame(() => {
			this.announcements.textContent = message
		})
	}
}

export function startDashboard(
	root: HTMLElement,
	initial: InitialData,
	transport: DashboardTransport = new HttpDashboardTransport(),
): DashboardController {
	const view = new DomDashboardView(root, initial)
	const controller = new DashboardController(
		initial.report,
		initial.selection,
		transport,
		view,
		{
			isVisible: () => document.visibilityState === 'visible',
			subscribe(callback) {
				document.addEventListener('visibilitychange', callback)
				return () => document.removeEventListener('visibilitychange', callback)
			},
		},
		{
			now: Date.now,
			setTimeout: (callback, delay) => window.setTimeout(callback, delay),
			clearTimeout: (handle) => window.clearTimeout(handle as number),
		},
	)

	root.addEventListener('change', (event) => {
		const input = event.target
		if (!(input instanceof HTMLInputElement)) return
		if (input.name === 'history_view' && (input.value === 'calendar' || input.value === 'comparison' || input.value === 'progress')) {
			view.showHistory(input.value)
			return
		}
		if (input.name === 'track' && (input.value === 'work' || input.value === 'play' || input.value === 'all')) {
			void controller.setTrack(input.value)
			return
		}
		if (input.type !== 'checkbox') return
		if (input.name === 'projects' || input.name === 'executors') {
			void controller.setFilter(input.name, input.value, input.checked)
		}
	})

	const logout = document.querySelector('form[action="/logout"]')
	if (logout) {
		if ('BroadcastChannel' in window) {
			const channel = new BroadcastChannel('cukup-session')
			logout.addEventListener('submit', () => {
				// Wait for the logout response to clear the cookie before other tabs reload.
				window.addEventListener('pagehide', () => channel.postMessage('logout'), { once: true })
			})
			channel.onmessage = () => {
				document.body.replaceChildren()
				location.replace('/')
			}
		}
		window.addEventListener('pagehide', (event) => {
			if (event.persisted) document.body.replaceChildren()
		})
		window.addEventListener('pageshow', (event) => {
			if (event.persisted) location.reload()
		})
	}
	window.addEventListener('popstate', () => {
		if (location.hash) return
		if (!controller.canReuseReport() || !view.showPage(new URL(location.href), false)) location.reload()
	})
	root.addEventListener('click', (event) => {
		const link = event.target instanceof Element ? event.target.closest('a') : null
		if (link instanceof HTMLAnchorElement) {
			if (!link.hasAttribute('href') || link.target || link.hash || link.hasAttribute('download') || event.defaultPrevented) return
			if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
			if (controller.canReuseReport() && view.showPage(new URL(link.href), true)) event.preventDefault()
			return
		}
		const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('button') : null
		if (!button) return
		if (button.dataset.calendarDate || button.dataset.calendarGroup !== undefined) view.showCalendar(button.dataset)
		if (button.dataset.groupProjects) {
			void controller.setFilter('projects', JSON.parse(button.dataset.groupProjects), button.ariaPressed !== 'true')
		}
		if (button.dataset.historyWeek) view.showHistory('comparison', button.dataset.historyWeek)
		if (button.dataset.action === 'refresh') void controller.refresh()
		if (button.dataset.action === 'apply-range') {
			const start = root.querySelector<HTMLInputElement>('input[name="start_date"]')?.value ?? ''
			const end = root.querySelector<HTMLInputElement>('input[name="end_date"]')?.value ?? ''
			void controller.applyCustomRange(start, end)
		}
		if (button.dataset.range === 'custom') controller.showCustomRange()
		if (button.dataset.range === '7' || button.dataset.range === '30' || button.dataset.range === '90') {
			void controller.setPresetRange(Number(button.dataset.range) as 7 | 30 | 90)
		}
	})

	controller.start()
	return controller
}

if (typeof document !== 'undefined') {
	const track = document.querySelector<HTMLSelectElement>('.group-editor select[name=track]')
	const policy = document.querySelector<HTMLSelectElement>('.group-editor select[name=limit]')
	if (track && policy) {
		const updatePolicies = () => {
			const play = track.value === 'play'
			for (const option of policy.querySelectorAll<HTMLOptionElement>('option[value=minimum], option[value=range]')) {
				option.hidden = option.disabled = play
				if (play && option.selected) policy.value = ''
			}
			policy.closest('form')!.querySelector('details')!.hidden = play
		}
		track.addEventListener('change', updatePolicies)
		updatePolicies()
	}
	const root = document.querySelector<HTMLElement>('#dashboard-app')
	const data = document.querySelector<HTMLScriptElement>('#dashboard-data')
	if (root && data?.textContent) startDashboard(root, JSON.parse(data.textContent) as InitialData)
}
