import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './app.ts'
import { parseGroups } from './groups.ts'
import { buildDashboardReport, dashboardSnapshotReader } from './dashboard/report-builder.ts'
import { runnerBinding } from './runner-binding.ts'
import { MAX_CLOCK_SKEW_MS } from './config.ts'
import { ServiceLogger, redactSensitive } from './logger.ts'
import { ServiceStore } from './store.ts'

const now = Date.parse('2026-08-31T05:00:00.000Z')
const source = '7ebc7d16-3945-4e30-b46e-2c288d747f6f'
const session = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const temporaryDirectories: string[] = []

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true })
	}
})

function databasePath(): string {
	const directory = mkdtempSync(join(tmpdir(), 'cukup-service-app-'))
	temporaryDirectories.push(directory)
	return join(directory, 'service.sqlite')
}

function workloadToken(): string {
	return ['eyJhbGciOiJSUzI1NiJ9', 'eyJ1c2VyX2lkIjoiYWxsb3dlZCJ9', 'signature'].join('.')
}

function wireEvent(
	sequence: number,
	kind: 'agent.start' | 'agent.end' = 'agent.start',
	overrides: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		schema_version: 1,
		event_id: `01990b2e-1c00-7000-8000-${String(sequence).padStart(12, '0')}`,
		source_instance_id: source,
		source_sequence: sequence,
		session_id: session,
		kind,
		occurred_at: new Date(now - (15 - sequence * 5) * 60_000).toISOString(),
		...overrides,
	}
}

function fixture(path = databasePath()): {
	store: ServiceStore
	token: string
	logs: string[]
	app: ReturnType<typeof createApp>
} {
	const store = new ServiceStore(path)
	const issued = store.issueBearer(now)
	const logs: string[] = []
	return {
		store,
		token: issued.token,
		logs,
		app: createApp({
			store,
			apiHostname: 'api.cukup.dev',
			dashboardHostname: 'cukup.dev',
			oidcVerifier: { verify: async (value) => value === workloadToken() ? { kind: 'oidc' } : false },
			now: () => now,
			logger: new ServiceLogger((line) => logs.push(line)),
			fleetHostnames: new Set(['workstation-a', 'backup-host']),
		}),
	}
}

function request(
	path: string,
	options: RequestInit & { token?: string; origin?: string } = {},
): Request {
	const { token, origin = 'https://api.cukup.dev', ...init } = options
	const headers = new Headers(init.headers)
	if (token) headers.set('authorization', `Bearer ${token}`)
	return new Request(`${origin}${path}`, { ...init, headers })
}

test('live uploads are scoped, expire without rebuilding history, and cannot reopen ended turns', async () => {
	const store = new ServiceStore(databasePath())
	const app = createApp({ store, apiHostname: 'api.cukup.dev', dashboardHostname: 'cukup.dev', now: () => now,
		logger: new ServiceLogger(() => {}), oidcVerifier: { verify: async id => ({ kind: 'oidc', contributor: { alias: 'lab', namespace: id } }) } })
	const post = (path: string, token: string, body: unknown) => app.fetch(request(`/v1/${path}`, { token, method: 'POST',
		headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
	const snapshot = dashboardSnapshotReader(store)
	const report = (at = now) => buildDashboardReport(store, { projects: [], executors: [], range: { preset: 7 } }, at, undefined, snapshot())
	const fields = { schema_version: 2, project_slug: 'lab' }
	const start = wireEvent(1, 'agent.start', fields)
	const beat = { signals: [{ start_id: start.event_id, state: 'running', observed_ms: now }] }
	try {
		await post('events:batch', 'lab', { events: [start] })
		expect(report().live?.[0].state).toBe('unconfirmed')
		expect((await post('live', 'other', beat)).status).toBe(204)
		expect(report().live?.[0].state).toBe('unconfirmed')
		expect((await post('live', 'lab', beat)).status).toBe(204)
		expect(report(now + 149999).live?.[0].state).toBe('running')
		expect(report(now + 150000).live?.[0].state).toBe('unconfirmed')
		expect(report(now + 899999).live?.[0].state).toBe('unconfirmed')
		expect(report(now + 900000).live).toEqual([{ project: 'lab', state: 'stopped', observed_at: new Date(now).toISOString() }])
		expect(store.events()).toHaveLength(1)
		expect((await app.fetch(request('/v1/live', { token: 'lab' }))).status).toBe(403)
		expect((await post('live', 'lab', { signals: [{ ...beat.signals[0], thread_id: 'private' }] })).status).toBe(400)
		await post('events:batch', 'lab', { events: [wireEvent(2, 'agent.end', fields)] })
		await post('live', 'lab', beat)
		expect(report().live).toEqual([{ project: 'lab', state: 'stopped', observed_at: new Date(now - 300000).toISOString() }])
	} finally { store.close() }
})

test('another machine cannot confirm an owner turn even with the correct start ID', async () => {
	const { store, token, app } = fixture()
	const other = store.issueBearer(now)
	const start = wireEvent(1)
	const post = (path: string, token: string, body: unknown) => app.fetch(request(`/v1/${path}`, {
		method: 'POST', token, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
	}))
	try {
		await post('events:batch', token, { events: [start] })
		const signal = { start_id: String(start.event_id), observed_ms: now, state: 'running' } as const
		expect((await post('live', other.token, { signals: [signal] })).status).toBe(204)
		expect(store.liveSignal(signal.start_id)).toBeUndefined()
		expect((await post('live', token, { signals: [signal] })).status).toBe(204)
		expect(store.liveSignal(signal.start_id)).toEqual(signal)
	} finally { store.close() }
})

test('group plans expose only the authenticated Work group and its Jakarta total today', async () => {
	const now = Date.parse('2026-08-30T17:07:00Z') // Monday 00:07 WIB
	const binding = runnerBinding('second', 'https://api.cukup.dev', 'lab')
	const store = new ServiceStore(databasePath(), new Map([[binding, 'lab']]))
	const runner = store.issueRunner(binding, 'desk')
	const app = createApp({ store, apiHostname: 'api.cukup.dev', dashboardHostname: 'cukup.dev',
		now: () => now, logger: new ServiceLogger(() => {}),
		oidcVerifier: { verify: async id => id === 'owner' ? { kind: 'oidc' } :
			{ kind: 'oidc', contributor: { alias: id, namespace: `account-${id}` } } } })
	const path = '/v1/group-plan?weekStart=2026-12-28'
	const read = (token: string, url = path) => app.fetch(request(url, { token }))
	try {
		expect((await read('studio')).status).toBe(403)
		store.seedGroups(parseGroups([
			{ name: 'Studio', track: 'work', projects: ['studio', 'private'], limit: 'hard',
				minutes: [60, 90, 120, 150, 180, 0, 0], dates: { '2027-01-01': 0 } },
			{ name: 'Research', track: 'work', projects: ['lab'], periods: [
				{ start: '2027-01-01', limit: 'range', minutes: Array(7).fill(30), upper: Array(7).fill(50) }] },
			{ name: 'Games', track: 'play', projects: ['games'] },
			{ name: 'Old', track: 'work', projects: ['old'], archived: true },
		]))
		const fields = { schema_version: 2, project_slug: 'studio' }
		// The turn starts before midnight. Its grace period extends to the read time.
		await app.fetch(request('/v1/events:batch', { token: 'studio', method: 'POST', headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ events: [wireEvent(1, 'agent.start', { ...fields, occurred_at: '2026-08-30T16:59:00.000Z' }),
				wireEvent(2, 'agent.end', { ...fields, occurred_at: '2026-08-30T17:04:00.000Z' })] }) }))
		const dates = ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']
		expect(await (await read('studio')).json()).toEqual({ group: 'Studio', timeZone: 'Asia/Jakarta', weekStart: dates[0],
			days: dates.map((date, i) => ({ date, targetMinutes: [60, 90, 120, 150, 0, 0, 0][i], policyType: 'hard', dayOff: i === 4, restDay: i >= 5 })),
			today: { date: '2026-08-31', recordedMinutes: 7 }, asOf: new Date(now).toISOString() })
		for (const token of ['lab', runner.token]) {
			expect(await (await read(token)).json()).toEqual({ group: 'Research', timeZone: 'Asia/Jakarta', weekStart: dates[0],
				days: dates.map((date, i) => i < 4 ? { date, targetMinutes: null, policyType: null, dayOff: null, restDay: null }
					: { date, targetMinutes: 30, policyType: 'range', dayOff: false, restDay: false }),
				today: { date: '2026-08-31', recordedMinutes: null }, asOf: new Date(now).toISOString() })
		}
		for (const token of ['other', 'games', 'old', 'owner']) expect((await read(token)).status).toBe(403)
		expect((await app.fetch(request(path))).status).toBe(401)
		for (const query of ['', '?weekStart=2026-12-29', '?weekStart=2026-02-30', '?weekStart=2026-12-28&group=Research',
			'?weekStart=2026-12-28&weekStart=2027-01-04', '?weekStart=2026-12-28&alias=lab']) {
			expect((await read('studio', `/v1/group-plan${query}`)).status).toBe(400)
		}
		for (const method of ['POST', 'PUT', 'DELETE']) expect((await app.fetch(request(path, { token: 'studio', method }))).status).toBe(403)
	} finally { store.close() }
})

test('contributors can only upload their alias and cannot collide with other accounts', async () => {
	const binding = runnerBinding('second', 'https://api.cukup.dev', 'lab')
	const aliases = new Map([[binding, 'lab']])
	const store = new ServiceStore(databasePath(), aliases)
	const runner = store.issueRunner(binding, 'desk')
	const app = createApp({ store, apiHostname: 'api.cukup.dev', dashboardHostname: 'cukup.dev',
		now: () => now, logger: new ServiceLogger(() => {}),
		oidcVerifier: { verify: async id => id === 'owner' ? { kind: 'oidc' } :
			{ kind: 'oidc', contributor: { alias: id, namespace: `account-${id}` } } } })
	const upload = async (token: string, events: unknown[]) => {
		const response = await app.fetch(request('/v1/events:batch', { token, method: 'POST',
			headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events }) }))
		const { results } = await response.json() as { results: { status: string }[] }
		return results.map(r => r.status)
	}
	try {
		for (const [method, path] of [['GET', 'summary'], ['GET', 'work-plan'], ['GET', 'groups'], ['PUT', 'groups'],
			['POST', 'groups/days-off'], ['PUT', 'groups/days-off'],
			['PUT', 'executor-profile'], ['DELETE', 'target-overrides/2026-08-31'], ['POST', 'thread-sessions:batch'],
			['PUT', `thread-counting/${'a'.repeat(64)}`], ['POST', 'turn-claims'], ['GET', 'future-route']]) {
			expect((await app.fetch(request(`/v1/${path}`, { method, token: 'lab' }))).status).toBe(403)
			expect((await app.fetch(request(`/v1/${path}`, { method, token: runner.token }))).status).toBe(403)
		}
		expect(store.authenticateBearer(runner.token)).toBeUndefined()
		expect(redactSensitive(runner.token)).not.toContain(runner.token)
		expect(await upload(runner.token, [wireEvent(1), wireEvent(2, 'agent.start', { schema_version: 2, project_slug: 'studio' })]))
			.toEqual(['rejected', 'rejected'])
		expect(await upload('lab', [wireEvent(1), wireEvent(2, 'agent.start', { schema_version: 2, project_slug: 'studio' })]))
			.toEqual(['rejected', 'rejected'])
		for (const id of ['owner', 'lab', 'studio']) {
			const fields = { schema_version: 2, project_slug: id }
			const pair = [wireEvent(1, 'agent.start', fields), wireEvent(2, 'agent.end', fields)]
			expect(await upload(id, pair)).toEqual(['accepted', 'accepted'])
			expect(await upload(id, pair)).toEqual(['duplicate', 'duplicate'])
		}
		expect(store.events()).toHaveLength(6)
		const fields = { schema_version: 2, project_slug: 'lab' }
		const pair = [wireEvent(1, 'agent.start', fields), wireEvent(2, 'agent.end', fields)]
		expect(await upload(runner.token, pair)).toEqual(['accepted', 'accepted'])
		const other = store.issueRunner(binding, 'laptop')
		expect(() => store.issueRunner(binding, 'desk', other.tokenId)).toThrow()
		const rotated = store.issueRunner(binding, 'desk', runner.tokenId)
		const time = async (token: string) => (await app.fetch(request('/v1/time', { token }))).status
		expect(await time(runner.token)).toBe(401)
		expect(await upload(rotated.token, pair)).toEqual(['duplicate', 'duplicate'])
		expect(await upload(other.token, pair)).toEqual(['accepted', 'accepted'])
		expect(store.attributedEvents().filter(event => event.executorLabel === 'desk')).toHaveLength(2)
		expect(store.revokeRunner(rotated.tokenId)).toBeTrue()
		expect(await time(rotated.token)).toBe(401)
		expect(await time(other.token)).toBe(200)
		aliases.clear()
		expect(await time(other.token)).toBe(401)
		const report = await app.fetch(request('/v1/summary', { token: 'owner' }))
		expect(await report.json()).toMatchObject({ daily: { worked_minutes: 10 } })
	} finally { store.close() }
})

test('old claim confirmations stay invalid after undo, restart and intentional reclaim', async () => {
	const path = databasePath()
	let client = fixture(path)
	const key = 'a'.repeat(64)
	const claim = { project: 'studio', account: 'b'.repeat(64), turns: [{ start: now - 2000, end: now - 1000, until: now }] }
	const post = (value: typeof claim | null, revision?: string) => client.app.fetch(request('/v1/turn-claims', {
		token: client.token, method: 'POST', headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ key, claim: value, revision }),
	}))
	const confirm = async (value: typeof claim | null) => {
		const { revision } = await (await post(value)).json()
		expect((await post(value, revision)).status).toBe(200)
		return revision
	}
	try {
		const first = await confirm(claim)
		const undo = await confirm(null)
		client.store.close()
		client = fixture(path)
		expect((await post(claim, first)).status).toBe(409)
		expect(client.store.events()).toHaveLength(0)
		await confirm(claim)
		expect((await post(null, undo)).status).toBe(409)
		expect(client.store.events()).toHaveLength(2)
		await confirm(null)
		expect(client.store.events()).toHaveLength(0)
	} finally { client.store.close() }
})

test('owner previews, backfills and removes only the claimed time, including overlap and counting changes', async () => {
	const { app, store, token, logs } = fixture()
	const key = 'a'.repeat(64)
	const turn = { start: now - 15 * 60_000, end: now - 13 * 60_000, until: now - 8 * 60_000 }
	const claim = { project: 'studio', account: 'b'.repeat(64), turns: [turn] }
	const post = (data: unknown, credential = token, path = 'turn-claims') => app.fetch(request(`/v1/${path}`, {
		token: credential, method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
	}))
	const summary = async () => (await (await app.fetch(request('/v1/summary', { token }))).json()).daily.worked_minutes
	try {
		expect((await post({ key, claim }, workloadToken())).status).toBe(403)
		for (const invalid of [{ ...claim, title: 'private' }, { ...claim, turns: [turn, turn] },
			{ ...claim, turns: [{ ...turn, until: now + 1 }] }, { ...claim, turns: [{ ...turn, text: 'private' }] }]) {
			expect((await post({ key, claim: invalid })).status).toBe(400)
		}
		await post({ events: [wireEvent(1), wireEvent(2, 'agent.end')] }, token, 'events:batch')
		const original = store.events()
		const unlisted = await (await post({ key, claim })).json()
		expect(unlisted).toMatchObject({ configured: false, track: 'play', playDelta: 300_000, workDelta: 0 })
		store.seedGroups(parseGroups([{ name: 'Studio', projects: ['studio'], track: 'work' }]))
		expect((await post({ key, claim, revision: unlisted.revision })).status).toBe(409)
		const overlap = { ...claim, turns: [{ start: now - 120_000, end: now - 60_000, until: now }] }
		expect(await (await post({ key, claim: overlap })).json()).toMatchObject({
			delta: 0, projectDelta: 120_000, workDelta: 120_000, playDelta: 0, track: 'work', configured: true,
		})
		const preview = await (await post({ key, claim })).json()
		expect(preview).toMatchObject({ previous: 0, delta: 300_000, mode: 'normal', workDelta: 420_000 })
		expect(await summary()).toBe(10)
		expect((await post({ key, claim, revision: preview.revision })).status).toBe(200)
		expect(await summary()).toBe(15)
		expect(store.attributedEvents().filter(e => e.projectSlug === 'studio')).toHaveLength(2)
		const report = () => buildDashboardReport(store, { projects: [], executors: [], range: { preset: 7 } }, now)
		const executors = report().executors
		if (executors.state !== 'ready') throw new Error('Missing executor details')
		expect(executors.data.find(e => e.label === 'Claimed turns')).toMatchObject({ credential_state: 'not-applicable' })
		expect(executors.data.find(e => e.label === 'unassigned-executor')).toMatchObject({ credential_state: 'active' })
		const repeat = await (await post({ key, claim })).json()
		expect(repeat).toMatchObject({ previous: 1, delta: 0 })
		await post({ key, claim, revision: repeat.revision })
		expect(store.events()).toHaveLength(4)
		const undo = await (await post({ key, claim: null })).json()
		expect(undo).toMatchObject({ delta: -300_000, projectDelta: -420_000, workDelta: -420_000, playDelta: 0 })
		store.setCountingMode(key, 'excluded')
		expect(await summary()).toBe(10)
		expect((await post({ key, claim: null, revision: undo.revision })).status).toBe(409)
		store.setCountingMode(key, 'no-grace')
		expect(await summary()).toBe(12)
		const removal = await (await post({ key, claim: null })).json()
		expect((await post({ key, claim: null, revision: removal.revision })).status).toBe(200)
		expect(store.events()).toEqual(original)
		expect(report().available_executors).not.toContain('Claimed turns')
		expect(store.countingMode(key)).toBe('no-grace')
		expect(logs.join('')).not.toContain(key)
	} finally { store.close() }
})

test('thread counting requires authentication and owned immutable session links, validates input, and keeps thread keys out of logs', async () => {
	const { app, store, token, logs } = fixture()
	const key = 'a'.repeat(64)
	const otherKey = 'b'.repeat(64)
	const path = `/v1/thread-counting/${key}`
	const send = (url: string, method: string, data?: unknown, credential = token) => app.fetch(request(url, {
		token: credential, method, ...(data === undefined ? {} : {
			headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
		}),
	}))
	const link = { source_instance_id: source, session_id: session, thread_key: key }
	try {
		expect((await app.fetch(request(path))).status).toBe(401)
		expect((await send(path, 'PUT', { mode: 'excluded' }, '')).status).toBe(401)
		expect((await send('/v1/events:batch', 'POST', { events: [wireEvent(1), wireEvent(2, 'agent.end')] })).status).toBe(200)
		expect(await (await send(path, 'GET')).json()).toEqual({ mode: 'normal' })
		for (const body of [{ mode: 'routine' }, { mode: 'excluded', title: 'private' }, {}]) {
			expect((await send(path, 'PUT', body)).status).toBe(400)
		}
		expect((await send('/v1/thread-counting/T-private', 'PUT', { mode: 'excluded' })).status).toBe(400)
		expect((await send(path + '?mode=excluded', 'PUT', { mode: 'excluded' })).status).toBe(400)
		await send(path, 'PUT', { mode: 'excluded' })
		const other = store.issueBearer(now).token
		expect((await send('/v1/thread-sessions:batch', 'POST', { sessions: [link] }, other)).status).toBe(409)
		expect((await send('/v1/thread-sessions:batch', 'POST', { sessions: [link] }, workloadToken())).status).toBe(409)
		expect((await send('/v1/thread-sessions:batch', 'POST', { sessions: [link, { ...link, thread_key: otherKey }] })).status).toBe(409)
		expect((await send('/v1/thread-sessions:batch', 'POST', { sessions: [link, { ...link, session_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }] })).status).toBe(409)
		expect((await (await send('/v1/summary', 'GET')).json()).daily.worked_minutes).toBe(10)
		for (const sessions of [[], Array(101).fill(link), [{ ...link, thread_id: 'T-private' }]]) {
			expect((await send('/v1/thread-sessions:batch', 'POST', { sessions })).status).toBe(400)
		}
		for (let retry = 0; retry < 2; retry++) {
			expect((await send('/v1/thread-sessions:batch', 'POST', { sessions: [link] })).status).toBe(200)
		}
		expect((await (await send('/v1/summary', 'GET')).json()).daily.worked_minutes).toBe(0)
		expect((await send('/v1/thread-sessions:batch', 'POST', { sessions: [{ ...link, thread_key: otherKey }] })).status).toBe(409)
		await send(path, 'PUT', { mode: 'no-grace' })
		expect((await (await send('/v1/summary', 'GET')).json()).daily.worked_minutes).toBe(5)
		await send(path, 'PUT', { mode: 'normal' })
		expect((await (await send('/v1/summary', 'GET')).json()).daily.worked_minutes).toBe(10)
		expect(logs.join('\n')).not.toContain(key)
		expect(logs.join('\n')).not.toContain(otherKey)
	} finally { store.close() }
})

describe('HTTP boundary', () => {
	test('keeps health minimal and protects v1 route knowledge', async () => {
		const value = fixture()
		const health = await value.app.fetch(request('/healthz'))
		expect(health.status).toBe(200)
		expect(await health.json()).toEqual({ ok: true })
		expect([...health.headers.keys()].sort()).toEqual([
			'cache-control',
			'content-type',
			'x-content-type-options',
		])
		const readiness = await value.app.fetch(
			new Request('https://container.internal/up', { headers: { host: 'container.internal' } }),
		)
		expect(readiness.status).toBe(200)
		expect(await readiness.json()).toEqual({ ok: true })

		const unauthenticated = await value.app.fetch(request('/v1/not-real'))
		expect(unauthenticated.status).toBe(401)
		expect(await unauthenticated.json()).toEqual({ error: 'unauthorized' })
		const authenticated = await value.app.fetch(request('/v1/not-real', { token: value.token }))
		expect(authenticated.status).toBe(404)
		expect(await authenticated.json()).toEqual({ error: 'not_found' })
		value.store.close()
	})

	test('serves time to bearer and workload OIDC callers over secure boundaries', async () => {
		const value = fixture()
		for (const token of [value.token, workloadToken()]) {
			const response = await value.app.fetch(request('/v1/time', { token }))
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({ server_time: '2026-08-31T05:00:00.000Z' })
		}
		const insecure = await value.app.fetch(
			request('/v1/time', { token: value.token, origin: 'http://api.cukup.dev' }),
		)
		expect(insecure.status).toBe(400)

		const proxied = createApp({
			store: value.store,
			apiHostname: 'api.cukup.dev',
			dashboardHostname: 'cukup.dev',
			oidcVerifier: { verify: async () => false },
			now: () => now,
			logger: new ServiceLogger(() => {}),
			trustTlsProxy: true,
		})
		const response = await proxied.fetch(
			request('/v1/time', {
				token: value.token,
				origin: 'http://api.cukup.dev',
				headers: { 'x-forwarded-proto': 'https' },
			}),
		)
		expect(response.status).toBe(200)
		value.store.close()
	})

	test('advertises permanent mixed ingestion while defaulting only future starts to v1', async () => {
		const value = fixture()
		const response = await value.app.fetch(request('/v1/capabilities', { token: value.token }))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({
			schema_version: 1,
			accepted_event_schema_versions: [1, 2],
			preferred_new_event_schema_version: 1,
			thread_counting: true,
			live: true,
		})

		const v2Preferred = createApp({
			store: value.store,
			apiHostname: 'api.cukup.dev',
			dashboardHostname: 'cukup.dev',
			oidcVerifier: { verify: async () => false },
			now: () => now,
			logger: new ServiceLogger(() => {}),
			preferredNewEventSchemaVersion: 2,
		})
		const enabled = await v2Preferred.fetch(
			request('/v1/capabilities', { token: value.token }),
		)
		expect((await enabled.json() as any).preferred_new_event_schema_version).toBe(2)
		value.store.close()
	})

	test('binds a physical executor profile idempotently without exposing labels in errors or logs', async () => {
		const value = fixture()
		const bind = (token: string, body: unknown) =>
			value.app.fetch(
				request('/v1/executor-profile', {
					method: 'PUT',
					token,
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body),
				}),
			)

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const response = await bind(value.token, { hostname: 'workstation-a' })
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({ executor_label: 'workstation-a' })
		}
		const mismatch = await bind(value.token, { hostname: 'backup-host' })
		expect(mismatch.status).toBe(409)
		expect(await mismatch.json()).toEqual({ error: 'executor_profile_conflict' })

		const second = value.store.issueBearer(now + 1)
		const duplicate = await bind(second.token, { hostname: 'workstation-a' })
		expect(duplicate.status).toBe(409)
		expect(await duplicate.json()).toEqual({ error: 'executor_profile_conflict' })
		const unrecognized = await bind(second.token, { hostname: 'unknown-machine' })
		expect(unrecognized.status).toBe(422)
		expect(await unrecognized.json()).toEqual({ error: 'invalid_executor_profile' })
		const extra = await bind(second.token, { hostname: 'backup-host', extra: true })
		expect(extra.status).toBe(422)

		const oidc = await bind(workloadToken(), { hostname: 'backup-host' })
		expect(oidc.status).toBe(403)
		expect(await oidc.json()).toEqual({ error: 'physical_bearer_required' })
		for (const label of ['workstation-a', 'backup-host', 'unknown-machine']) {
			expect(value.logs.join('\n')).not.toContain(label)
		}
		value.store.close()
	})

	test('requires a bound physical profile for v2 while OIDC derives amp-orb', async () => {
		const value = fixture()
		const upload = (token: string, event: Record<string, unknown>) =>
			value.app.fetch(
				request('/v1/events:batch', {
					method: 'POST',
					token,
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ events: [event] }),
				}),
			)
		const v2 = wireEvent(1, 'agent.start', { schema_version: 2, project_slug: 'cukup' })
		expect(await (await upload(value.token, v2)).json()).toEqual({
			results: [{ event_id: v2.event_id, status: 'rejected' }],
		})
		await value.app.fetch(
			request('/v1/executor-profile', {
				method: 'PUT',
				token: value.token,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ hostname: 'workstation-a' }),
			}),
		)
		expect(await (await upload(value.token, v2)).json()).toEqual({
			results: [{ event_id: v2.event_id, status: 'accepted' }],
		})

		const oidcV2 = wireEvent(1, 'agent.start', {
			schema_version: 2,
			project_slug: 'cukup',
			event_id: '01990b2e-1c00-7000-8000-000000000099',
			source_instance_id: 'ca3dfd5f-823b-4339-aefd-ade5f762b6f7',
		})
		expect((await (await upload(workloadToken(), oidcV2)).json() as any).results[0].status).toBe(
			'accepted',
		)
		expect(value.store.attributedEvents().map((event) => event.executorLabel)).toEqual([
			'workstation-a',
			'amp-orb',
		])
		const summary = await value.app.fetch(request('/v1/summary', { token: value.token }))
		expect((await summary.json() as any).schema_version).toBe(1)
		value.store.close()
	})

	test('returns accepted, duplicate, conflicted, and rejected records in one partial result', async () => {
		const value = fixture()
		const accepted = wireEvent(1)
		const response = await value.app.fetch(
			request('/v1/events:batch', {
				method: 'POST',
				token: value.token,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					events: [
						accepted,
						accepted,
						{ ...accepted, session_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
						wireEvent(1, 'agent.start', {
							event_id: '01990b2e-1c00-7000-8000-000000000099',
						}),
						wireEvent(2, 'agent.end', { prompt: 'must never persist' }),
						wireEvent(2, 'agent.end', {
							occurred_at: new Date(now + MAX_CLOCK_SKEW_MS + 1).toISOString(),
						}),
						{ event_id: '01990b2e-1c00-7000-8000-000000000007' },
					],
				}),
			}),
		)
		expect(response.status).toBe(200)
		const body = (await response.json()) as { results: Array<Record<string, unknown>> }
		expect(body.results.map((result) => result.status)).toEqual([
			'accepted',
			'duplicate',
			'conflict',
			'conflict',
			'rejected',
			'rejected',
			'rejected',
		])
		expect(Object.keys(body)).toEqual(['results'])
		expect(body.results).toHaveLength(7)
		for (const result of body.results) expect(Object.keys(result).sort()).toEqual(['event_id', 'status'])
		expect(value.store.events()).toHaveLength(1)
		value.store.close()
	})

	test('returns the authoritative daily and weekly summary', async () => {
		const value = fixture()
		await value.app.fetch(
			request('/v1/events:batch', {
				method: 'POST',
				token: value.token,
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ events: [wireEvent(1), wireEvent(2, 'agent.end')] }),
			}),
		)
		const response = await value.app.fetch(request('/v1/summary', { token: value.token }))
		// 04:50–04:55 plus ten-minute grace is clipped at the 05:00 as_of: ten minutes.
		expect(await response.json()).toEqual({
			schema_version: 1,
			as_of: '2026-08-31T05:00:00.000Z',
			daily: {
				status: 'UNDER',
				worked_minutes: 10,
				target_minutes: 480,
				difference_minutes: 470,
			},
			weekly: {
				status: 'UNDER',
				worked_minutes: 10,
				target_minutes: 2400,
				difference_minutes: 2390,
			},
		})
		for (const query of ['track=', 'track=Work', 'track=work&track=play', 'track=all&project=private-label']) {
			const invalid = await value.app.fetch(request(`/v1/summary?${query}`, { token: value.token }))
			expect(invalid.status).toBe(400)
		}
		expect((await value.app.fetch(request('/v1/summary?track=work'))).status).toBe(401)
		expect((await value.app.fetch(request('/v1/summary?track=work', { token: value.token, method: 'POST' }))).status).toBe(405)
		expect(value.logs.join('\n')).not.toContain('private-label')
		value.store.close()
	})

	test('sets full- and half-day targets and clears them for bearer and workload callers', async () => {
		const value = fixture()
		const date = '2026-08-31'
		const put = (token: string, body: unknown) =>
			value.app.fetch(
				request(`/v1/target-overrides/${date}`, {
					method: 'PUT',
					token,
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body),
				}),
			)

		for (const token of [value.token, workloadToken()]) {
			const response = await put(token, { target_minutes: 0 })
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({ date, target_minutes: 0 })
		}
		expect(value.store.targetOverrides()).toEqual(new Map([[date, 0]]))
		expect(value.store.events()).toEqual([])

		const dayOff = await value.app.fetch(request('/v1/summary', { token: value.token }))
		expect(await dayOff.json()).toEqual({
			schema_version: 1,
			as_of: '2026-08-31T05:00:00.000Z',
			daily: {
				status: 'COMPLETE',
				worked_minutes: 0,
				target_minutes: 0,
				difference_minutes: 0,
			},
			weekly: {
				status: 'UNDER',
				worked_minutes: 0,
				target_minutes: 1_920,
				difference_minutes: 1_920,
			},
		})

		for (const token of [workloadToken(), value.token]) {
			const response = await put(token, { target_minutes: 240 })
			expect(response.status).toBe(200)
			expect(await response.json()).toEqual({ date, target_minutes: 240 })
		}
		expect(value.store.targetOverrides()).toEqual(new Map([[date, 240]]))
		expect(value.store.events()).toEqual([])
		const halfDay = await value.app.fetch(request('/v1/summary', { token: value.token }))
		expect(await halfDay.json()).toEqual({
			schema_version: 1,
			as_of: '2026-08-31T05:00:00.000Z',
			daily: {
				status: 'UNDER',
				worked_minutes: 0,
				target_minutes: 240,
				difference_minutes: 240,
			},
			weekly: {
				status: 'UNDER',
				worked_minutes: 0,
				target_minutes: 2_160,
				difference_minutes: 2_160,
			},
		})

		for (const token of [workloadToken(), value.token]) {
			const response = await value.app.fetch(
				request(`/v1/target-overrides/${date}`, { method: 'DELETE', token }),
			)
			expect(response.status).toBe(204)
			expect(await response.text()).toBe('')
		}
		const restored = await value.app.fetch(request('/v1/summary', { token: value.token }))
		const restoredBody = (await restored.json()) as any
		expect(restoredBody.schema_version).toBe(1)
		expect(restoredBody.daily).toMatchObject({ status: 'UNDER', target_minutes: 480 })
		expect(restoredBody.weekly.target_minutes).toBe(2_400)

		for (const [path, method, body, status] of [
			[`/v1/target-overrides/2026-02-29`, 'PUT', { target_minutes: 0 }, 400],
			[`/v1/target-overrides/${date}?reason=private`, 'PUT', { target_minutes: 0 }, 400],
			[`/v1/target-overrides/${date}`, 'PUT', { target_minutes: 0, reason: 'private' }, 400],
			[`/v1/target-overrides/${date}`, 'PUT', { target_minutes: 1 }, 400],
			[`/v1/target-overrides/${date}`, 'PUT', { target_minutes: 480 }, 400],
			[`/v1/target-overrides/${date}`, 'DELETE', { target_minutes: 0 }, 400],
			[`/v1/target-overrides/${date}`, 'GET', undefined, 405],
		] as const) {
			const response = await value.app.fetch(
				request(path, {
					method,
					token: value.token,
					...(body === undefined
						? {}
						: {
								headers: { 'content-type': 'application/json' },
								body: JSON.stringify(body),
							}),
				}),
			)
			expect(response.status).toBe(status)
			expect(await response.json()).toEqual({
				error: status === 405 ? 'method_not_allowed' : 'invalid_request',
			})
		}
		const logs = value.logs.join('\n')
		expect(logs).toContain('/v1/target-overrides/:date')
		expect(logs).not.toContain(date)
		expect(logs).not.toContain('2026-02-29')
		expect(logs).not.toContain('reason')
		expect(logs).not.toContain('target_minutes')
		value.store.close()
	})

	test('rejects malformed Work plan reads and logs no requested date', async () => {
		const value = fixture()
		for (const [path, method, status] of [
			['/v1/work-plan', 'GET', 400],
			['/v1/work-plan?week=2027-02-29', 'GET', 400],
			['/v1/work-plan?week=2026-12-07&track=play', 'GET', 400],
			['/v1/work-plan?week=2026-12-07', 'PUT', 405],
		] as const) {
			const response = await value.app.fetch(request(path, { method, token: value.token }))
			expect(response.status).toBe(status)
		}
		const ok = await value.app.fetch(request('/v1/work-plan?week=2026-12-07', { token: workloadToken() }))
		expect(ok.status).toBe(200)
		expect(value.store.targetOverrides()).toEqual(new Map())
		const logs = value.logs.join('\n')
		expect(logs).toContain('"path":"/v1/work-plan"')
		expect(logs).not.toContain('2026-12-07')
		value.store.close()
	})

	test('uses generic request and internal error responses without credential leakage', async () => {
		const value = fixture()
		const wrongMethod = await value.app.fetch(
			request('/v1/time', { method: 'POST', token: value.token }),
		)
		expect(wrongMethod.status).toBe(405)
		expect(wrongMethod.headers.get('allow')).toBe('GET')
		expect(await wrongMethod.json()).toEqual({ error: 'method_not_allowed' })

		const wrongMediaType = await value.app.fetch(
			request('/v1/events:batch', {
				method: 'POST',
				token: value.token,
				headers: { 'content-type': 'application/json-patch+json' },
				body: '{}',
			}),
		)
		expect(wrongMediaType.status).toBe(415)
		expect(await wrongMediaType.json()).toEqual({ error: 'unsupported_media_type' })

		const oversized = await value.app.fetch(
			request('/v1/events:batch', {
				method: 'POST',
				token: value.token,
				headers: { 'content-type': 'application/json', 'content-length': '1048577' },
				body: '{}',
			}),
		)
		expect(oversized.status).toBe(413)
		expect(await oversized.json()).toEqual({ error: 'payload_too_large' })

		const invalid = await value.app.fetch(
			request('/v1/events:batch', {
				method: 'POST',
				token: value.token,
				headers: { 'content-type': 'application/json' },
				body: '{',
			}),
		)
		expect(invalid.status).toBe(400)
		expect(await invalid.json()).toEqual({ error: 'invalid_request' })

		value.store.close()
		const failed = await value.app.fetch(request('/v1/time', { token: value.token }))
		expect(failed.status).toBe(500)
		expect(await failed.json()).toEqual({ error: 'internal_error' })
		expect(value.logs.join('\n')).not.toContain(value.token)
	})
})

test('persists authenticated ingestion across a clean store restart', async () => {
	const path = databasePath()
	const first = fixture(path)
	await first.app.fetch(
		request('/v1/events:batch', {
			method: 'POST',
			token: first.token,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ events: [wireEvent(1)] }),
		}),
	)
	await first.app.fetch(
		request('/v1/target-overrides/2026-08-31', {
			method: 'PUT',
			token: first.token,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ target_minutes: 0 }),
		}),
	)
	await first.app.fetch(
		request('/v1/target-overrides/2026-08-31', {
			method: 'PUT',
			token: first.token,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ target_minutes: 240 }),
		}),
	)
	expect(first.store.events()).toHaveLength(1)
	first.store.close()

	const reopened = new ServiceStore(path)
	const app = createApp({
		store: reopened,
		apiHostname: 'api.cukup.dev',
		dashboardHostname: 'cukup.dev',
		oidcVerifier: { verify: async () => false },
		now: () => now,
		logger: new ServiceLogger(() => {}),
	})
	const response = await app.fetch(request('/v1/summary', { token: first.token }))
	expect(response.status).toBe(200)
	expect((await response.json() as any).daily).toMatchObject({
		status: 'UNDER',
		worked_minutes: 10,
		target_minutes: 240,
		difference_minutes: 230,
	})
	reopened.close()
})

test('redacts credentials and OIDC claims and never persists workload identity', async () => {
	const token = ['cukup_v1_', 'abcdefghijklmnopqrstuvwxyz', 'ABCDEFGHIJKLMNOPQ'].join('')
	const jwt = workloadToken()
	const serialized = JSON.stringify(
		redactSensitive({
			authorization: `Bearer ${token}`,
			message: `failed for ${token} and ${jwt}`,
			claims: { user_id: 'private', thread_id: 'T-private' },
		}),
	)
	for (const forbidden of [token, jwt, 'private']) expect(serialized).not.toContain(forbidden)
	expect(serialized).toContain('[REDACTED]')

	const path = databasePath()
	const value = fixture(path)
	const response = await value.app.fetch(
		request('/v1/events:batch', {
			method: 'POST',
			token: jwt,
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ events: [wireEvent(1)] }),
		}),
	)
	expect(response.status).toBe(200)
	value.store.close()
	const databaseBytes = readFileSync(path)
	for (const forbidden of [jwt, 'allowed', 'user_id', 'thread_id']) {
		expect(databaseBytes.includes(Buffer.from(forbidden))).toBeFalse()
	}
	expect(value.logs.join('\n')).not.toContain(jwt)
})
