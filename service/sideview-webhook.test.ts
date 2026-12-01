import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ServiceLogger } from './logger.ts'
import { SideviewWebhook } from './sideview-webhook.ts'

const minute = 60_000
const settings = `https://hooks.example.test/capability|${'a'.repeat(64)}`
const cleanups: Array<() => void> = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

test('groups activity, reserves two day-off slots, and enforces the cap across restarts', async () => {
	const directory = mkdtempSync(join(tmpdir(), 'cukup-sideview-'))
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
	let now = Date.parse('2026-12-01T01:00:00Z')
	let timer: { due: number; run: () => void } | undefined
	const handle = 1 as unknown as ReturnType<typeof setTimeout>
	const clock = {
		now: () => now,
		setTimeout(run: () => void, delay: number) { timer = { due: now + delay, run }; return handle },
		clearTimeout() { timer = undefined },
	}
	async function advance(ms: number) {
		const end = now + ms
		while (timer && timer.due <= end) {
			now = timer.due
			const { run } = timer
			timer = undefined
			run()
			await new Promise<void>((done) => setImmediate(done))
		}
		now = end
	}
	const sent: Request[] = []
	const logs: string[] = []
	const start = () => new SideviewWebhook({
		setting: settings, databasePath: join(directory, 'cukup.sqlite'), clock,
		logger: new ServiceLogger((line) => logs.push(line)),
		fetch: (async (input, options) => {
			sent.push(new Request(input, options))
			return new Response(null, { status: sent.length === 6 ? 503 : 200 })
		}) as typeof fetch,
	})
	let sender = start()
	cleanups.push(() => sender.close())
	sender.notify('activity')
	await advance(9 * minute)
	sender.notify('activity')
	expect(sent).toHaveLength(0)
	await advance(minute)
	expect(sent).toHaveLength(1)
	expect(sent[0]!.redirect).toBe('error')
	expect(sent[0]!.headers.get('authorization')).toBe(`Bearer ${'a'.repeat(64)}`)
	expect(sent[0]!.headers.get('idempotency-key')).toBeTruthy()
	expect(await sent[0]!.json()).toEqual({ type: 'summary.changed' })

	for (let i = 1; i <= 5; i++) {
		sender.notify('activity')
		await advance(119 * minute)
		expect(sent).toHaveLength(i)
		await advance(minute)
		expect(sent).toHaveLength(i + 1)
	}
	expect(logs.some((line) => line.includes('sideview_webhook_failed'))).toBe(true)
	sender.notify('activity')
	await advance(10 * minute)
	expect(sent).toHaveLength(6)
	for (let i = 0; i < 2; i++) {
		sender.notify('activity')
		sender.notify('day_off')
		sender.notify('day_off')
		await advance(1_000)
		expect(sent).toHaveLength(7 + i)
	}
	sender.close()
	sender = start()
	sender.notify('day_off')
	await advance(1_000)
	expect(sent).toHaveLength(8)
	await advance(Date.parse('2026-12-01T16:59:59Z') - now)
	sender.notify('day_off')
	await advance(1_000) // 17:00 UTC is midnight in Jakarta.
	expect(sent).toHaveLength(9)
})
