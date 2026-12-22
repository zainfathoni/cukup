import { expect, test } from 'bun:test'
import { createLocalStack } from './fixture.ts'
import { parseGroups, type Commitment, type ProjectGroup } from './groups.ts'

test('custom minutes replace yesterday’s positive rest-day exception and skip an ordinary weekend', async () => {
	const stack = createLocalStack({ nowMs: Date.parse('2028-03-05T17:00Z') }) // Monday in Jakarta
	const { client, token, serviceStore: store } = stack
	try {
		const period = { start: '2028-03-01', limit: 'hard', minutes: [360,360,360,360,360,0,0], dates: { '2028-03-05': 120 } }
		const group = { name: 'Lab', projects: [], track: 'work', periods: [period] }
		store.seedGroups(parseGroups([group]))
		const corrected = { ...group, periods: [{ ...period, dates: { '2028-03-05': 60 } }] }
		expect(store.saveGroup({ revision: 1, index: 0, group: corrected }).status).toBe(400)
		const changes = [{ date: '2028-03-05', action: 'custom', minutes: 60 },
			{ date: '2028-03-11', end: '2028-03-12', action: 'custom', minutes: 60 }]
		const preview = await client.groupDaysOff(token, 'Lab', changes)
		expect(preview.message).toContain('Warning: past dates')
		expect(preview.message).toContain('2028-03-05: hard 120 min → hard 60 min')
		expect(preview.message).not.toContain('stays off')
		await client.groupDaysOff(token, 'Lab', changes, preview.revision)
		expect(store.groupSettings()?.groups[0]?.periods?.[0]?.dates).toEqual({ '2028-03-05': 60 })
	} finally { await stack.close() }
})

test('a positive rest-day exception blocks a half-day batch but permits a full day off', async () => {
	const stack = createLocalStack()
	const { client, token, serviceStore: store } = stack
	try {
		store.seedGroups(parseGroups([{ name: 'Lab', projects: [], track: 'work', limit: 'soft',
			minutes: [360,360,360,360,360,0,0], dates: { '2028-03-05': 120 } }]))
		const initial = store.groupSettings()
		const range = { date: '2028-03-03', end: '2028-03-05', action: 'half_day' }
		for (const revision of [undefined, 1]) {
			await expect(client.groupDaysOff(token, 'Lab', [range], revision)).rejects.toThrow('2028-03-05:')
			expect(store.groupSettings()).toEqual(initial)
		}
		await client.groupDaysOff(token, 'Lab', [{ ...range, action: 'full_day_off' }], 1)
		expect(store.groupSettings()?.groups[0]?.dates).toEqual({ '2028-03-03': 0, '2028-03-05': 0 })
	} finally { await stack.close() }
})

test('one revision covers a vacation across schedules, leap day and the Jakarta date boundary', async () => {
	const stack = createLocalStack({ nowMs: Date.parse('2028-02-28T17:00Z') })
	const { client, token, serviceStore: store } = stack
	try {
		const first: Commitment = { start: '2028-01-01', end: '2028-02-29', limit: 'minimum', minutes: [420,360,420,420,420,0,0],
			dates: { '2028-02-29': 80, '2028-03-01': 20 } }
		const next: Commitment = { start: '2028-03-01', limit: 'hard', minutes: [320,320,320,320,320,0,0],
			dates: { '2028-03-03': 0, '2028-03-09': 90 } }
		const group: ProjectGroup = { name: 'Lab', projects: ['demo'], track: 'work', periods: [first, next] }
		const other: ProjectGroup = { name: 'Games', projects: [], track: 'play', limit: 'soft', minutes: Array(7).fill(60) }
		store.seedGroups(parseGroups([group, other]))
		const changes = [
			{ date: '2028-02-28', end: '2028-03-01', action: 'half_day' },
			{ date: '2028-03-02', action: 'full_day_off' },
			{ date: '2028-03-03', action: 'clear' },
			{ date: '2028-03-04', end: '2028-03-06', action: 'custom', minutes: 75 },
		]
		const preview = await client.groupDaysOff(token, 'Lab', changes)
		expect(preview.message).toContain('Warning: past dates')
		expect(preview.message).toContain('2028-02-29: minimum 80 min → minimum 180 min (half_day, replaces existing exception)')
		expect(preview.message).toContain('2028-03-03: hard 0 min → hard 320 min')
		expect(store.groupSettings()?.revision).toBe(1)
		expect((await client.groupDaysOff(token, 'Lab', changes, preview.revision)).revision).toBe(2)
		const saved = store.groupSettings()!
		expect(saved.groups).toEqual([{ ...group, periods: [
			{ ...first, dates: { '2028-02-28': 210, '2028-02-29': 180, '2028-03-01': 20 } },
			{ ...next, dates: { '2028-03-01': 160, '2028-03-02': 0, '2028-03-06': 75, '2028-03-09': 90 } },
		] }, other])
		const upcoming = await client.groupDaysOff(token, 'Lab')
		expect(upcoming.message).not.toContain('2028-02-28')
		expect(upcoming.message).toContain('2028-02-29: minimum 360 min → minimum 180 min')
		expect(upcoming.message.match(/2028-03-01/g)).toHaveLength(1)
		await expect(client.groupDaysOff(token, 'Lab', changes, 1)).rejects.toThrow('Groups changed')
		expect(store.saveGroup({ revision: 2, index: 0, group }).status).toBe(400)
		expect(store.groupSettings()).toEqual(saved)
	} finally { await stack.close() }
})

test('rejects an invalid batch without saving its valid prefix or accepting broader edits', async () => {
	const stack = createLocalStack()
	const { client, token, serviceStore: store } = stack
	try {
		store.seedGroups(parseGroups([{ name: 'Lab', projects: [], track: 'work', periods: [
			{ start: '2028-01-01', end: '2028-02-29', limit: 'soft', minutes: Array(7).fill(301) },
			{ start: '2028-03-02', limit: 'range', minutes: Array(7).fill(120), upper: Array(7).fill(240) },
		] }]))
		const initial = store.groupSettings()
		const first = { date: '2028-02-27', end: '2028-02-28', action: 'full_day_off' }
		const day = { date: '2028-02-29', action: 'custom', minutes: 90 }
		for (const invalid of [
			{ ...day, date: '2027-02-29' }, { ...day, end: '2028-02-28' }, { ...day, date: first.end },
			{ ...day, minutes: -1 }, { ...day, minutes: 1441 }, { ...day, minutes: 1.5 }, { ...day, projects: [] },
			{ ...day, action: 'clear' }, { ...day, end: '2028-03-02' }, { date: day.date, action: 'half_day' },
			{ date: '2028-03-02', action: 'half_day' }, { ...day, date: '2028-03-02', end: '9999-12-31' },
		]) await expect(client.groupDaysOff(token, 'Lab', [first, invalid], 1)).rejects.toThrow()
		const batch = { group: 'Lab', changes: [first] }
		expect(store.groupDaysOff(batch, true, stack.nowMs).status).toBe(400)
		expect(store.groupDaysOff({ ...batch, revision: 1, periods: [] }, true, stack.nowMs).status).toBe(400)
		expect(store.groupSettings()).toEqual(initial)
	} finally { await stack.close() }
})
