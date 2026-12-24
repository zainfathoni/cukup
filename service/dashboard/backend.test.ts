import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../app.ts'
import { parseGroups } from '../groups.ts'
import type { DashboardConfiguration } from '../config.ts'
import { ServiceLogger } from '../logger.ts'
import { ServiceStore } from '../store.ts'
import { DashboardBackend } from './backend.ts'
import { OAUTH_COOKIE_NAME, SESSION_COOKIE_NAME } from './auth.ts'
import { EXPLAINER_ROUTES, type ExplainerAssets } from './explainer.ts'
import { mobileFixtures, overlapGroups } from './mobile-fixtures.ts'

const now = Date.parse('2026-08-31T05:00:00.000Z')
const temporaryDirectories: string[] = []

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true })
	}
})

function databasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), 'cukup-dashboard-backend-'))
	temporaryDirectories.push(directory)
	return join(directory, 'service.sqlite')
}

function configuration(): DashboardConfiguration {
	return {
		hostname: 'cukup.dev',
		callbackUrl: 'https://cukup.dev/auth/github/callback',
		githubClientId: 'client-id',
		githubClientSecret: 'client-secret',
		allowedGithubUserId: '12345678',
		sessionKeys: [Buffer.alloc(32, 3)],
	}
}

function githubFetch(): typeof fetch {
	return (async (input: RequestInfo | URL) => {
		const url = String(input)
		if (url === 'https://github.com/login/oauth/access_token') {
			return Response.json({ access_token: 'access-token', token_type: 'bearer' })
		}
		if (url === 'https://api.github.com/user') return Response.json({ id: 12_345_678 })
		return new Response(null, { status: 404 })
	}) as typeof fetch
}

function fixture(options: { dashboard?: boolean; trustTlsProxy?: boolean; explainer?: ExplainerAssets; nowMs?: number } = {}) {
	const path = databasePath()
	const serviceStore = new ServiceStore(path)
	const clock = () => options.nowMs ?? now
	const issued = serviceStore.issueBearer(clock())
	const logs: string[] = []
	const dashboard = options.dashboard === false
		? undefined
		: new DashboardBackend({
				config: configuration(),
				pushEnvironments: new Set(['sandbox']),
				store: serviceStore,
				assets: { css: 'body { color: CanvasText; }', javascript: 'export {}' },
				explainer: options.explainer,
				githubFetch: githubFetch(),
				now: clock,
			})
	const app = createApp({
		store: serviceStore,
		oidcVerifier: { verify: async () => false },
		now: clock,
		logger: new ServiceLogger((line) => logs.push(line)),
		apiHostname: 'api.cukup.dev',
		dashboardHostname: 'cukup.dev',
		dashboard,
		trustTlsProxy: options.trustTlsProxy,
	})
	return { app, store: serviceStore, path, token: issued.token, logs }
}

function request(
	hostname: string,
	path: string,
	options: RequestInit & { protocol?: 'http' | 'https' } = {},
): Request {
	const { protocol = 'https', ...init } = options
	return new Request(`${protocol}://${hostname}${path}`, init)
}

function cookiePair(setCookie: string, name: string): string {
	const match = new RegExp(`${name}=([^;,]+)`).exec(setCookie)
	if (!match) throw new Error(`Missing ${name}`)
	return `${name}=${match[1]}`
}

async function dashboardSession(app: ReturnType<typeof createApp>): Promise<string> {
	const start = await app.fetch(request('cukup.dev', '/auth/github'))
	const location = new URL(start.headers.get('location')!)
	const oauthCookie = cookiePair(start.headers.get('set-cookie')!, OAUTH_COOKIE_NAME)
	const callback = await app.fetch(
		request(
			'cukup.dev',
			`/auth/github/callback?code=one-time-code&state=${encodeURIComponent(location.searchParams.get('state')!)}`,
			{ headers: { cookie: oauthCookie } },
		),
	)
	expect(callback.status).toBe(303)
	expect(callback.headers.get('location')).toBe('/app')
	return cookiePair(callback.headers.get('set-cookie')!, SESSION_COOKIE_NAME)
}

function bearer(value: string) {
	return { authorization: `Bearer ${value}`, 'content-type': 'application/json' }
}

function phoneClient(app: ReturnType<typeof createApp>, cookie: string) {
	const owner = { cookie, origin: 'https://cukup.dev' }
	const post = (path: string, headers: Record<string, string>, body?: string) =>
		app.fetch(request('cukup.dev', path, { method: 'POST', headers, body }))
	const issue = async () => {
		const issued = await post('/app/phone/code', owner)
		expect(issued.status).toBe(200)
		expect(issued.headers.get('cache-control')).toBe('no-store')
		return /<code>([^<]+)<\/code>/.exec(await issued.text())![1]!
	}
	const connect = (code: string) => post('/mobile/connect', bearer(code))
	return { owner, post, issue, connect }
}

describe('host and authentication boundaries', () => {
	test('only the paired phone can register, rotate and end its Live Activity', async () => {
		const { app, store, token, logs } = fixture()
		try {
			const { issue, connect, post, owner } = phoneClient(app, await dashboardSession(app))
			const pair = async () => ((await (await connect(await issue())).json()) as { token: string }).token
			const phone = await pair()
			const send = (value: unknown, headers = bearer(phone)) => post('/mobile/live-activity', headers, JSON.stringify(value))
			const register = { action: 'register', activity_id: 'A', token: 'abcd0123', environment: 'sandbox', track: 'work' }
			const end = { action: 'end', activity_id: 'A' }
			const active = () => store.activities(configuration().allowedGithubUserId, now)
			expect((await send(register, bearer(token))).status).toBe(401)
			expect((await post('/mobile/live-activity', owner, JSON.stringify(register))).status).toBe(401)
			for (const change of [{ token: 'AB' }, { token: 'aaa' }, { environment: 'test' }, { track: 'home' }, { name: 'extra' }]) {
				expect((await send({ ...register, ...change })).status).toBe(400)
			}
			expect((await send({ ...register, environment: 'production' })).status).toBe(503)
			expect((await send(register)).status).toBe(200)
			const old = active()[0]!
			expect((await send({ ...register, token: 'beef' })).status).toBe(200)
			store.finishActivity(old, 'invalid')
			expect(active().map(a => a.token)).toEqual(['beef'])
			await post('/app/phone/disconnect', owner)
			expect(active()).toEqual([])
			const next = bearer(await pair())
			await send(register, next)
			expect((await send(end)).status).toBe(401)
			expect(active()).toHaveLength(1)
			for (const activity_id of ['A', 'B']) {
				expect((await send({ ...end, activity_id }, next)).status).toBe(200)
				await send({ ...register, activity_id }, next)
				expect(active()).toEqual([])
			}
			expect(store.events()).toEqual([])
			expect(logs.join('')).not.toContain(register.token)
		} finally { store.close() }
	})

	test('one owner code connects one read-only phone until the owner disconnects it', async () => {
		const { app, store, logs, token } = fixture()
		try {
			const cookie = await dashboardSession(app)
			const { owner, post, issue, connect } = phoneClient(app, cookie)
			expect((await post('/app/phone/code', {})).status).toBe(303)
			const code = await issue()
			const connected = await connect(code)
			expect(connected.status).toBe(200)
			const phone = (await connected.json() as { token: string }).token
			expect((await connect(code)).status).toBe(401)
			expect((await post('/app/phone/code', owner)).status).toBe(303)
			const body = JSON.stringify({ track: 'work', projects: [], executors: [], range: { preset: 30 } })
			const read = () => post('/mobile/report', bearer(phone), body)
			expect((await read()).status).toBe(200)
			expect((await post('/mobile/report', bearer(token), body)).status).toBe(401)
			expect((await post('/dashboard/report', bearer(phone), body)).status).toBe(401)
			expect((await post('/app/groups', bearer(phone))).status).toBe(303)
			for (const [path, method] of [['/v1/events:batch', 'POST'], ['/v1/groups', 'PUT'], ['/v1/target-overrides/2026-08-31', 'PUT']] as const) {
				expect((await app.fetch(request('api.cukup.dev', path, { method, headers: bearer(phone), body }))).status).toBe(401)
			}
			expect((await post('/app/phone/disconnect', { cookie })).status).toBe(400)
			expect((await post('/app/phone/disconnect', { ...owner, origin: 'https://other.test' })).status).toBe(400)
			expect((await read()).status).toBe(200)
			expect((await post('/app/phone/disconnect', owner)).status).toBe(303)
			expect((await read()).status).toBe(401)
			expect(logs.join('\n')).not.toContain(code)
			expect(logs.join('\n')).not.toContain(phone)
		} finally { store.close() }
	})

	test('the owner can recover when the phone loses the successful pairing response', async () => {
		const { app, store } = fixture()
		try {
			const { issue, connect, post, owner } = phoneClient(app, await dashboardSession(app))
			const code = await issue()
			expect((await connect(code)).status).toBe(200)
			expect((await connect(code)).status).toBe(401)
			const page = await app.fetch(request('cukup.dev', '/app/phone', { headers: owner }))
			const html = await page.text()
			expect(html).toContain('get a new code')
			expect(html).toContain('action="/app/phone/disconnect"')
			expect(html).not.toContain(code)
			await post('/app/phone/disconnect', owner)
			expect((await connect(await issue())).status).toBe(200)
		} finally { store.close() }
	})

	test('replaced, cancelled and five-minute-old phone codes cannot connect', async () => {
		const clock = { nowMs: now }
		const { app, store } = fixture(clock)
		try {
			const { issue, connect, post, owner } = phoneClient(app, await dashboardSession(app))
			const first = await issue()
			const second = await issue()
			expect((await connect(first)).status).toBe(401)
			await post('/app/phone/disconnect', owner)
			expect((await connect(second)).status).toBe(401)
			const third = await issue()
			clock.nowMs += 300_000
			expect((await connect(third)).status).toBe(401)
		} finally { store.close() }
	})

	test('phone reports match browser goals, limits, days off and overlapping tracks', async () => {
		const { app, store } = fixture()
		try {
			const samples = mobileFixtures()
			store.seedGroups(overlapGroups)
			for (const [projectSlug, minutes] of [['studio', 10], ['games', 7]] as const) {
				const occurredAtMs = now - minutes * 60_000
				store.ingest({ kind: 'oidc' }, {
					schemaVersion: 2, projectSlug, eventId: crypto.randomUUID(), sourceInstance: crypto.randomUUID(),
					sourceSequence: 1, sessionId: crypto.randomUUID(), kind: 'agent.start',
					occurredAt: new Date(occurredAtMs).toISOString(), occurredAtMs,
				}, now)
			}
			const { issue, connect, post, owner } = phoneClient(app, await dashboardSession(app))
			const { token } = await (await connect(await issue())).json() as { token: string }
			for (const [track, minutes] of [['work', 10], ['play', 7], ['all', 10]] as const) {
				const body = JSON.stringify({ track, projects: [], executors: [], range: { preset: 30 } })
				const browser = await post('/dashboard/report', { ...owner, 'content-type': 'application/json' }, body)
				const phone = await post('/mobile/report', bearer(token), body)
				expect(phone.status).toBe(200)
				const report = await phone.json()
				expect(report).toEqual({ ...await browser.json() as object, read_only: true })
				// Filter links depend on the private dashboard's session key.
				expect(report).toEqual({ ...JSON.parse(JSON.stringify(samples[`overlap-${track}`])), filter_refs: expect.any(Object) })
				expect(report).toMatchObject({ next_work_day_off: { state: 'ready', data: { date: '2026-09-01', kind: 'day_off' } } })
				expect(report).toMatchObject({ overall: { data: { today: { worked_minutes: minutes } } },
					groups: { data: [
						{ today: 10, today_limit: 10, limit: 'minimum', schedule: expect.arrayContaining([expect.objectContaining({ date: '2026-09-01', state: 'Day off' })]) },
						{ today: 7, today_limit: 5, limit: 'hard' },
					] } })
			}
		} finally { store.close() }
	})

	test('older Amp clients still receive v1 periods and seven plan days after groups activate', async () => {
		const { app, store, token } = fixture()
		try {
			store.seedGroups(parseGroups([{ name: 'Studio', projects: ['studio'], track: 'work' }]))
			const read = async (path: string) => (await app.fetch(request('api.cukup.dev', path, {
				headers: { authorization: `Bearer ${token}` },
			}))).json()
			for (const track of ['work', 'play', 'all']) {
				const period = { status: track === 'work' ? 'UNDER' : 'WITHIN', worked_minutes: 0, target_minutes: expect.any(Number), difference_minutes: expect.any(Number) }
				const summary = await read(`/v1/summary?track=${track}&timeline=1`)
				expect(summary).toMatchObject({ track, daily: period, weekly: period })
				expect(summary).not.toHaveProperty('groups')
				if (track === 'work') expect(summary.workweek).toBe('00000')
				else expect(summary.daily.upper_limit_minutes).toBeNumber()
			}
			expect((await read('/v1/work-plan?week=2026-08-31')).days).toHaveLength(7)
		} finally { store.close() }
	})
	test('Play defaults persist across group edits and stale forms cannot overwrite them', async () => {
		const { app, store } = fixture()
		try {
			store.seedGroups(parseGroups([]))
			const cookie = await dashboardSession(app)
			const save = (soft: string, upper: string) => app.fetch(request('cukup.dev', '/app/groups', {
				method: 'POST', headers: { cookie, origin: 'https://cukup.dev' },
				body: new URLSearchParams({ index: 'play-defaults', revision: '1', soft, upper }),
			}))
			for (const [soft, upper] of [['0','90'], ['61','60'], ['1.5','120'], ['90','1441']] as const) {
				expect((await save(soft, upper)).status).toBe(400)
			}
			expect((await save('95', '130')).status).toBe(303)
			expect((await save('80', '130')).status).toBe(409)
			expect(store.saveGroup({ revision: 2, index: 0, group: { name: 'Studio', projects: [], track: 'work' } }).status).toBe(200)
			const overview = await (await app.fetch(request('cukup.dev', '/app?track=play', { headers: { cookie } }))).text()
			expect(overview).toContain('Soft limit 1h 35m · upper limit 2h 10m')
			expect(overview).toContain('Soft limit 11h 5m · upper limit 15h 10m')
		} finally { store.close() }
	})

	test('the group editor requires a session, same origin and the current revision', async () => {
		const { app, store, token } = fixture()
		store.seedGroups(parseGroups([{ name: 'Studio', projects: ['studio'], track: 'work' }]))
		const path = '/app/groups'
		expect((await app.fetch(request('cukup.dev', path))).status).toBe(303)
		const cookie = await dashboardSession(app)
		const get = (url: string) => app.fetch(request('cukup.dev', url, { headers: { cookie } }))
		expect(await (await get(path)).text()).toContain('Edit Studio')
		const post = (origin: string, fields: Record<string, string> = {}) => app.fetch(request('cukup.dev', path, {
			method: 'POST', headers: { cookie, origin }, body: new URLSearchParams({
				revision: '1', index: '0', name: 'Studio', track: 'play', projects: 'studio', limit: 'soft',
				Mon: '0', Tue: '0', Wed: '0', Thu: '0', Fri: '0', Sat: '30', Sun: '60', dates: '2026-09-06 0',
				color: 'rose', ...fields,
			}),
		}))
		expect((await post('https://example.com')).status).toBe(400)
		expect((await post('https://cukup.dev', { color: 'unknown' })).status).toBe(400)
		expect((await post('https://cukup.dev', { projects: 'studio, studio' })).status).toBe(400)
		const conflict = await post('https://cukup.dev', { index: '1', name: 'Old', archived: 'on' })
		expect(conflict.status).toBe(400)
		const draft = await conflict.text()
		expect(draft).toContain('Use “studio” only once. It appears in both Studio and Old.')
		expect(draft).toContain('value="rose" required checked')
		expect(store.groupSettings()?.revision).toBe(1)
		expect((await post('https://cukup.dev')).status).toBe(303)
		expect((await post('https://cukup.dev')).status).toBe(409)
		expect(await (await get(path)).text()).toContain('value="rose" required checked')
		const api = await app.fetch(request('api.cukup.dev', '/v1/groups', { headers: { authorization: `Bearer ${token}` } }))
		expect(await api.json()).toMatchObject({ revision: 2, groups: [{ track: 'play', color: 'rose', dates: { '2026-09-06': 0 } }] })
		expect(await (await get('/app?track=play')).text()).toContain('Studio · Soft limit')
		for (const [index, color] of ['gold', 'orange'].entries()) {
			expect((await post('https://cukup.dev', { revision: String(index + 2), color })).status).toBe(303)
			expect(await (await get(path)).text()).toContain(`value="${color}" required checked`)
			expect(await (await get('/app?track=play')).text()).toContain(`group-dot color-${color}`)
		}
		store.close()
	})
	test('dispatches exact original hosts first and fails unknown or cross-host routes closed', async () => {
		const value = fixture()
		expect((await value.app.fetch(request('api.cukup.dev', '/healthz'))).status).toBe(200)
		expect((await value.app.fetch(request('cukup.dev', '/healthz'))).status).toBe(404)
		expect((await value.app.fetch(request('api.cukup.dev', '/'))).status).toBe(404)
		expect((await value.app.fetch(request('cukup.dev', '/'))).status).toBe(200)
		expect((await value.app.fetch(request('unknown.cukup.dev', '/healthz'))).status).toBe(404)
		expect((await value.app.fetch(request('cukup.dev:444', '/'))).status).toBe(404)

		const forwardedHost = await value.app.fetch(
			request('unknown.cukup.dev', '/', { headers: { 'x-forwarded-host': 'cukup.dev' } }),
		)
		expect(forwardedHost.status).toBe(404)
		value.store.close()
	})

	test('trusts only a single exact forwarded HTTPS proto in explicit proxy mode', async () => {
		const value = fixture({ trustTlsProxy: true })
		const secure = await value.app.fetch(
			request('cukup.dev', '/', {
				protocol: 'http',
				headers: { 'x-forwarded-proto': 'https' },
			}),
		)
		expect(secure.status).toBe(200)
		for (const proto of ['http', 'https,http', 'HTTPS']) {
			const rejected = await value.app.fetch(
				request('cukup.dev', '/', {
					protocol: 'http',
					headers: { 'x-forwarded-proto': proto },
				}),
			)
			expect(rejected.status).toBe(404)
		}
		value.store.close()
	})

	test('keeps ingestion healthy when dashboard configuration is disabled', async () => {
		const value = fixture({ dashboard: false })
		expect((await value.app.fetch(request('api.cukup.dev', '/healthz'))).status).toBe(200)
		expect((await value.app.fetch(request('cukup.dev', '/'))).status).toBe(404)
		const time = await value.app.fetch(
			request('api.cukup.dev', '/v1/time', {
				headers: { authorization: `Bearer ${value.token}` },
			}),
		)
		expect(time.status).toBe(200)
		value.store.close()
	})

	test('never accepts bearer/OIDC auth for dashboard or dashboard cookies for ingestion', async () => {
		const value = fixture()
		const bearerDashboard = await value.app.fetch(
			request('cukup.dev', '/dashboard/report', {
				method: 'POST',
				headers: {
					authorization: `Bearer ${value.token}`,
					'content-type': 'application/json',
				},
				body: JSON.stringify({ projects: [], executors: [], range: { preset: 7 } }),
			}),
		)
		expect(bearerDashboard.status).toBe(401)
		const session = await dashboardSession(value.app)
		const cookieIngestion = await value.app.fetch(
			request('api.cukup.dev', '/v1/time', { headers: { cookie: session } }),
		)
		expect(cookieIngestion.status).toBe(401)
		expect((await value.app.fetch(request('cukup.dev', '/v1/time', {
			headers: { authorization: `Bearer ${value.token}` },
		}))).status).toBe(404)
		value.store.close()
	})
})

describe('dashboard HTTP contract', () => {
	test('reuses session history across midnight and refreshes it after local and external writes', async () => {
		const clock = { nowMs: Date.parse('2026-08-30T16:58:00Z') }
		const { app, store, path } = fixture(clock)
		const other = new ServiceStore(path)
		try {
			const cookie = await dashboardSession(app)
			const reads = spyOn(store, 'attributedEvents')
			const raw = spyOn(store, 'events')
			const load = async (query = '') => {
				const response = await app.fetch(request('cukup.dev', `/app${query}`, { headers: { cookie } }))
				expect(response.status).toBe(200)
				const html = await response.text()
				return JSON.parse(html.match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!).report
			}
			expect((await load()).overall.data.today.worked_minutes).toBe(0)
			const sourceInstance = crypto.randomUUID()
			const sessionId = crypto.randomUUID()
			const start = clock.nowMs - 60_000
			store.ingest({ kind: 'oidc' }, {
				schemaVersion: 2, projectSlug: 'alpha', eventId: crypto.randomUUID(), sourceInstance,
				sourceSequence: 1, sessionId, kind: 'agent.start', occurredAt: new Date(start).toISOString(), occurredAtMs: start,
			}, clock.nowMs)
			expect((await load('?project=alpha')).overall.data.today.worked_minutes).toBe(1)
			clock.nowMs += 6 * 60_000
			const monday = await load('?track=play')
			expect(monday.timeline_date).toBe('2026-08-31')
			expect(monday.overall.data.week.worked_minutes).toBe(4)
			expect((await load('?track=work')).overall.data.today.worked_minutes).toBe(0)
			expect(reads).toHaveBeenCalledTimes(2)
			expect(raw).not.toHaveBeenCalled()
			const threadKey = 'a'.repeat(64)
			other.linkThreadSessions({ kind: 'oidc' }, [{ source_instance_id: sourceInstance, session_id: sessionId, thread_key: threadKey }])
			other.setCountingMode(threadKey, 'excluded')
			expect((await load()).overall.data.today.worked_minutes).toBe(0)
			const issued = other.issueBearer(clock.nowMs)
			other.bindExecutorLabel(issued.tokenId, 'new-machine')
			expect((await load('?executor=new-machine')).executors.data).toContainEqual(expect.objectContaining({ label: 'new-machine' }))
			expect(reads).toHaveBeenCalledTimes(4)
		} finally {
			other.close()
			store.close()
		}
	})

	test('routes four owner-only pages, redirects the signed-in root, and leaves unknown paths closed', async () => {
		const value = fixture()
		try {
			const session = await dashboardSession(value.app)
			const root = await value.app.fetch(request('cukup.dev', '/', { headers: { cookie: session } }))
			expect(root.status).toBe(303)
			expect(root.headers.get('location')).toBe('/app')
			for (const [path, page] of [['/app', 'overview'], ['/app/history', 'history'], ['/app/activity', 'activity'], ['/app/schedule', 'schedule']] as const) {
				for (const headers of [new Headers(), new Headers({ cookie: `${SESSION_COOKIE_NAME}=invalid` }), new Headers({ authorization: `Bearer ${value.token}` })]) {
					const signedOut = await value.app.fetch(request('cukup.dev', path, { headers }))
					expect(signedOut.status).toBe(303)
					expect(signedOut.headers.get('location')).toBe('/')
				}
				const response = await value.app.fetch(request('cukup.dev', path, { headers: { cookie: session } }))
				expect(response.status).toBe(200)
				const html = await response.text()
				const initial = JSON.parse(html.match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!)
				expect(initial.navigation).toEqual({ page, history: { view: 'calendar' } })
				expect(initial.selection).toEqual({ projects: [], executors: [], range: { preset: 30 } })
				expect(initial.report.track).toBe('all')
				for (const method of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS']) {
					const rejected = await value.app.fetch(request('cukup.dev', path, { method, headers: { cookie: session } }))
					expect(rejected.status).toBe(405)
					expect(rejected.headers.get('allow')).toBe('GET')
				}
				expect((await value.app.fetch(request('api.cukup.dev', path, { headers: { cookie: session } }))).status).toBe(404)
			}
			for (const path of ['/app/unknown', '/app/history/extra', '/app/', '/application']) {
				for (const headers of [new Headers(), new Headers({ cookie: session })]) {
					const response = await value.app.fetch(request('cukup.dev', path, { headers }))
					expect(response.status).toBe(404)
					expect(response.headers.get('location')).toBeNull()
				}
			}
		} finally {
			value.store.close()
		}
	})

	test('restores URL selections and history navigation', async () => {
		const value = fixture()
		try {
			const cookie = await dashboardSession(value.app)
			for (const track of ['all', 'work', 'play']) {
				for (const view of ['calendar', 'comparison', 'progress']) {
					const response = await value.app.fetch(request('cukup.dev', `/app/history?track=${track}&range=7&date=2026-08-30&view=${view}&week=2026-08-24&project=Unassigned&executor=unassigned-executor`, { headers: { cookie } }))
					expect(response.status).toBe(200)
					const html = await response.text()
					const initial = JSON.parse(html.match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!)
					const link = html.match(/href="(\/app\/activity\?[^" ]+)" data-focus-key="page:activity"/)![1]!.replaceAll('&amp;', '&')
					expect(link).not.toMatch(/Unassigned|unassigned-executor/)
					const restored = await value.app.fetch(request('cukup.dev', link, { headers: { cookie } }))
					expect(JSON.parse((await restored.text()).match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!).selection).toEqual(initial.selection)
					expect(initial.selection).toEqual({ track, projects: ['Unassigned'], executors: ['unassigned-executor'], timeline_date: '2026-08-30', range: { preset: 7 } })
					expect(initial.navigation).toEqual({ page: 'history', history: { view, week: '2026-08-24' } })
					expect(initial.report.track).toBe(track)
					expect(initial.report.timeline_date).toBe('2026-08-30')
					expect(initial.report.trend.data.days).toHaveLength(7)
				}
			}
			const custom = await value.app.fetch(request('cukup.dev', '/app/activity?range=custom&start=2026-08-24&end=2026-08-30&date=2026-08-28', { headers: { cookie } }))
			expect(custom.status).toBe(200)
			const initial = JSON.parse((await custom.text()).match(/<script id="dashboard-data"[^>]*>(.*?)<\/script>/)![1]!)
			expect(initial.selection.range).toEqual({ preset: 'custom', start_date: '2026-08-24', end_date: '2026-08-30' })
			expect(initial.report.timeline.data.date).toBe('2026-08-28')
		} finally {
			value.store.close()
		}
	})

	test('rejects invalid URL selections instead of substituting defaults', async () => {
		const value = fixture()
		try {
			const cookie = await dashboardSession(value.app)
			for (const query of ['track=secret', 'track=', 'range=365', 'range=garbage', 'range=', 'range=custom', 'range=custom&start=2026-08-30&end=2026-08-24', 'range=custom&start=2026-02-30&end=2026-03-01', 'date=2026-02-30', 'date=', 'project=unknown', 'executor=unknown']) {
				for (const path of ['/app', '/app/history', '/app/activity', '/app/schedule']) {
					const invalid = await value.app.fetch(request('cukup.dev', `${path}?${query}`, { headers: { cookie } }))
					expect(invalid.status).toBe(400)
					expect(await invalid.json()).toEqual({ error: 'invalid_request' })
				}
			}
		} finally {
			value.store.close()
		}
	})

	test('allows standalone MP4 media only on media-bearing responses and preserves range headers', async () => {
		const value = fixture({ explainer: {
			video: new Blob(['0123456789']),
			poster: new Blob(['poster']),
			captions: 'WEBVTT',
			transcriptHtml: '<h1>Transcript</h1>',
			durationLabel: '1 s',
		} })
		try {
			for (const [method, range, status, body, length, contentRange] of [
				['GET', undefined, 200, '0123456789', '10', null],
				['HEAD', undefined, 200, '', '10', null],
				['GET', 'bytes=2-5', 206, '2345', '4', 'bytes 2-5/10'],
				['HEAD', 'bytes=2-5', 206, '', '4', 'bytes 2-5/10'],
				['GET', 'bytes=10-', 416, '', null, 'bytes */10'],
			] as const) {
				const response = await value.app.fetch(request('cukup.dev', EXPLAINER_ROUTES.video, {
					method, headers: range ? { range } : {},
				}))
				expect(response.status).toBe(status)
				const policy = response.headers.get('content-security-policy')!
				expect(policy.split('; ')).toContain("media-src 'self'")
				expect(policy).toContain("default-src 'none'")
				expect(policy).toContain("object-src 'none'")
				expect(policy).toContain("frame-ancestors 'none'")
				expect(policy).not.toMatch(/unsafe-inline|blob:|data:|\*/)
				expect(response.headers.get('content-type')).toBe('video/mp4')
				expect(response.headers.get('accept-ranges')).toBe('bytes')
				expect(response.headers.get('cache-control')).toBe('public, max-age=3600')
				expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin')
				expect(response.headers.get('x-content-type-options')).toBe('nosniff')
				expect(response.headers.get('content-length')).toBe(length)
				expect(response.headers.get('content-range')).toBe(contentRange)
				expect(await response.text()).toBe(body)
			}
			const landing = await value.app.fetch(request('cukup.dev', '/'))
			expect(landing.headers.get('content-security-policy')).toContain("media-src 'self'")
			expect(await landing.text()).not.toContain('The video uses the earlier ten-minute grace rule.')
			const session = await dashboardSession(value.app)
			for (const [path, init] of [
				[EXPLAINER_ROUTES.poster, {}],
				[EXPLAINER_ROUTES.captions, {}],
				[EXPLAINER_ROUTES.transcript, {}],
				['/assets/dashboard.css', {}],
				['/app', { headers: { cookie: session } }],
				[EXPLAINER_ROUTES.video, { method: 'POST' }],
			] as const) {
				const response = await value.app.fetch(request('cukup.dev', path, init))
				expect(response.status).toBe(path === EXPLAINER_ROUTES.video ? 405 : 200)
				expect(response.headers.get('content-security-policy')).not.toContain('media-src')
			}
		} finally {
			value.store.close()
		}
	})

	test('serves authenticated same-origin reports, rejects malformed selections, and logs no body values', async () => {
		const value = fixture()
		const session = await dashboardSession(value.app)
		const report = (body: unknown, headers: Record<string, string> = {}) =>
			value.app.fetch(
				request('cukup.dev', '/dashboard/report', {
					method: 'POST',
					headers: {
						cookie: session,
						'content-type': 'application/json',
						origin: 'https://cukup.dev',
						'sec-fetch-site': 'same-origin',
						...headers,
					},
					body: JSON.stringify(body),
				}),
			)

		const accepted = await report({
			projects: [],
			executors: [],
			timeline_date: '2026-08-30',
			range: { preset: 7 },
		})
		expect(accepted.status).toBe(200)
		const acceptedReport = await accepted.json() as any
		expect(acceptedReport.schema_version).toBe(1)
		expect(acceptedReport.timeline_date).toBe('2026-08-30')
		expect(acceptedReport.timeline.data.date).toBe('2026-08-30')
		for (const invalid of [
			{ projects: [], executors: [], timeline_date: 'not-a-date', range: { preset: 7 } },
			{ projects: ['private-label'], executors: [], range: { preset: 7 } },
			{ projects: [], executors: [], range: { preset: 365 } },
			{ projects: [], executors: [], range: { preset: 7 }, extra: true },
		]) {
			expect((await report(invalid)).status).toBe(400)
		}
		expect((await report(
			{ projects: [], executors: [], range: { preset: 7 } },
			{ origin: 'https://attacker.test' },
		)).status).toBe(400)
		expect(value.logs.join('\n')).not.toContain('private-label')
		expect(value.logs.join('\n')).not.toContain(SESSION_COOKIE_NAME)
		value.store.close()
	})

	test('shows upcoming and current-month past days off only on the private dashboard', async () => {
		// 00:30 on Aug 31 in Jakarta, still Aug 30 in UTC.
		const { app, store, token } = fixture({ nowMs: Date.parse('2026-08-30T17:30:00Z') })
		const changeDay = (date: string, targetMinutes?: number) => app.fetch(
			request('api.cukup.dev', `/v1/target-overrides/${date}`, {
				method: targetMinutes === undefined ? 'DELETE' : 'PUT',
				headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
				body: targetMinutes === undefined ? undefined : JSON.stringify({ target_minutes: targetMinutes }),
			}),
		)
		try {
			for (const [date, minutes] of [
				['2026-10-02', 240], ['2026-08-30', 0], ['2026-08-31', 0],
				['2026-07-31', 0], ['2026-08-06', 0], ['2026-08-12', 240],
				['2026-10-03', 0], ['2026-10-04', 240],
			] as const) {
				expect((await changeDay(date, minutes)).status).toBe(200)
			}
			const landing = await app.fetch(request('cukup.dev', '/'))
			expect(await landing.text()).not.toContain('2026-10-02')

			const session = await dashboardSession(app)
			const dashboard = await app.fetch(request('cukup.dev', '/app/schedule', { headers: { cookie: session } }))
			const html = await dashboard.text()
			expect(html).toContain('<section id="time-off"')
			expect(html).toMatch(/<h2\b[^>]*>Work schedule<\/h2>/)
			const header = '<thead><tr><th scope="col">Mon</th><th scope="col">Tue</th><th scope="col">Wed</th><th scope="col">Thu</th><th scope="col">Fri</th></tr></thead>'
			expect(html).toContain(`<caption>August 2026 <span>1 full · 0 half</span></caption>${header}<tbody><tr><td class="time-off-past"><time datetime="2026-08-03">3</time>`)
			expect(html).toContain(`<caption>October 2026 <span>0 full · 1 half</span></caption>${header}<tbody><tr><td></td><td></td><td></td><td><time datetime="2026-10-01">1</time></td><td class="time-off-half"><time datetime="2026-10-02">2</time><small>Half</small></td></tr>`)
			expect(html).toContain('<tr><td class="time-off-full" aria-current="date"><time datetime="2026-08-31">31</time><small>Full</small>')
			expect(html).toContain('<td class="time-off-past time-off-half"><time datetime="2026-08-12">12</time><span class="sr-only"> (past)</span><small>Half</small></td>')
			expect(html).not.toMatch(/<time datetime="(?:2026-07-31|2026-08-30|2026-10-03|2026-10-04)">/)
			expect(html).not.toContain('<time datetime="2026-10-32">')

			const report = () => app.fetch(request('cukup.dev', '/dashboard/report', {
				method: 'POST',
				headers: { cookie: session, 'content-type': 'application/json', origin: 'https://cukup.dev' },
				body: JSON.stringify({ track: 'play', projects: [], executors: [], timeline_date: '2026-11-01', range: { preset: 7 } }),
			}))
			const reads = spyOn(store, 'attributedEvents')
			const initial = await report()
			expect(reads).not.toHaveBeenCalled()
			expect(initial.headers.get('cache-control')).toBe('no-store')
			expect(initial.headers.has('etag')).toBe(false)
			expect(await initial.json()).toMatchObject({
				upcoming_time_off: { state: 'ready', data: [
					{ date: '2026-08-06', target_minutes: 0 },
					{ date: '2026-08-12', target_minutes: 240 },
					{ date: '2026-08-31', target_minutes: 0 },
					{ date: '2026-10-02', target_minutes: 240 },
				] },
			})
			expect((await changeDay('2026-08-31')).status).toBe(204)
			expect((await changeDay('2026-10-02')).status).toBe(204)
			expect(await (await report()).json()).toMatchObject({ upcoming_time_off: { state: 'ready', data: [
				{ date: '2026-08-06', target_minutes: 0 },
				{ date: '2026-08-12', target_minutes: 240 },
			] } })
			expect(reads).toHaveBeenCalledTimes(1)
		} finally {
			store.close()
		}
	})

	test('serves only bundled local assets with CSP/security/no-store headers and clears sessions on logout', async () => {
		const value = fixture()
		const signIn = await value.app.fetch(request('cukup.dev', '/'))
		expect(await signIn.text()).toContain('Sign in with GitHub')
		expect(signIn.headers.get('content-security-policy')).toContain("default-src 'none'")
		expect(signIn.headers.get('content-security-policy')).not.toContain('unsafe-inline')
		expect(signIn.headers.get('cache-control')).toBe('no-store')

		const css = await value.app.fetch(request('cukup.dev', '/assets/dashboard.css'))
		const javascript = await value.app.fetch(request('cukup.dev', '/assets/dashboard.js'))
		expect(css.headers.get('content-type')).toBe('text/css; charset=utf-8')
		expect(javascript.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
		expect(await css.text()).toBe('body { color: CanvasText; }')
		expect(await javascript.text()).toBe('export {}')
		expect(css.headers.get('cache-control')).toBe('public, no-cache')
		const tag = css.headers.get('etag')!
		expect(tag).toMatch(/^W\//)
		const headers = { 'if-none-match': `"old", ${tag}` }
		const unchanged = await value.app.fetch(request('cukup.dev', '/assets/dashboard.css', { headers }))
		expect(unchanged.status).toBe(304)
		expect(unchanged.headers.get('etag')).toBe(tag)
		expect(await unchanged.text()).toBe('')
		expect((await value.app.fetch(request('cukup.dev', '/assets/dashboard.js', { headers }))).status).toBe(200)

		const session = await dashboardSession(value.app)
		const reads = spyOn(value.store, 'attributedEvents')
		const dashboard = await value.app.fetch(request('cukup.dev', '/app', { headers: { cookie: session } }))
		expect(reads).toHaveBeenCalledTimes(1)
		expect(dashboard.headers.get('cache-control')).toBe('no-store')
		expect(dashboard.headers.has('etag')).toBe(false)
		const dashboardHtml = await dashboard.text()
		expect(dashboardHtml).toContain('action="/logout"')
		expect(dashboardHtml).toContain('src="/assets/dashboard.js"')
		expect(dashboardHtml).not.toMatch(/https?:\/\/(?!cukup\.dev)/)
		const csp = dashboard.headers.get('content-security-policy')!
		expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9_-]+'/)
		const reload = await value.app.fetch(request('cukup.dev', '/app', { headers: { cookie: session } }))
		expect(reload.status).toBe(200)
		expect(reload.headers.get('content-security-policy')).not.toBe(csp)
		expect(reads).toHaveBeenCalledTimes(1)
		expect(dashboard.headers.get('x-frame-options')).toBe('DENY')
		expect(dashboard.headers.get('referrer-policy')).toBe('no-referrer')

		const logout = await value.app.fetch(
			request('cukup.dev', '/logout', {
				method: 'POST',
				headers: { cookie: session, origin: 'https://cukup.dev' },
			}),
		)
		expect(logout.status).toBe(303)
		expect(logout.headers.get('set-cookie')).toContain(`${SESSION_COOKIE_NAME}=; Max-Age=0`)
		value.store.close()
	})

	test('accepts the opaque origin a no-referrer form navigation sends, and still refuses cross-site posts', async () => {
		const value = fixture()
		const session = await dashboardSession(value.app)

		// Chrome serializes the origin of a same-origin form POST as the literal
		// `null` when the document was served with `Referrer-Policy: no-referrer`,
		// which every dashboard response is. Sign out must still work.
		const signOut = await value.app.fetch(
			request('cukup.dev', '/logout', {
				method: 'POST',
				headers: { cookie: session, origin: 'null', 'sec-fetch-site': 'same-origin' },
			}),
		)
		expect(signOut.status).toBe(303)
		expect(signOut.headers.get('set-cookie')).toContain(`${SESSION_COOKIE_NAME}=; Max-Age=0`)

		// An opaque origin without a same-origin fetch site stays refused, as does a
		// cross-site post and a real foreign origin.
		const refusedHeaders: Array<Record<string, string>> = [
			{ origin: 'null' },
			{ origin: 'null', 'sec-fetch-site': 'cross-site' },
			{ origin: 'https://attacker.test', 'sec-fetch-site': 'same-origin' },
		]
		for (const headers of refusedHeaders) {
			const refused = await value.app.fetch(
				request('cukup.dev', '/logout', { method: 'POST', headers: { cookie: session, ...headers } }),
			)
			expect(refused.status).toBe(400)
		}

		const refusedReport = await value.app.fetch(
			request('cukup.dev', '/dashboard/report', {
				method: 'POST',
				headers: {
					cookie: session,
					origin: 'null',
					'sec-fetch-site': 'cross-site',
					'content-type': 'application/json',
				},
				body: JSON.stringify({ projects: [], executors: [], range: { preset: 7 } }),
			}),
		)
		expect(refusedReport.status).toBe(400)
		value.store.close()
	})

	test('explains Cukup to signed-out visitors before the restricted owner sign-in', async () => {
		const value = fixture()
		const landing = await value.app.fetch(request('cukup.dev', '/'))
		expect(landing.status).toBe(200)
		expect(landing.headers.get('content-security-policy')).toContain("script-src 'self'")
		expect(landing.headers.get('content-security-policy')).not.toContain('nonce-')
		const page = await landing.text()

		// Why Cukup exists, what Working Time is and is not, and the release status.
		expect(page).toContain('means “enough” in Indonesian')
		expect(page).toContain('It is not measured attention.')
		expect(page).toContain('It is not a productivity score, a burnout signal, or a measure of your worth.')
		expect(page).toContain('Prompts, agent replies, or source code.')
		expect(page).toContain('Amp only.')
		expect(page).toContain('There is no public signup and no waitlist.')
		expect(page).toContain('Cukup is open source.')
		expect(page).toContain('<a class="button" href="https://demo.cukup.dev/">Try the demo</a>')
		expect(page).toContain('<a href="https://github.com/zainfathoni/cukup">View the source on GitHub</a>')
		expect(page).toContain('Synthetic example, not real activity.')
		expect(page).toContain('plus fifteen minutes of grace after it, including automatic turns.')
		expect(page).toContain('This rule also applies to past turns.')
		expect(page).toContain('09:10 to 10:05 and 10:40 to 11:07: 82 minutes.')
		expect(page).toContain('15 minutes after the turn')
		expect(page).toContain('cukup: Thread counting')

		// Owner sign-in stays findable and is labelled as restricted.
		expect(page).toContain('<a class="button" href="/auth/github">Sign in with GitHub</a>')
		expect(page).toContain("Only the owner's GitHub account can open this dashboard.")

		// It promises no access, measurement, or outcome that does not exist.
		expect(page).not.toMatch(/sign up now|join the|get started|download|install cukup|clone/i)
		expect(page).not.toMatch(/measures (your )?(attention|focus|productivity|wellbeing)/i)
		expect(page).not.toMatch(/(reduces|prevents|cures) burnout|improves? (your )?wellbeing/i)
		value.store.close()
	})

	test('keeps the signed-out page static and limits link destinations', async () => {
		const value = fixture()
		const page = await (await value.app.fetch(request('cukup.dev', '/'))).text()
		expect(page).not.toMatch(/<script|<form|<iframe|<video|<img|style=/i)
		expect(page).not.toContain('/dashboard/report')

		const ids = new Set([...page.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]))
		const destinations = [...page.matchAll(/ href="([^"]+)"/g)].map((match) => match[1]!)
		expect(destinations.length).toBeGreaterThan(0)
		for (const destination of destinations) {
			if (destination.startsWith('#')) {
				expect(ids).toContain(destination.slice(1))
			} else {
				expect([
					'/auth/github',
					'/assets/favicon.svg',
					'/assets/dashboard.css',
					'https://ampcode.com/',
					'https://cukup.dev/',
					'https://demo.cukup.dev/',
					'https://github.com/zainfathoni/cukup',
					'https://www.zainfathoni.com/human-attention-is-all-you-need.html',
				]).toContain(destination)
			}
		}

		const levels = [...page.matchAll(/<h([1-6])[\s>]/g)].map((match) => Number(match[1]))
		expect(levels.filter((level) => level === 1)).toHaveLength(1)
		expect(levels[0]).toBe(1)
		for (let index = 1; index < levels.length; index++) {
			expect(levels[index]!).toBeLessThanOrEqual(levels[index - 1]! + 1)
		}
		value.store.close()
	})

	test('serves a local favicon and links it from every dashboard document', async () => {
		const value = fixture()
		const favicon = await value.app.fetch(request('cukup.dev', '/assets/favicon.svg'))
		expect(favicon.status).toBe(200)
		expect(favicon.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
		const markup = await favicon.text()
		expect(markup).toStartWith('<svg')
		// The SVG namespace URI is not a fetch; nothing here loads a remote resource.
		expect(markup).not.toContain('url(')
		expect(markup).not.toContain('href')
		expect(markup).not.toContain('<image')

		const session = await dashboardSession(value.app)
		const signIn = await value.app.fetch(request('cukup.dev', '/'))
		const dashboard = await value.app.fetch(request('cukup.dev', '/app', { headers: { cookie: session } }))
		for (const page of [await signIn.text(), await dashboard.text()]) {
			expect(page).toContain('<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">')
		}
		value.store.close()
	})

	test('paints the authenticated dashboard on the 30-day trend range', async () => {
		const value = fixture()
		const session = await dashboardSession(value.app)
		const dashboard = await value.app.fetch(request('cukup.dev', '/app/history', { headers: { cookie: session } }))
		const html = await dashboard.text()
		expect(html).toContain('data-range="30" data-focus-key="range:30" aria-pressed="true"')
		expect(html).toContain('"preset":30')
		expect(html).not.toContain('data-range="7" data-focus-key="range:7" aria-pressed="true"')
		value.store.close()
	})

	test('keeps sessions and serves updated JavaScript after a dashboard release', async () => {
		const directory = mkdtempSync(join(tmpdir(), 'cukup-dashboard-restart-'))
		temporaryDirectories.push(directory)
		const path = join(directory, 'service.sqlite')
		const create = (serviceStore: ServiceStore, javascript: string) => {
			const dashboard = new DashboardBackend({
				config: configuration(),
				store: serviceStore,
				assets: { css: 'body {}', javascript },
				githubFetch: githubFetch(),
				now: () => now,
			})
			return createApp({
				store: serviceStore,
				apiHostname: 'api.cukup.dev',
				dashboardHostname: 'cukup.dev',
				oidcVerifier: { verify: async () => false },
				now: () => now,
				logger: new ServiceLogger(() => {}),
				dashboard,
			})
		}

		const firstStore = new ServiceStore(path)
		const first = create(firstStore, 'export default 1')
		const session = await dashboardSession(first)
		const script = await first.fetch(request('cukup.dev', '/assets/dashboard.js'))
		const tag = script.headers.get('etag')!
		expect(tag).toBeTruthy()
		firstStore.close()
		const reopened = new ServiceStore(path)
		const app = create(reopened, 'export default 2')
		const updated = await app.fetch(request('cukup.dev', '/assets/dashboard.js', { headers: { 'if-none-match': tag } }))
		expect(updated.status).toBe(200)
		expect(updated.headers.get('etag')).not.toBe(tag)
		expect(await updated.text()).toBe('export default 2')
		const page = await app.fetch(request('cukup.dev', '/app', { headers: { cookie: session } }))
		expect(page.status).toBe(200)
		expect(await page.text()).toContain('Authoritative as of')
		const report = await app.fetch(
			request('cukup.dev', '/dashboard/report', {
				method: 'POST',
				headers: { cookie: session, 'content-type': 'application/json' },
				body: JSON.stringify({ projects: [], executors: [], range: { preset: 7 } }),
			}),
		)
		expect(report.status).toBe(200)
		expect((await report.json() as any).overall.state).toBe('ready')
		reopened.close()
	})
})
