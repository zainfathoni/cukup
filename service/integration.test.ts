import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readWorkHoursStatus, readWorkPlan } from '../plugin/status.ts'
import { WorkHoursStore, threadCountingKey } from '../plugin/store.ts'
import { SyncEngine } from '../plugin/sync.ts'
import { buildDashboardReport } from './dashboard/report-builder.ts'
import { createLocalStack } from './fixture.ts'
import { configuredProjectRules, parseGroups, policyOn } from './groups.ts'

test('closing an open schedule keeps exceptions effective in the replacement', async () => {
	const stack = createLocalStack()
	try {
		const group = { name: 'Studio', track: 'work', projects: ['studio'] }
		const dates = { '2026-10-01': 0, '2026-10-02': 240 }
		const first = { start: '2026-09-01', limit: 'minimum', minutes: Array(7).fill(480), dates }
		stack.serviceStore.seedGroups(parseGroups([{ ...group, periods: [first] }]))
		const closed = { ...first, end: '2026-09-30' }
		const save = (periods: unknown[]) => stack.serviceStore.saveGroup({ revision: 1, index: 0, group: { ...group, periods } })
		expect(save([closed]).status).toBe(400)
		expect(save([closed, { ...first, start: '2026-10-01', dates: { '2026-10-01': 0 } }]).status).toBe(400)
		expect(save([closed, { ...first, start: '2026-10-01' }]).status).toBe(200)
		const saved = stack.serviceStore.groupSettings()!.groups[0]!
		expect(policyOn(saved, '2026-10-01')?.state).toBe('Day off')
		expect(policyOn(saved, '2026-10-02')?.minutes).toBe(240)
	} finally { await stack.close() }
})

test('legacy Play targets stay readable and inactive across unrelated saves', async () => {
	const stack = createLocalStack()
	try {
		const settings = parseGroups([{ name: 'Play', track: 'play', projects: ['game'] }])
		const minutes = Array(7).fill(60)
		settings.groups[0]!.periods = [
			{ start: '2026-01-01', end: '2026-01-31', limit: 'range', minutes, upper: Array(7).fill(120) },
			{ start: '2026-02-01', limit: 'minimum', minutes },
		]
		const store = stack.serviceStore
		store.seedGroups(settings)
		expect(policyOn(store.groupSettings()!.groups[0]!, '2026-10-01')).toBeUndefined()
		expect(store.saveGroup({ revision: 1, index: 1, group: { name: 'Work', projects: [], track: 'work' } }).status).toBe(200)
		expect(store.groupSettings()!.groups[0]!.periods).toEqual(settings.groups[0]!.periods)
		const group = store.groupSettings()!.groups[0]!
		group.periods![0] = { start: '2026-01-01', end: '2026-01-31', limit: 'soft', minutes }
		expect(store.saveGroup({ revision: 2, index: 0, group }, true).status).toBe(200)
		group.periods![1]!.minutes = Array(7).fill(30)
		expect(store.saveGroup({ revision: 3, index: 0, group }, true).status).toBe(400)
		group.periods![1]!.limit = 'hard'
		expect(store.saveGroup({ revision: 3, index: 0, group }, true).status).toBe(200)
	} finally { await stack.close() }
})

test('dated commitments survive editor changes and report past days off to Amp', async () => {
	const stack = createLocalStack()
	const { serviceStore, client, token } = stack
	try {
		const group = { name: 'Studio', track: 'work', projects: ['studio'] }
		const period = { start: '2025-09-01', end: '2025-09-03', limit: 'minimum', minutes: [480,480,480,480,480,0,0], dates: { '2025-09-02': 0 } }
		serviceStore.seedGroups(parseGroups([{ ...group, periods: [period] }]))
		expect(serviceStore.saveGroup({ index: 0, revision: 1, group }).status).toBe(400)
		const later = { ...period, start: '2025-10-01', end: '2025-10-31', dates: {} }
		const save = (periods: unknown[]) => serviceStore.saveGroup({ index: 0, revision: 1, group: { ...group, periods } })
		expect(save([later]).status).toBe(400)
		expect(save([{ ...period, dates: {} }, later]).status).toBe(400)
		expect(save([period, later]).status).toBe(200)
		for (const limit of ['minimum', 'range']) {
			expect(() => parseGroups([{ ...group, track: 'play', periods: [{ ...period, limit }] }])).toThrow('Play')
		}
		const plan = await readWorkPlan({ client, tokenProvider: { getToken: async () => token }, date: period.start })
		expect(plan).toContain('minimum 8h 00m · Day off · minimum 8h 00m · No commitment')
		expect(parseGroups([{ ...group, periods: [period] }], period.end).groups[0]!.archived).toBe(false)
		expect(parseGroups([{ ...group, periods: [period] }], '2025-09-04').groups[0]!.archived).toBe(true)
	} finally { await stack.close() }
})

test('group changes reach Amp status without resetting time or applying a legacy goal', async () => {
	const stack = createLocalStack()
	const { client, pluginStore, serviceStore, sync, token, nowMs } = stack
	const tokenProvider = { getToken: async () => token }
	const group = { name: 'Studio', track: 'work', projects: ['studio'], limit: 'hard', minutes: [120, 0, 0, 0, 0, 60, 30] }
	try {
		expect(() => configuredProjectRules(stack.servicePath, join(stack.directory, 'missing.json'))).toThrow()
		expect(() => configuredProjectRules(stack.servicePath, import.meta.path)).toThrow()
		serviceStore.seedGroups(parseGroups([group]))
		pluginStore.record({ threadId: 'T-one', messageId: 'one', kind: 'start', atMs: nowMs - 140 * 60000 }, undefined, { schemaVersion: 2, projectSlug: 'studio' })
		pluginStore.recordEndIfStarted({ threadId: 'T-one', messageId: 'one', kind: 'end', status: 'done', atMs: nowMs - 30 * 60000 })
		await sync.runNow()
		const status = (track: 'work' | 'play') => readWorkHoursStatus({ client, tokenProvider, track, store: pluginStore, trackingGap: () => undefined, now: () => nowMs })
		expect(await status('work')).toContain('WARNING: 5m over the limit')
		expect(await readWorkPlan({ client, tokenProvider, date: '2026-09-06' })).toContain('Off · 1h 00m · 30m')
		const play = { ...group, track: 'play', limit: 'soft', dates: { '2026-08-31': 0 } }
		await client.saveGroup(token, { revision: 1, index: 0, group: play })
		serviceStore.seedGroups(parseGroups([group]))
		expect(await status('play')).toContain('Reminder: 2h 05m over the limit')
		expect(await status('work')).not.toContain('Studio')
		await client.saveGroup(token, { revision: 2, index: 0, group: { ...play, archived: true } })
		expect((await client.fetchTrackSummary(token, 'play')).daily.worked_minutes).toBe(0)
		expect((await client.fetchTrackSummary(token, 'all')).daily.worked_minutes).toBe(125)
	} finally { await stack.close() }
})

test('thread settings recalculate linked history, preserve overlap and raw evidence, and follow a thread across installations', async () => {
	const stack = createLocalStack()
	const { pluginStore, serviceStore, client, token, nowMs } = stack
	const minute = 60_000
	const base = nowMs - 240 * minute
	const legacySync = new SyncEngine({ store: pluginStore, client, tokenProvider: { getToken: async () => token }, now: () => nowMs })
	const record = (store: WorkHoursStore, threadId: string, messageId: string, start: number, end: number) => {
		store.record({ threadId, messageId, kind: 'start', atMs: base + start * minute })
		store.recordEndIfStarted({ threadId, messageId, kind: 'end', atMs: base + end * minute, status: 'done' })
	}
	try {
		record(pluginStore, 'T-human', 'one', 0, 10)
		record(pluginStore, 'T-routine', 'one', 18, 38)
		record(pluginStore, 'T-background', 'one', 65, 72)
		expect((await legacySync.runNow()).errorKind).toBeUndefined()
		// Old installations uploaded events, but no thread metadata.
		expect((await client.fetchSummary(token)).daily.worked_minutes).toBe(75)
		const raw = new Database(stack.servicePath, { readonly: true })
		const before = raw.query('SELECT * FROM events ORDER BY source_sequence').all()
		try {
			expect(await client.threadCounting(token, threadCountingKey('T-routine'), 'no-grace')).toBe('no-grace')
			expect((await stack.sync.runNow()).errorKind).toBeUndefined()
			// [0,25] union [18,38], plus [65,87] = 60, not a sum of session lengths.
			expect((await client.fetchSummary(token)).daily.worked_minutes).toBe(60)
			await client.threadCounting(token, threadCountingKey('T-routine'), 'excluded')
			expect((await client.fetchSummary(token)).daily.worked_minutes).toBe(47)
			await client.threadCounting(token, threadCountingKey('T-background'), 'no-grace')
			expect((await client.fetchSummary(token)).daily.worked_minutes).toBe(32)
			const report = buildDashboardReport(serviceStore, {
				projects: [], executors: [], range: { preset: 7 }, timeline_date: '2026-08-31', track: 'play',
			}, nowMs + 24 * 60 * minute)
			if (report.timeline.state === 'unavailable') throw new Error('Expected historical timeline')
			expect(report.timeline.data.minutes).toBe(32)
			expect(raw.query('SELECT * FROM events ORDER BY source_sequence').all()).toEqual(before)
			expect(JSON.stringify(raw.query('SELECT * FROM session_threads').all())).not.toContain('T-routine')
		} finally { raw.close() }

		const other = new WorkHoursStore(join(stack.directory, 'other', 'state.sqlite'))
		const otherSync = new SyncEngine({ store: other, client, tokenProvider: { getToken: async () => token },
			now: () => nowMs, executorProfile: { kind: 'local', hostname: 'synthetic-machine' } })
		try {
			record(other, 'T-routine', 'later', 100, 130)
			expect((await otherSync.runNow()).errorKind).toBeUndefined()
			expect((await client.fetchSummary(token)).daily.worked_minutes).toBe(32)
			await client.threadCounting(token, threadCountingKey('T-routine'), 'normal')
			// Restore both installations: [0,53], [65,72], and [100,145] = 105.
			expect((await client.fetchSummary(token)).daily.worked_minutes).toBe(105)
			expect(await client.threadCounting(token, threadCountingKey('T-background'))).toBe('no-grace')
		} finally { await otherSync.dispose(); other.close() }
	} finally { await legacySync.dispose(); await stack.close() }
})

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
					expect(text).toContain('Today: UNDER · 1h 00m / 8h 00m · 7h 00m remaining')
					expect(text).toContain('Week: UNDER · 1h 00m / 40h 00m · 39h 00m remaining')
				} else if (track === 'play') {
					expect(text).toContain('Today: WITHIN · 1h 45m · soft limit 3h 00m · upper limit 4h 00m · 1h 15m below soft limit')
					expect(text).toContain('Week: WITHIN · 1h 45m · soft limit 21h 00m · upper limit 28h 00m · 19h 15m below soft limit')
				} else {
					expect(text).toContain('Today: WITHIN · 2h 15m · soft limit 11h 00m · upper limit 12h 00m')
					expect(text).toContain('Week: WITHIN · 2h 15m · soft limit 61h 00m · upper limit 68h 00m · 58h 45m below soft limit')
				}
				expect(text).toContain('pending 2')
			}
			expect(serviceStore.events()).toHaveLength(8)
			expect((await client.fetchSummary(stack.token)).daily).toEqual({ status: 'UNDER', worked_minutes: 135, target_minutes: 480, difference_minutes: 345 })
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
		// Fifteen-minute grace also crosses midnight from the previous day's first turn.
		// Union: 00:00–00:25, 00:37–00:58, and 01:45–02:05 = 66 minutes.
		expect(summary.daily.worked_minutes).toBe(66)
		expect(summary.daily_activity).toBe('11111' + '0'.repeat(2) + '11111' + '0'.repeat(9) + '1111' + '0'.repeat(263))
		const work = await stack.client.fetchTrackSummary(stack.token, 'work', true)
		expect(work.daily_activity).toBe('1111' + '0'.repeat(3) + '11111' + '0'.repeat(276))
		expect(work.workweek).toBe('10200')
		expect(summary).not.toHaveProperty('workweek')
		expect(await stack.client.fetchTrackSummary(stack.token, 'work')).not.toHaveProperty('workweek')
		expect((await stack.client.fetchTrackSummary(stack.token, 'play', true)).daily_activity).toBe('11111' + '0'.repeat(16) + '1111' + '0'.repeat(263))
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
