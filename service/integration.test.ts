import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { readWorkHoursStatus, readWorkPlan } from '../plugin/status.ts'
import { createLocalStack } from './fixture.ts'

test('status reads service totals for configured Work projects without delivering pending local evidence', async () => {
	const stack = createLocalStack({ workProjects: new Set(['client-portal', 'docs']) })
	const { pluginStore, serviceStore, client, sync, nowMs } = stack
	try {
		const principal = serviceStore.authenticateBearer(stack.token)!
		if (principal.kind !== 'bearer') throw new Error('Expected a fixture bearer')
		serviceStore.bindExecutorLabel(principal.tokenId, 'synthetic-machine')
		for (const [index, [projectSlug, start, end]] of ([
			['client-portal', 180, 150], ['docs', 165, 135], ['client-portal-extra', 150, 90], [null, 45, 30],
		] as const).entries()) {
			const messageId = String(index)
			pluginStore.record(
				{ threadId: 'T-synthetic', messageId, kind: 'start', atMs: nowMs - start * 60_000 },
				undefined,
				projectSlug === null ? { schemaVersion: 1, projectSlug: null } : { schemaVersion: 2, projectSlug },
			)
			pluginStore.recordEndIfStarted({ threadId: 'T-synthetic', messageId, kind: 'end', status: 'done', atMs: nowMs - end * 60_000 })
		}
		await sync.runNow()
		pluginStore.record({ threadId: 'T-synthetic', messageId: 'pending', kind: 'start', atMs: nowMs - 20 * 60_000 }, undefined, { schemaVersion: 2, projectSlug: 'client-portal' })
		pluginStore.recordEndIfStarted({ threadId: 'T-synthetic', messageId: 'pending', kind: 'end', status: 'done', atMs: nowMs - 5 * 60_000 })
		const pluginDatabase = new Database(stack.pluginPath, { readonly: true })
		const serviceDatabase = new Database(stack.servicePath, { readonly: true })
		try {
			const pluginBefore = pluginDatabase.serialize()
			const serviceBefore = serviceDatabase.serialize()
			for (const track of ['work', 'play', 'all'] as const) {
				const text = await readWorkHoursStatus({
					client, track,
					tokenProvider: { getToken: async () => stack.token },
					store: pluginStore,
					trackingGap: () => sync.trackingGap(),
					now: () => nowMs,
				})
				expect(text).toStartWith('AUTHORITATIVE')
				expect(text).toContain(`Track: ${track}`)
				if (track === 'work') {
					expect(text).toContain('Today: UNDER · 55m / 8h 00m · 7h 05m remaining')
					expect(text).toContain('Week: UNDER · 55m / 40h 00m · 39h 05m remaining')
				} else if (track === 'play') {
					expect(text).toContain('Today: WITHIN · 1h 35m · soft limit 3h 00m · upper limit 4h 00m · 1h 25m below soft limit')
					expect(text).toContain('Week: WITHIN · 1h 35m · soft limit 21h 00m · upper limit 28h 00m · 19h 25m below soft limit')
				} else {
					expect(text).toContain('Today: WITHIN · 2h 05m · soft limit 11h 00m · upper limit 12h 00m')
					expect(text).toContain('Week: WITHIN · 2h 05m · soft limit 61h 00m · upper limit 68h 00m · 58h 55m below soft limit')
				}
				expect(text).toContain('pending 2')
			}
			expect(serviceStore.events()).toHaveLength(8)
			expect((await client.fetchSummary(stack.token)).daily).toEqual({ status: 'UNDER', worked_minutes: 125, target_minutes: 480, difference_minutes: 355 })
			expect(pluginDatabase.serialize()).toEqual(pluginBefore)
			expect(serviceDatabase.serialize()).toEqual(serviceBefore)
		} finally {
			pluginDatabase.close()
			serviceDatabase.close()
		}
	} finally {
		await stack.close()
	}
})

test('track status preserves weekend goals and exact-date overrides', async () => {
	for (const [date, override, workGoal, allLimit, workWeekGoal, allWeekLimit] of [
		['2026-08-30', undefined, 0, 180, 2_400, 3_660],
		['2026-08-31', 240, 240, 420, 2_160, 3_420],
	] as const) {
		const stack = createLocalStack({ nowMs: Date.parse(`${date}T05:00:00.000Z`) })
		try {
			if (override !== undefined) stack.serviceStore.putTargetOverride(date, override, stack.nowMs)
			for (const track of ['work', 'play', 'all'] as const) {
				const summary = await stack.client.fetchTrackSummary(stack.token, track)
				expect(summary.daily.target_minutes).toBe(track === 'work' ? workGoal : track === 'play' ? 180 : allLimit)
				expect(summary.weekly.target_minutes).toBe(track === 'work' ? workWeekGoal : track === 'play' ? 1260 : allWeekLimit)
			}
			const text = await readWorkHoursStatus({
				client: stack.client, tokenProvider: { getToken: async () => stack.token },
				store: stack.pluginStore, trackingGap: () => undefined, now: () => stack.nowMs,
			})
			expect(text).toContain(workGoal === 0 ? 'Today: NO SCHEDULED GOAL · 0m unplanned Work' : 'Today: UNDER · 0m / 4h 00m · 4h 00m remaining')
		} finally {
			await stack.close()
		}
	}
})

test('optional timelines map each track to five-minute Jakarta blocks', async () => {
	const midnight = Date.parse('2026-08-30T17:00:00Z')
	const stack = createLocalStack({ nowMs: midnight + 12 * 60 * 60_000, workProjects: new Set(['client']) })
	try {
		const principal = stack.serviceStore.authenticateBearer(stack.token)!
		if (principal.kind !== 'bearer') throw new Error('Expected a fixture bearer')
		stack.serviceStore.bindExecutorLabel(principal.tokenId, 'synthetic-machine')
		for (const [i, [start, end]] of ([[-40, -25], [-4, 3], [2, 10], [37, 43], [105, 110]] as const).entries()) {
			const messageId = String(i)
			stack.pluginStore.record({ threadId: 'T-timeline', messageId, kind: 'start', atMs: midnight + start * 60_000 },
				undefined, { schemaVersion: 2, projectSlug: i === 1 || i === 3 ? 'client' : 'personal' })
			stack.pluginStore.recordEndIfStarted({ threadId: 'T-timeline', messageId, kind: 'end', status: 'done', atMs: midnight + end * 60_000 })
		}
		await stack.sync.runNow()
		stack.serviceStore.putTargetOverride('2026-08-31', 240, stack.nowMs)
		stack.serviceStore.putTargetOverride('2026-09-02', 0, stack.nowMs)
		stack.serviceStore.putTargetOverride('2026-09-07', 0, stack.nowMs)
		const summary = await stack.client.fetchTrackSummary(stack.token, 'all', true)
		// Ten-minute grace gives 00:00–00:20, 00:37–00:53, and 01:45–02:00.
		expect(summary.daily.worked_minutes).toBe(51)
		expect(summary.daily_activity).toBe('1111' + '0'.repeat(3) + '1111' + '0'.repeat(10) + '111' + '0'.repeat(264))
		const work = await stack.client.fetchTrackSummary(stack.token, 'work', true)
		expect(work.daily_activity).toBe('111' + '0'.repeat(4) + '1111' + '0'.repeat(277))
		expect(work.workweek).toBe('10200')
		expect(summary).not.toHaveProperty('workweek')
		expect(await stack.client.fetchTrackSummary(stack.token, 'work')).not.toHaveProperty('workweek')
		expect((await stack.client.fetchTrackSummary(stack.token, 'play', true)).daily_activity).toBe('1111' + '0'.repeat(17) + '111' + '0'.repeat(264))
		expect(await stack.client.fetchTrackSummary(stack.token, 'all')).not.toHaveProperty('daily_activity')
	} finally {
		await stack.close()
	}
})

test('plugin migrates and converges delayed legacy evidence through the service contract', async () => {
	const nowMs = Date.parse('2026-08-31T05:00:00.000Z')
	const startedAtMs = nowMs - 24 * 60 * 60 * 1_000
	const stack = createLocalStack({
		nowMs,
		seedPluginDatabase(pluginPath) {
			const legacy = new Database(pluginPath, { create: true })
			legacy.exec(`
				CREATE TABLE events (
					event_key TEXT PRIMARY KEY,
					thread_id TEXT NOT NULL,
					message_id TEXT NOT NULL,
					kind TEXT NOT NULL,
					at_ms INTEGER NOT NULL,
					status TEXT
				);
				CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			`)
			legacy
				.query('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)')
				.run('legacy-start', 'T-private', 'M-private', 'start', startedAtMs, null)
			legacy
				.query('INSERT INTO events VALUES (?, ?, ?, ?, ?, ?)')
				.run('legacy-end', 'T-private', 'M-private', 'end', startedAtMs + 30 * 60_000, 'done')
			legacy.close()
		},
	})
	const { pluginStore, serviceStore, sync } = stack

	try {
		expect(pluginStore.pendingEvents(10)).toEqual([
			expect.objectContaining({
				event_id: expect.stringMatching(/^[0-9a-f-]{14}5/),
				session_id: expect.stringMatching(/^[0-9a-f-]{14}5/),
			}),
			expect.objectContaining({
				event_id: expect.stringMatching(/^[0-9a-f-]{14}5/),
				session_id: expect.stringMatching(/^[0-9a-f-]{14}5/),
			}),
		])
		expect(await sync.runNow()).toEqual({ authoritativeSummary: true })
		expect(pluginStore.outboxCounts()).toEqual({ pending: 0, conflict: 0, rejected: 0 })
		expect(serviceStore.events()).toHaveLength(2)
		expect(pluginStore.cachedSummary()?.summary.as_of).toBe('2026-08-31T05:00:00.000Z')

		expect(await sync.runNow()).toEqual({ authoritativeSummary: true })
		expect(serviceStore.events()).toHaveLength(2)
	} finally {
		await stack.close()
	}
})

test('the local stack needs no ambient credential, token file, or service URL', async () => {
	const removed = ['CUKUP_TOKEN_FILE', 'CUKUP_SERVICE_URL', 'CUKUP_DATABASE_PATH'] as const
	const previous = new Map(removed.map((name) => [name, process.env[name]]))
	for (const name of removed) delete process.env[name]

	try {
		const stack = createLocalStack()
		try {
			expect(stack.token).toMatch(/^cukup_v1_/)
			expect(stack.pluginPath.startsWith(stack.directory)).toBe(true)
			expect(stack.servicePath.startsWith(stack.directory)).toBe(true)
			expect(await stack.sync.runNow()).toEqual({ authoritativeSummary: true })
			await expect(stack.client.fetchSummary('header.payload.signature')).rejects.toThrow(
				'Cukup authentication was rejected.',
			)
		} finally {
			await stack.close()
		}
	} finally {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name]
			else process.env[name] = value
		}
	}
})

test('the local stack removes temporary state when setup fails', () => {
	let directory: string | undefined

	expect(() =>
		createLocalStack({
			seedPluginDatabase(pluginPath) {
				directory = pluginPath.replace(/\/plugin\/state\.sqlite$/, '')
				throw new Error('seed failed')
			},
		}),
	).toThrow('seed failed')

	expect(directory).toBeDefined()
	expect(existsSync(directory!)).toBe(false)
})

test('the Work plan reads the target of each day in a future week without changing state', async () => {
	const stack = createLocalStack()
	try {
		for (const [date, minutes] of [
			['2026-12-27', 240], ['2026-12-31', 240], ['2027-01-01', 0], ['2027-01-02', 240], ['2027-01-04', 0],
		] as const) stack.serviceStore.putTargetOverride(date, minutes, stack.nowMs)
		const serviceDatabase = new Database(stack.servicePath, { readonly: true })
		try {
			const before = serviceDatabase.serialize()
			const read = (date: string) => readWorkPlan({ client: stack.client, tokenProvider: { getToken: async () => stack.token }, date })
			expect(await read('2027-01-02')).toBe([
				'AUTHORITATIVE · Work plan 2026-W53 · 2026-12-28 (Monday) through 2027-01-03 (Sunday), Asia/Jakarta · as_of 2026-08-31T05:00:00.000Z',
				'- Mon 2026-12-28: 8h 00m · default target',
				'- Tue 2026-12-29: 8h 00m · default target',
				'- Wed 2026-12-30: 8h 00m · default target',
				'- Thu 2026-12-31: 4h 00m · half day',
				'- Fri 2027-01-01: 0m · full day off',
				'- Sat 2027-01-02: 4h 00m · half day',
				'- Sun 2027-01-03: 0m · no scheduled goal (default)',
				'Week total: 32h 00m. It is the sum of the daily targets above.',
				'Targets only: recorded Working Time is not included. Use work_hours_update_days_off to change a day. No targets were changed.',
			].join('\n'))
			const w50 = await read('2026-12-09')
			expect(w50).toStartWith('AUTHORITATIVE · Work plan 2026-W50 · 2026-12-07 (Monday) through 2026-12-13 (Sunday)')
			expect(w50).toContain('Week total: 40h 00m.')
			expect(serviceDatabase.serialize()).toEqual(before)
		} finally {
			serviceDatabase.close()
		}
	} finally {
		await stack.close()
	}
})
