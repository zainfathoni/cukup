import { describe, expect, test } from 'bun:test'
import { createDemoStore, DEMO_DATE, DEMO_HISTORY_START, DEMO_NOW, demoGroups, demoInitialSelection } from './demo-data.ts'
import { buildDemoFiles } from './build-demo.ts'
import { createDemoReports } from './demo-report.ts'
import { createDemoHandler, demoLinks } from './demo.ts'
import { linksFrom } from './filter-links.ts'
import { renderDashboardContent } from './render.ts'
import { buildDashboardReport } from './report-builder.ts'
import type { DashboardReport, DashboardSelection, Panel } from './report.ts'

function ready<T>(panel: Panel<T>): T {
	if (panel.state !== 'ready') throw new Error(`Expected ready panel, got ${panel.state}`)
	return panel.data
}

const handler = createDemoHandler({ css: '/* demo css */', javascript: '/* demo client */' })
function request(path: string, init?: RequestInit): Promise<Response> {
	return handler(new Request(`https://demo.example${path}`, init))
}
function report(selection: DashboardSelection): Promise<Response> {
	return request('/dashboard/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(selection) })
}

describe('public synthetic history', () => {
	test('is deterministic, isolated, complete, and made only of public invented labels', () => {
		const store = createDemoStore()
		const events = store.attributedEvents()
		expect(events).toEqual(createDemoStore().attributedEvents())
		expect(events.length).toBeGreaterThan(400)
		expect(new Set(events.map((event) => event.eventId)).size).toBe(events.length)
		expect(Math.max(...events.map((event) => event.receivedAtMs))).toBeLessThan(DEMO_NOW)
		expect([...new Set(events.map((event) => event.projectSlug))].sort()).toEqual(['atlas-notes', 'lantern-garden', 'moon-melody', 'paper-kite', 'pixel-orchard', 'sky-atlas'])
		expect([...new Set(events.map((event) => event.executorLabel))].sort()).toEqual(['cloud-otter', 'maple-laptop', 'pocket-fox'])
		for (const start of events.filter((event) => event.kind === 'agent.start')) {
			const end = events.find((event) => event.sessionId === start.sessionId && event.kind === 'agent.end')!
			expect(end.occurredAtMs).toBeGreaterThan(start.occurredAtMs)
		}
		events[0]!.projectSlug = 'mutated'
		expect(store.attributedEvents()[0]!.projectSlug).not.toBe('mutated')
		expect(store.events()[0]).not.toHaveProperty('executorLabel')
	})

	test('supplies 90 days, met/missed daily and weekly goals, half days, days off, and concurrency', () => {
		const store = createDemoStore()
		const selection: DashboardSelection = { ...demoInitialSelection(), range: { preset: 90 } }
		const groups = demoGroups(store)
		const data = buildDashboardReport(store, selection, DEMO_NOW, groups)
		const trend = ready(data.trend)
		expect(trend.start_date).toBe(DEMO_HISTORY_START)
		expect(trend.end_date).toBe(DEMO_DATE)
		expect(trend.days).toHaveLength(90)
		expect(trend.days.some((day) => day.period.target_minutes > 0 && day.period.status === 'UNDER')).toBe(true)
		expect(trend.days.some((day) => day.period.target_minutes > 0 && day.period.status !== 'UNDER')).toBe(true)
		expect(trend.days.some((day) => day.period.target_minutes === 240)).toBe(true)
		expect(trend.days.some((day) => day.period.target_minutes === 0 && day.period.worked_minutes === 0)).toBe(true)
		expect(ready(data.timeline).intervals.some((interval) => interval.concurrency > 1)).toBe(true)
		const weeks = trend.days.filter((day) => new Date(`${day.date}T00:00:00Z`).getUTCDay() === 0)
			.map((day) => ready(buildDashboardReport(store, { ...selection, timeline_date: day.date }, DEMO_NOW, groups).timeline).week_period)
		expect(weeks.some((week) => week.status === 'UNDER')).toBe(true)
		expect(weeks.some((week) => week.status !== 'UNDER')).toBe(true)
	})
})

describe('demo handler for the local preview', () => {
	test('shows archived project overlap without applying the new limit to earlier dates', async () => {
		const html = await (await request('/app')).text()
		expect(html).not.toContain('/app/groups')
		expect(await (await request('/app?track=play')).text()).not.toContain('/app/groups')
		const link = html.match(/href="([^"]+)">See how Atlas/)![1]!.replaceAll('&amp;', '&')
		expect(link).not.toContain('Atlas')
		const daily = await (await request(link.replace('step=week', 'step=day'))).text()
		const drill = daily.match(/href="(\/app\/activity\?[^" ]*date=2026-08-14[^" ]*)"/)![1]!.replaceAll('&amp;', '&')
		expect(drill).not.toMatch(/sky-atlas|atlas-notes/)
		const activity = await (await request(drill)).text()
		expect(JSON.parse(activity.match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!).selection.projects.sort()).toEqual(['atlas-notes', 'sky-atlas'])
		expect((await request('/app/activity?project_ref=invalid')).status).toBe(400)
		expect(daily).not.toMatch(/<a [^>]*date=2026-08-06[^>]*aria-label="2026-08-06/)
		const history = await (await request(link)).text()
		expect(history).toContain('Both projects ·')
		expect(history).toContain('fill="url(#shared-time)"')
		expect(history).toContain('2026-06-03 to 2026-08-16 · Target')
		const data = await (await report({ ...demoInitialSelection(), range: { preset: 90 } })).json() as DashboardReport
		const days = ready(data.trend).days
		const day = (date: string) => days.find(d => d.date === date)!
		expect(day('2026-08-06').allocation![0]!.policy?.state).toBe('Day off')
		expect(day('2026-08-12').allocation![0]!.policy?.minutes).toBe(240)
		expect(day('2026-08-14').allocation![0]!.policy?.minutes).toBe(480)
		expect(day('2026-08-12').period.target_minutes).toBe(240)
		expect(day('2026-08-14').period.target_minutes).toBe(480)
		expect(day('2026-08-16').allocation![0]!.policy?.state).toBe('Rest day')
		expect(day('2026-08-17').allocation![0]!.policy).toBeUndefined()
		expect(day('2026-08-17').period.target_minutes).toBe(360)
		expect(day('2026-08-14').allocation![0]!.projectOverlap).toBe(90 * 60000)
	})
	test('redirects the root and serves all four direct pages without authentication', async () => {
		const root = await request('/')
		expect(root.status).toBe(303)
		expect(root.headers.get('location')).toBe('/app')
		for (const [path, page, title] of [['/app', 'overview', 'Overview'], ['/app/history', 'history', 'History'], ['/app/activity', 'activity', 'Activity'], ['/app/schedule', 'schedule', 'Schedule']] as const) {
			const response = await request(path)
			expect(response.status).toBe(200)
			expect(response.headers.get('set-cookie')).toBeNull()
			const html = await response.text()
			expect(html).toContain(`<title>${title} · Cukup public demo — dummy data</title>`)
			expect(html).toContain('Public demo · Dummy data only.')
			expect(html).not.toContain('action="/logout"')
			const initial = JSON.parse(html.match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!)
			expect(initial.navigation).toEqual({ page, history: { view: 'calendar' } })
			expect(initial.selection).toEqual(demoInitialSelection())
			for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
				const rejected = await request(path, { method })
				expect(rejected.status).toBe(405)
				expect(rejected.headers.get('allow')).toBe('GET')
			}
		}
	})

	test('restores query selections, day and history view on direct loads', async () => {
		for (const track of ['work', 'play', 'all'] as const) {
			for (const view of ['calendar', 'comparison', 'progress']) {
				const response = await request(`/app/history?track=${track}&range=90&date=2026-08-28&view=${view}&week=2026-08-24&project=paper-kite&executor=maple-laptop`)
				expect(response.status).toBe(200)
				const initial = JSON.parse((await response.text()).match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!)
				expect(initial.selection).toEqual({ track, projects: ['paper-kite'], executors: ['maple-laptop'], timeline_date: '2026-08-28', range: { preset: 90 } })
				expect(initial.navigation).toEqual({ page: 'history', history: { view, week: '2026-08-24' } })
				expect(initial.report.track).toBe(track)
				expect(initial.report.timeline.data.date).toBe('2026-08-28')
				expect(initial.report.trend.data.days).toHaveLength(90)
			}
		}
		const response = await request('/app/activity?range=custom&start=2026-08-24&end=2026-08-28&date=2026-08-27')
		expect(response.status).toBe(200)
		const initial = JSON.parse((await response.text()).match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!)
		expect(initial.selection.range).toEqual({ preset: 'custom', start_date: '2026-08-24', end_date: '2026-08-28' })
		expect(initial.report.trend.data.days).toHaveLength(5)
		expect(initial.report.timeline.data.date).toBe('2026-08-27')
	})

	test('rejects invalid query selections instead of painting default data', async () => {
		for (const path of ['/app', '/app/history', '/app/activity', '/app/schedule']) {
			for (const query of ['track=secret', 'track=', 'range=365', 'range=garbage', 'range=', 'range=custom', 'range=custom&start=2026-08-30&end=2026-08-24', 'range=custom&start=2026-02-30&end=2026-03-01', 'date=2026-02-30', 'date=', 'project=unknown', 'executor=unknown']) {
				const invalid = await request(`${path}?${query}`)
				expect(invalid.status).toBe(400)
				expect(await invalid.json()).toEqual({ error: 'invalid_request' })
			}
		}
	})

	test('renders Work/30 days with a persistent labeled notice outside the client root and no auth controls', async () => {
		const response = await request('/app')
		const html = await response.text()
		expect(response.status).toBe(200)
		expect(response.headers.get('set-cookie')).toBeNull()
		expect(response.headers.get('content-security-policy')).toContain("form-action 'self'")
		expect(html).toContain('Public demo · Dummy data only.')
		expect(html).toContain('Frozen demo date:')
		expect(html).toContain(`${DEMO_HISTORY_START}–${DEMO_DATE}`)
		expect(html.indexOf('</aside>')).toBeLessThan(html.indexOf('<div id="dashboard-app">'))
		expect(html).not.toContain('action="/logout"')
		expect(html).not.toContain('/auth/github')
		const initial = JSON.parse(html.match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!)
		expect(initial.selection).toEqual(demoInitialSelection())
		expect(initial.report.track).toBe('work')
		expect(initial.report.trend.data.days).toHaveLength(30)
		const nonce = html.match(/id="dashboard-data"[^>]*nonce="([^"]+)"/)![1]!
		expect(response.headers.get('content-security-policy')).toContain(`'nonce-${nonce}'`)
	})

	test('uses real track/range/date/filter contracts without touching summary totals', async () => {
		for (const track of ['work', 'play', 'all'] as const) {
			const selection: DashboardSelection = { ...demoInitialSelection(), track, timeline_date: '2026-08-28', range: { preset: 90 } }
			const response = await report(selection)
			const actual = await response.json() as DashboardReport
			expect(response.status).toBe(200)
			const store = createDemoStore()
			expect(actual).toEqual({ ...buildDashboardReport(store, selection, DEMO_NOW, demoGroups(store)), read_only: true,
				filter_refs: { project: expect.any(Object), executor: expect.any(Object) } })
			expect(actual.track).toBe(track)
			expect(ready(actual.timeline).date).toBe('2026-08-28')
			expect(ready(actual.trend).days).toHaveLength(90)
		}
		for (const preset of [7, 30] as const) {
			const actual = await (await report({ ...demoInitialSelection(), range: { preset } })).json() as DashboardReport
			expect(ready(actual.trend).days).toHaveLength(preset)
		}
		const selection: DashboardSelection = { ...demoInitialSelection(), timeline_date: '2026-08-28', projects: ['paper-kite'], executors: ['maple-laptop'], range: { preset: 'custom', start_date: '2026-08-24', end_date: '2026-08-28' } }
		const filtered = await (await report(selection)).json() as DashboardReport
		const unfiltered = await (await report({ ...selection, projects: [], executors: [] })).json() as DashboardReport
		expect(ready(filtered.trend).days).toHaveLength(5)
		expect(ready(filtered.trend).series.map((series) => series.kind)).toEqual(['overall', 'project', 'executor', 'combined'])
		expect(ready(filtered.timeline).minutes).toBeLessThan(ready(unfiltered.timeline).minutes)
		expect(filtered.today_projects).toEqual(unfiltered.today_projects)
		expect(filtered.today_projects).toContainEqual({ label: 'lantern-garden', minutes: 240 })
		expect(filtered.overall).toEqual(unfiltered.overall)
		expect(ready(filtered.trend).days).toEqual(ready(unfiltered.trend).days)
	})

	test('rejects invalid selections, malformed/oversized JSON, and wrong content types', async () => {
		for (const value of [null, {}, { ...demoInitialSelection(), track: 'secret' }, { ...demoInitialSelection(), projects: ['unknown'] }, { ...demoInitialSelection(), range: { preset: 365 } }, { ...demoInitialSelection(), timeline_date: '2026-02-30' }]) {
			expect((await request('/dashboard/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) })).status).toBe(400)
		}
		expect((await request('/dashboard/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status).toBe(400)
		expect((await request('/dashboard/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: ' '.repeat(32769) })).status).toBe(413)
		expect((await request('/dashboard/report', { method: 'POST', body: '{}' })).status).toBe(415)
	})

	test('has explicit methods, local assets, no production auth/API routes, and no catch-all document', async () => {
		for (const method of ['GET', 'PUT', 'DELETE', 'OPTIONS']) {
			const response = await request('/dashboard/report', { method })
			expect(response.status).toBe(405)
			expect(response.headers.get('allow')).toBe('POST')
		}
		for (const path of ['/auth/github', '/auth/github/callback', '/logout', '/v1/events', '/signed-out', '/unknown', '/app/unknown', '/app/history/extra', '/app/', '/application']) {
			const response = await request(path)
			expect(response.status).toBe(404)
			expect(response.headers.get('location')).toBeNull()
			expect(response.headers.get('set-cookie')).toBeNull()
		}
		for (const [path, body] of [['/assets/dashboard.css', '/* demo css */'], ['/assets/dashboard.js', '/* demo client */']] as const) {
			expect(await (await request(path)).text()).toBe(body)
			expect((await request(path, { method: 'POST' })).status).toBe(405)
		}
		expect((await request('/', { method: 'POST' })).status).toBe(405)
	})
})

describe('static public demo', () => {
	test('publishes only files, hides them from search, and needs no server', async () => {
		const files = await buildDemoFiles()
		expect(Object.keys(files).sort()).toEqual(['404.html', '_headers', '_redirects', 'app.html', 'app/activity.html', 'app/history.html', 'app/schedule.html', 'assets/dashboard.css', 'assets/dashboard.js', 'assets/demo-pending.js', 'assets/favicon.svg', 'robots.txt'])
		expect(files._headers).toStartWith('/*\n')
		expect(files._headers).toContain('\n  x-robots-tag: noindex, nofollow\n')
		expect(files._headers).toContain("script-src 'self';")
		expect(files._headers).not.toContain('nonce')
		expect(files['robots.txt']).toContain('User-agent: GPTBot\nDisallow: /\n')
		expect(files._redirects).toBe('/ /app 303\n')
		for (const [path, title] of [['app', 'Overview'], ['app/history', 'History'], ['app/activity', 'Activity'], ['app/schedule', 'Schedule']]) {
			const html = files[`${path}.html`]!
			expect(html).toContain(`<title>${title} · Cukup public demo — dummy data</title>`)
			expect(html).toContain('Public demo · Dummy data only.')
			expect(html).toContain('<script src="/assets/demo-pending.js"></script></head>')
			expect(html).toContain('<script type="module" src="/assets/dashboard.js"></script>')
			expect(html).not.toMatch(/dashboard-data|nonce=|action="\/logout"/)
		}
		// The browser must not need Node, and must not carry the private service.
		expect(files['assets/dashboard.js']).not.toMatch(/node:|createHmac|\/auth\/github|fictional-demo/)
		expect(files['assets/dashboard.js']).toContain(demoLinks.reference('project', 'atlas-notes'))
	})

	test('opens the same report in the browser as the server rendered for that URL', async () => {
		const server = createDemoReports(demoLinks)
		const refs = Object.fromEntries((['project', 'executor'] as const).map((kind) =>
			[kind, Object.fromEntries(server.labels[`${kind}s`].map((label) => [label, demoLinks.reference(kind, label)]))]))
		const browser = createDemoReports(linksFrom((kind, label) => refs[kind]![label]!))
		const filtered = `/app/activity?date=2026-08-14&project_ref=${demoLinks.reference('project', 'atlas-notes')}`
		for (const path of ['/app', '/app/history?track=play&range=90', '/app/history?group=Atlas&step=week', filtered]) {
			const view = browser.open(new URL(path, 'https://demo.example'))!
			expect(await (await request(path)).text()).toContain(renderDashboardContent(view.report, view.selection, false, false, view.navigation))
		}
		expect(browser.open(new URL(filtered, 'https://demo.example'))!.selection.projects).toEqual(['atlas-notes'])
		for (const path of ['/app?track=secret', '/app/activity?project_ref=invalid', '/app/unknown']) {
			expect(browser.open(new URL(path, 'https://demo.example'))).toBeUndefined()
		}
	})
})
