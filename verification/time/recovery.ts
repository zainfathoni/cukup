import assert from 'node:assert/strict'
import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CukupServiceClient } from '../../plugin/protocol.ts'
import { WorkHoursStore } from '../../plugin/store.ts'
import { SyncEngine } from '../../plugin/sync.ts'
import { createApp } from '../../service/app.ts'
import { ServiceLogger } from '../../service/logger.ts'
import { ServiceStore } from '../../service/store.ts'
import type { IngestOutcome, Principal, WorkEvent } from '../../service/types.ts'

// Single-writer experiment. Only the synthetic bearer path is in scope.
type Review = { owner: string; original: string; rejected: number; corrected: number | null }
class ReviewStore extends ServiceStore {
	private db: Database
	constructor(path: string) {
		super(path)
		this.db = new Database(path)
		this.db.exec(`CREATE TABLE IF NOT EXISTS clock_review (
			id TEXT PRIMARY KEY, source TEXT NOT NULL, seq INTEGER NOT NULL, owner TEXT NOT NULL,
			original TEXT NOT NULL, rejected INTEGER NOT NULL, corrected INTEGER, UNIQUE(source, seq)) STRICT`)
	}
	override close() { this.db.close(); super.close() }
	read(id: string) {
		return this.db.query<Review, [string]>('SELECT owner, original, rejected, corrected FROM clock_review WHERE id=?').get(id)
	}
	override ingest(p: Principal, e: WorkEvent, now: number): IngestOutcome {
		assert(p.kind === 'bearer')
		const held = this.read(e.eventId)
		if (held) {
			if (held.owner !== p.tokenId) return { outcome: 'rejected', reason: 'source_not_authorized' }
			if (held.original !== JSON.stringify(e)) return { outcome: 'conflicted', reason: 'event_id_conflict' }
			return held.corrected === null ? { outcome: 'rejected', reason: 'clock_skew' }
				: { outcome: 'duplicate', receivedAt: this.events().find(row => row.eventId === e.eventId)!.receivedAt }
		}
		if (this.db.query('SELECT 1 FROM clock_review WHERE source=? AND seq=?').get(e.sourceInstance, e.sourceSequence)) {
			return { outcome: 'conflicted', reason: 'source_sequence_conflict' }
		}
		const result = super.ingest(p, e, now)
		if (result.outcome === 'rejected' && result.reason === 'clock_skew') {
			this.db.query('INSERT INTO clock_review VALUES (?,?,?,?,?,?,NULL)')
				.run(e.eventId, e.sourceInstance, e.sourceSequence, p.tokenId, JSON.stringify(e), now)
		}
		return result
	}
	// Only this explicit action can submit the reviewed timestamp. Reuse both ledger keys.
	recover(token: string, id: string, corrected: number, now: number, interrupt = false) {
		const p = this.authenticateBearer(token)
		const held = this.read(id)
		if (!held || p?.kind !== 'bearer' || held.owner !== p.tokenId) return 'denied'
		if (!Number.isSafeInteger(corrected) || corrected > now) return 'invalid'
		const original: WorkEvent = JSON.parse(held.original)
		const result = super.ingest(p, { ...original, occurredAtMs: corrected, occurredAt: new Date(corrected).toISOString() }, now)
		if ('reason' in result) return result.reason
		if (interrupt) throw new Error('interrupted after ledger commit')
		this.db.query('UPDATE clock_review SET corrected=? WHERE id=? AND corrected IS NULL').run(corrected, id)
		return result.outcome
	}
}

const at = (m: number) => Date.parse('2026-12-15T01:00:00+07:00') + m * 60_000
async function scenario(lost: boolean, end: boolean, interrupt: boolean, advance = false) {
	const dir = mkdtempSync(join(import.meta.dir, '.review-'))
	let now = at(0), offset = 11, drop = lost, uploads = 0
	let server = new ReviewStore(join(dir, 'server.sqlite'))
	const { token, tokenId } = server.issueBearer(now)
	const other = server.issueBearer(now).token
	function open() {
		const store = new WorkHoursStore(join(dir, 'local.sqlite'))
		const app = createApp({ store: server, apiHostname: 'api.example.test', dashboardHostname: 'dashboard.example.test',
			now: () => now, oidcVerifier: { verify: async () => false }, logger: new ServiceLogger(() => {}) })
		const wall = () => now + offset * 60_000
		const client = new CukupServiceClient('https://api.example.test', async (input, init) => {
			const req = new Request(input, init)
			const response = await app.fetch(req)
			if (new URL(req.url).pathname === '/v1/events:batch') {
				uploads++
				if (drop) { drop = false; throw new Error('lost response') }
			}
			return response
		}, wall)
		const sync = new SyncEngine({ store, client, now: wall, tokenProvider: { getToken: async () => token },
			random: () => 0.5, setTimer: () => ({} as ReturnType<typeof setTimeout>), clearTimer() {} })
		return { store, sync, client }
	}
	let env = open()
	async function close() { await env.sync.dispose(); env.store.close(); server.close() }
	async function restart() { await close(); server = new ReviewStore(join(dir, 'server.sqlite')); env = open() }
	async function check(count: number, minutes: number) {
		assert.equal(server.events().length, count)
		const s = await env.client.fetchSummary(token)
		assert.deepEqual([s.daily.worked_minutes, s.weekly.worked_minutes], [minutes, minutes])
	}
	try {
		const turn = { threadId: 'T-synthetic', messageId: 'one' }
		if (end) env.store.record({ ...turn, kind: 'start', atMs: at(-1) })
		const raw = end ? env.store.recordEndIfStarted({ ...turn, kind: 'end', status: 'done', atMs: at(11) }, 60_000)!
			: env.store.record({ ...turn, kind: 'start', atMs: at(11) })!
		const id = raw.event_id, local = env.store.events()
		assert.equal((await env.sync.runNow()).errorKind, 'clock-skew')
		assert.equal(uploads, 0)
		offset = 0
		assert.equal((await env.sync.runNow()).errorKind, lost ? 'network' : undefined)
		const held = server.read(id)!
		assert.deepEqual(held, { owner: tokenId, rejected: at(0), corrected: null, original: JSON.stringify({
			schemaVersion: 1, eventId: id, sourceInstance: raw.source_instance_id, sourceSequence: end ? 2 : 1,
			sessionId: raw.session_id, kind: end ? 'agent.end' : 'agent.start', occurredAt: new Date(at(11)).toISOString(),
			occurredAtMs: at(11), ...(end ? { monotonicDurationMs: 60_000 } : {}),
		}) })
		assert.equal(env.store.outboxCounts().pending, lost ? local.length : 0)
		await check(Number(end), Number(end))
		await restart()
		for (const m of [1, 26]) {
			now = at(m)
			assert.equal((await env.sync.runNow()).errorKind, undefined)
			assert.equal(uploads, lost ? 2 : 1)
			assert.deepEqual(env.store.outboxCounts(), { pending: 0, rejected: 1, conflict: 0 })
			assert.deepEqual(server.read(id), held)
			assert.deepEqual(env.store.events(), local)
			await check(Number(end), end ? Math.min(15, m + 1) : 0)
		}
		const replay = async (event = raw) => (await env.client.uploadBatch(token, [event]))[0]!.status
		assert.equal(await replay(), 'rejected')
		assert.equal(await replay({ ...raw, occurred_at: new Date(at(0)).toISOString() }), 'conflict')
		assert.equal(await replay({ ...raw, event_id: '01990b2e-1c00-7000-8000-000000000001' }), 'conflict')
		assert.equal(server.recover(other, id, at(0), now), 'denied')
		assert.equal(server.recover(token, id, at(27), now), 'invalid')
		await check(Number(end), end ? 15 : 0)
		if (advance) {
			env.store.record({ ...turn, messageId: 'later', kind: 'start', atMs: at(20) })
			assert.equal((await env.sync.runNow()).errorKind, undefined)
			assert.equal(server.recover(token, id, at(0), now), 'source_sequence_order')
			assert.deepEqual(server.read(id), held)
			await check(1, 6)
			return
		}
		if (interrupt) {
			assert.throws(() => server.recover(token, id, at(0), now, true), /interrupted/)
			await restart()
			assert.deepEqual(server.read(id), held)
			await check(local.length, end ? 16 : 15)
		}
		assert.equal(server.recover(token, id, at(0), now), interrupt ? 'duplicate' : 'accepted')
		const once = server.events()
		assert.equal(once.find(e => e.eventId === id)!.occurredAtMs, at(0))
		await restart()
		assert.equal(server.recover(token, id, at(0), now), 'duplicate')
		assert.equal(server.recover(token, id, at(1), now), 'event_id_conflict')
		assert.equal(await replay(), 'duplicate')
		assert.deepEqual(server.events(), once)
		assert.deepEqual(env.store.events(), local)
		assert.deepEqual(server.read(id), { ...held, corrected: at(0) })
		await check(local.length, end ? 16 : 15)
	} finally { await close(); rmSync(dir, { recursive: true, force: true }) }
}

for (const lost of [false, true]) {
	for (const end of [false, true]) for (const interrupt of [false, true]) await scenario(lost, end, interrupt)
	await scenario(lost, false, false, true)
}
console.log('8 recovery histories: held start 0 → 15, held end 15 → 16; 2 later-sequence histories: review retained, recovery blocked')
