import { expect, test } from 'bun:test'
import type { LiveSignal } from '../service/types.ts'
import { liveTurns } from './live.ts'

test('one stalled read does not block a healthy turn or recovery after a transient failure', async () => {
	let attempts = 0
	const batches: string[][] = []
	const tracker = liveTurns(async thread => {
		if (thread === 'stalled') return new Promise<never>(() => {})
		if (thread === 'recovering' && !attempts++) throw new Error('temporary')
		return 'running'
	}, async signals => { batches.push(signals.map(s => s.start_id).sort()) }, Date.now, 8)
	try {
		for (const id of ['stalled', 'healthy', 'recovering']) {
			tracker.begin(id, 'm', 'running', Date.now())
			tracker.recorded(id, 'm', id)
			tracker.delivered(id)
		}
		for (let i = 0; i < 50 && batches.length < 2; i++) await Bun.sleep(5)
		expect(batches.slice(0, 2)).toEqual([['healthy'], ['healthy', 'recovering']])
	} finally { tracker.dispose() }
})

test('only delivered running turns send heartbeats, batched without thread identifiers', async () => {
	const batches: LiveSignal[][] = []
	const first = Promise.withResolvers<void>()
	const tracker = liveTurns(async id => {
		if (id === 'offline') throw new Error('offline')
		return 'running'
	}, async signals => { batches.push(signals); first.resolve() }, () => 60_000, 5)
	try {
		for (const thread of ['a', 'b', 'offline', 'pending']) {
			tracker.begin(thread, 'message', 'running', 0)
			tracker.recorded(thread, 'message', `start-${thread}`)
			if (thread !== 'pending') tracker.delivered(`start-${thread}`)
		}
		await first.promise
		tracker.end('a', 'message')
		tracker.observe('b', 'awaiting-approval', 61_000)
		tracker.observe('b', 'awaiting-approval', 62_000)
		await Bun.sleep(20)
		expect(batches).toEqual([[
			{ start_id: 'start-a', state: 'running', observed_ms: 60_000 },
			{ start_id: 'start-b', state: 'running', observed_ms: 60_000 },
		], [{ start_id: 'start-b', state: 'awaiting-approval', observed_ms: 61_000 }]])
		tracker.observe('b', 'running', 63_000)
		expect(batches[2]).toEqual([{ start_id: 'start-b', state: 'running', observed_ms: 63_000 }])
	} finally { tracker.dispose() }
	await Bun.sleep(15)
	expect(batches).toHaveLength(3)
})
