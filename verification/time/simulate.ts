import type { PluginAPI } from '@ampcode/plugin'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createLegacyAmpAdapter } from '../../plugin/legacy-amp-adapter.ts'
import { CukupServiceClient } from '../../plugin/protocol.ts'
import { WorkHoursStore } from '../../plugin/store.ts'
import { SyncEngine } from '../../plugin/sync.ts'
import { workedMilliseconds } from '../../plugin/tracker.ts'
import { createApp } from '../../service/app.ts'
import { ServiceLogger } from '../../service/logger.ts'
import { ServiceStore } from '../../service/store.ts'

// Minute grid relative to Tuesday midnight WIB. Each installation records one turn.
const epoch = Date.parse('2026-12-15T00:00:00+07:00')
const minute = 60_000
const ms = (t: number) => epoch + t * minute
type Row = { kind: 'start' | 'end'; wall: number; duration?: number; received?: number; state: 'pending' | 'sent' | 'rejected' }
type Action = 'start' | 'end' | 'sync' | 'offline' | 'lose' | 'restart'
type Step = number | [0 | 1, Action | 'pause' | 'tick' | number]
let checks = 0, batches = 0, histories = 0

async function simulate(name: string, steps: Step[], begin = 60) {
	let time = begin
	const dir = mkdtempSync(join(import.meta.dir, '.history-'))
	const ledger = new ServiceStore(join(dir, 'server.sqlite'))
	const app = createApp({ store: ledger, now: () => ms(time), logger: new ServiceLogger(() => {}),
		apiHostname: 'api.example.test', dashboardHostname: 'dashboard.example.test', oidcVerifier: { verify: async () => false } })
	function device(id: number) {
		const { token } = ledger.issueBearer(ms(time))
		const store = new WorkHoursStore(join(dir, `${id}.sqlite`))
		const d = { offset: 0, elapsed: 0, paused: false, started: undefined as number | undefined,
			rows: [] as Row[], transport: 'sync', requests: 0, receipts: [] as string[], ids: [] as string[] }
		const now = () => ms(time + d.offset)
		const client = new CukupServiceClient('https://api.example.test', async (input, init) => {
			if (d.transport === 'offline') throw new Error('disconnected')
			const req = new Request(input, init)
			const response = await app.fetch(req)
			if (new URL(req.url).pathname === '/v1/events:batch') {
				d.requests++; batches++
				const body = await response.clone().json() as { results: { status: string }[] }
				d.receipts.push(...body.results.map(r => r.status))
				if (d.transport === 'lose') throw new Error('response lost after commit')
			}
			return response
		}, now)
		// Drive retries explicitly. Never wait for a real timer or contact Amp.
		const sync = new SyncEngine({ store, client, tokenProvider: { getToken: async () => token }, now,
			random: () => 0.5, setTimer: () => ({} as ReturnType<typeof setTimeout>), clearTimer() {} })
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>()
		const amp = { system: {}, $: async () => ({ exitCode: 1 }),
			threads: { get: () => ({ state: { get: async () => 'idle', subscribe: () => ({ unsubscribe() {} }) } }) },
			on: (event: string, callback: never) => handlers.set(event, callback) } as unknown as PluginAPI
		const attach = () => createLegacyAmpAdapter({ amp, store, sync, now, monotonicNow: () => d.elapsed * minute })
		let adapter = attach()
		async function act(action: Action) {
			if (action === 'restart') {
				await adapter.dispose(); adapter = attach(); d.started = undefined
			} else if (action === 'start' || action === 'end') {
				await handlers.get(`agent.${action}`)!({ thread: { id: `T-${id}` }, id: 'one', status: 'done' }, { ui: { notify: async () => {} } })
				if (!d.rows.some(r => r.kind === action) && (action === 'start' || d.rows.length)) {
					const duration = action === 'end' && d.started !== undefined ? d.elapsed - d.started : undefined
					d.rows.push({ kind: action, wall: time + d.offset, duration, state: 'pending' })
					if (action === 'start') d.started = d.elapsed
					d.ids.push(store.pendingEvents(10).at(-1)!.event_id)
				}
			} else {
				d.transport = action
				const blocked = Math.abs(d.offset) > 10
				const pending = d.rows.filter(r => r.state === 'pending')
				const send = !blocked && action !== 'offline' && pending.length > 0
				const expected = send ? pending.map(r => r.received !== undefined ? 'duplicate' : r.wall > time + 10 ? 'rejected' : 'accepted') : []
				const result = await sync.runNow()
				d.transport = 'sync'
				assert.equal(result.errorKind, action === 'offline' ? 'network' : blocked ? 'clock-skew' : send && action === 'lose' ? 'network' : undefined)
				assert.deepEqual(d.receipts.splice(0), expected)
				assert.equal(d.requests, Number(send)); d.requests = 0
				expected.forEach((status, i) => {
					if (status === 'accepted') pending[i]!.received = time
					if (action !== 'lose') pending[i]!.state = status === 'rejected' ? 'rejected' : 'sent'
				})
			}
		}
		return { d, store, act, summary: () => client.fetchSummary(token),
			close: async () => { await adapter.dispose(); await sync.dispose(); store.close() } }
	}
	const devices = [device(0), device(1)]
	const totals: number[] = []
	async function check() {
		const rows = ledger.events()
		const covered = new Set<number>()
		let accepted = 0
		for (const { d, store } of devices) {
			assert.deepEqual(store.events().map(e => [e.kind, e.atMs]).sort(), d.rows.map(r => [r.kind, ms(r.wall)]).sort())
			const pending = d.rows.filter(r => r.state === 'pending')
			assert.deepEqual(store.outboxCounts(), { pending: pending.length, conflict: 0, rejected: d.rows.filter(r => r.state === 'rejected').length })
			assert.deepEqual(store.pendingEvents(10).map(e => [e.event_id, e.source_sequence, e.occurred_at, e.monotonic_duration_ms]),
				pending.map(r => [d.ids[d.rows.indexOf(r)], d.rows.indexOf(r) + 1, new Date(ms(r.wall)).toISOString(), r.duration === undefined ? undefined : r.duration * minute]))
			d.rows.forEach((r, i) => {
				if (r.received === undefined) return
				accepted++
				const e = rows.find(e => e.eventId === d.ids[i])!
				assert.deepEqual([e.kind, e.sourceSequence, e.occurredAtMs, e.receivedAtMs, e.monotonicDurationMs],
					[`agent.${r.kind}`, i + 1, ms(r.wall), ms(r.received), r.duration === undefined ? undefined : r.duration * minute])
			})
			const [start, end] = d.rows
			if (start?.received === undefined) continue
			const work = end?.received === undefined ? 0 : end.duration ?? Math.max(0, end.wall - start.wall)
			for (let m = start.wall; m < time && m < start.wall + work + 15; m++) covered.add(m)
		}
		assert.equal(rows.length, accepted)
		const summary = await devices[0]!.summary()
		const today = time < 0 ? -1440 : 0
		assert.deepEqual([summary.daily.worked_minutes, summary.weekly.worked_minutes],
			[[...covered].filter(m => m >= today).length, covered.size])
		totals.push(summary.weekly.worked_minutes); checks++
	}
	try {
		// Finish initial attribution and clock sampling before the first offline action.
		for (const dev of devices) await dev.act('sync')
		await check()
		for (const step of steps) {
			if (typeof step === 'number') {
				time += step
				for (const { d } of devices) if (!d.paused) d.elapsed += step
			} else {
				const [id, action] = step, dev = devices[id]!
				if (typeof action === 'number') dev.d.offset = action
				else if (action === 'pause' || action === 'tick') dev.d.paused = action === 'pause'
				else await dev.act(action)
			}
			await check()
		}
		histories++
		const local = workedMilliseconds(devices[0]!.store.events(), ms(time), ms(-1440), ms(1440)) / minute
		return { total: totals.at(-1), local, totals }
	} catch (cause) {
		throw new Error(`${name}: ${JSON.stringify(steps.slice(0, totals.length))}`, { cause })
	} finally {
		for (const dev of devices) await dev.close()
		ledger.close(); rmSync(dir, { recursive: true, force: true })
	}
}

for (const offset of [-11, -10, 0, 10, 11]) for (const delay of [0, 5, 25]) for (const first of [0, 1] as const) {
	const second = first === 0 ? 1 : 0
	const result = await simulate('delivery', [[0,'start'], [0,'sync'], 5, [1,'start'], [1,'offline'], 5, [0,offset], [0,'end'],
		[0,'sync'], [0,0], 5, [1,'end'], delay, [first,'lose'], [second,'sync'], 1, [first,'sync'], [second,'sync'], 30], -8)
	assert.equal(result.total, 30) // Two 25-minute windows, 20 minutes in common.
}
for (const offset of [-1, 1]) for (const restart of [false, true]) {
	const result = await simulate('wall', [[0,'start'], 1, [0,offset], ...(restart ? [[0,'restart'] as Step] : []), [0,'end'], [0,0], [0,'sync'], 20])
	assert.equal(result.total, 16 + (restart ? offset : 0))
	assert.equal(result.local, 16 + offset)
	console.log({ offset, restart, ...result })
}
for (const sleep of ['pause','tick'] as const) {
	const result = await simulate('sleep', [[0,'start'], [0,'sync'], 1, [0,sleep], 30, [0,'tick'], [0,'end'], [0,'sync'], 15])
	assert.equal(result.total, sleep === 'pause' ? 16 : 46)
	console.log({ sleep, ...result })
}
// Hold the event and final report time fixed. Only the first response differs.
for (const receipt of ['sync', 'lose'] as const) {
	const start = await simulate('future start', [[0,11], [0,'start'], [0,0], [0,receipt], 1, [0,'sync'], 25])
	const end = await simulate('future end', [[0,'start'], 1, [0,11], [0,'end'], [0,0], [0,receipt], 1, [0,'sync'], 19])
	assert.equal(start.total, receipt === 'sync' ? 0 : 15)
	assert.equal(end.total, receipt === 'sync' ? 15 : 16)
	console.log({ receipt, futureStart: start.totals, futureEnd: end.totals })
}
for (const skew of [0, 1]) {
	const result = await simulate('simultaneous', [[1,skew], [0,'start'], [1,'start'], 1, [0,'end'], [1,'end'], [0,'sync'], [1,'sync'], 20])
	assert.equal(result.total, 16 + skew)
	console.log({ skew, simultaneous: result.total })
}
for (const gap of [-1, 0, 1]) {
	const result = await simulate('boundary', [[0,'start'], 1, [0,'end'], 15 + gap, [1,'start'], 1, [1,'end'], [1,'sync'], [0,'lose'], 1, [0,'sync'], 15])
	assert.equal(result.total, gap < 0 ? 31 : 32)
}
console.log({ histories, checks, batches })
