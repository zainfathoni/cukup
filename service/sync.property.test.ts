import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import * as fc from 'fast-check'
import { CukupServiceClient, type AuthoritativeSummary } from '../plugin/protocol.ts'
import { WorkHoursStore } from '../plugin/store.ts'
import { SyncEngine } from '../plugin/sync.ts'
import { createLocalStack, type LocalStack } from './fixture.ts'

// Random runs of the real plugin store, sync engine and service against a faulty in-process
// network. They check, against the code, the invariants that formal/quint/cukupSync.qnt checks
// against the model. The names below match the Quint invariants.

const minute = 60_000
// The nightly workflow raises this to search far more cases than a pull request run.
const runScale = Number(process.env.CUKUP_PROPERTY_RUN_SCALE ?? '1')
if (!Number.isInteger(runScale) || runScale < 1) {
	throw new Error('CUKUP_PROPERTY_RUN_SCALE must be a positive integer')
}
const runs = (base: number) => base * runScale

/** What the network does to one request. */
type Fault = 'ok' | 'dropRequest' | 'dropResponse' | 'duplicate'

/** What the network does to the first request of each kind in one sync cycle. */
type Faults = { upload: Fault; link: Fault; other: Fault }

type Op =
	| { kind: 'start'; install: number }
	| { kind: 'end'; install: number }
	| { kind: 'sync'; install: number; process: number; faults: Faults }
	| { kind: 'concurrentSync'; install: number; faults: [Faults, Faults] }
	| { kind: 'pluginBackup'; install: number }
	| { kind: 'pluginRestore'; install: number }
	| { kind: 'serviceBackup' }
	| { kind: 'serviceRestore' }

type Config = { installs: number; pluginRestore: boolean; serviceRestore: boolean }

const PROCESSES = 2

const faultArbitrary = fc.constantFrom<Fault>('ok', 'ok', 'ok', 'dropRequest', 'dropResponse', 'duplicate')
const faultsArbitrary: fc.Arbitrary<Faults> = fc.record({
	upload: faultArbitrary,
	link: faultArbitrary,
	other: faultArbitrary,
})

function opArbitrary(config: Config): fc.Arbitrary<Op> {
	const installArbitrary = fc.integer({ min: 0, max: config.installs - 1 })
	const ops: fc.WeightedArbitrary<Op>[] = [
		{ weight: 3, arbitrary: fc.record({ kind: fc.constant('start' as const), install: installArbitrary }) },
		{ weight: 2, arbitrary: fc.record({ kind: fc.constant('end' as const), install: installArbitrary }) },
		{
			weight: 3,
			arbitrary: fc.record({
				kind: fc.constant('sync' as const),
				install: installArbitrary,
				process: fc.integer({ min: 0, max: PROCESSES - 1 }),
				faults: faultsArbitrary,
			}),
		},
		{
			weight: 1,
			arbitrary: fc.record({
				kind: fc.constant('concurrentSync' as const),
				install: installArbitrary,
				faults: fc.tuple(faultsArbitrary, faultsArbitrary),
			}),
		},
	]
	if (config.pluginRestore) {
		ops.push(
			{ weight: 2, arbitrary: fc.record({ kind: fc.constant('pluginBackup' as const), install: installArbitrary }) },
			{ weight: 2, arbitrary: fc.record({ kind: fc.constant('pluginRestore' as const), install: installArbitrary }) },
		)
	}
	if (config.serviceRestore) {
		ops.push(
			{ weight: 2, arbitrary: fc.constant({ kind: 'serviceBackup' as const }) },
			{ weight: 2, arbitrary: fc.constant({ kind: 'serviceRestore' as const }) },
		)
	}
	return fc.oneof(...ops)
}

type Recorded = { eventId: string; install: number; sessionId: string; kind: string; occurredAt: string; order: number }

/** One installation: one state.sqlite, opened by two Amp processes with their own sync engines. */
class Installation {
	stores: WorkHoursStore[] = []
	engines: SyncEngine[] = []
	faults: Partial<Faults>[] = []
	backup: string | undefined
	readonly path: string

	constructor(readonly stack: LocalStack, readonly index: number) {
		this.path = join(stack.directory, `install-${index}`, 'state.sqlite')
		mkdirSync(join(stack.directory, `install-${index}`), { recursive: true })
		this.open()
	}

	open(): void {
		this.stores = []
		this.engines = []
		this.faults = []
		for (let process = 0; process < PROCESSES; process++) {
			const store = new WorkHoursStore(this.path)
			const plan: Partial<Faults> = {}
			const client = new CukupServiceClient(
				'https://api.example.test',
				async (input, init) => {
					const path = new URL(new Request(input, init).url).pathname
					const kind: keyof Faults =
						path === '/v1/events:batch' ? 'upload' : path === '/v1/thread-sessions:batch' ? 'link' : 'other'
					const fault = plan[kind] ?? 'ok'
					delete plan[kind]
					if (fault === 'dropRequest') throw new TypeError('request lost')
					const response = await this.stack.fetch(new Request(input, init))
					if (fault === 'dropResponse') throw new TypeError('response lost')
					if (fault === 'duplicate') return this.stack.fetch(new Request(input, init))
					return response
				},
				() => this.stack.nowMs,
			)
			this.stores.push(store)
			this.faults.push(plan)
			this.engines.push(
				new SyncEngine({
					store,
					client,
					tokenProvider: { getToken: async () => this.stack.token },
					now: () => this.stack.nowMs,
					executorProfile: { kind: 'local', hostname: 'synthetic-machine' },
				}),
			)
		}
	}

	async close(): Promise<void> {
		for (const engine of this.engines) await engine.dispose()
		for (const store of this.stores) store.close()
	}

	async sync(process: number, faults: Partial<Faults> = {}) {
		const plan = this.faults[process]!
		Object.assign(plan, faults)
		const result = await this.engines[process]!.runNow()
		for (const key of Object.keys(plan) as (keyof Faults)[]) delete plan[key]
		return result
	}

	takeBackup(): void {
		this.backup = join(this.stack.directory, `install-${this.index}`, `backup-${Date.now()}-${Math.random()}.sqlite`)
		vacuumInto(this.path, this.backup)
	}

	async restore(): Promise<void> {
		if (!this.backup) return
		await this.close()
		for (const suffix of ['', '-wal', '-shm']) rmSync(this.path + suffix, { force: true })
		copyFileSync(this.backup, this.path)
		this.open()
	}

	/** event_id of every event this state.sqlite knows about, delivered or not. */
	knownEventIds(): string[] {
		return this.#ids('SELECT event_id AS id FROM legacy_migrations')
	}

	/** event_id of every event still in the outbox, in any delivery state. */
	outboxEventIds(): string[] {
		return this.#ids('SELECT event_id AS id FROM outbox')
	}

	#ids(sql: string): string[] {
		const database = new Database(this.path, { readonly: true })
		try {
			return database.query<{ id: string }, []>(sql).all().map((row) => row.id)
		} finally {
			database.close()
		}
	}
}

function vacuumInto(path: string, destination: string): void {
	const database = new Database(path)
	try {
		database.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`)
	} finally {
		database.close()
	}
}

type ServiceRow = { eventId: string; source: string; sequence: number; sessionId: string; kind: string; occurredAt: string }

function serviceRows(stack: LocalStack): ServiceRow[] {
	const database = new Database(stack.servicePath, { readonly: true })
	try {
		return database
			.query<ServiceRow, []>(
				`SELECT event_id AS eventId, source_instance AS source, source_sequence AS sequence,
				        session_id AS sessionId, kind, occurred_at AS occurredAt FROM events`,
			)
			.all()
	} finally {
		database.close()
	}
}

/** Puts the service database back to the backup: rows written since are gone. */
function restoreService(stack: LocalStack, backup: string): void {
	const database = new Database(stack.servicePath)
	try {
		database.exec(`ATTACH DATABASE '${backup.replaceAll("'", "''")}' AS backup`)
		database.exec(`
			DELETE FROM session_threads WHERE NOT EXISTS (
				SELECT 1 FROM backup.session_threads b
				WHERE b.source_instance = session_threads.source_instance AND b.session_id = session_threads.session_id);
			DELETE FROM events WHERE event_id NOT IN (SELECT event_id FROM backup.events);
			DELETE FROM source_owners WHERE source_instance NOT IN (SELECT source_instance FROM backup.source_owners);
		`)
		database.exec('DETACH DATABASE backup')
	} finally {
		database.close()
	}
}

type Outcome = {
	recorded: Recorded[]
	rows: ServiceRow[]
	known: Set<string>[]
	outbox: Set<string>[]
	lostToServiceRestore: Set<string>
	counts: { pending: number; conflict: number; rejected: number }[]
	pendingLinks: number[]
	finalSyncs: { authoritativeSummary: boolean; errorKind?: string }[]
	cached: (AuthoritativeSummary | undefined)[]
	service: AuthoritativeSummary
}

async function runScenario(installCount: number, ops: readonly Op[]): Promise<Outcome> {
	const stack = createLocalStack()
	const installs: Installation[] = []
	const recorded: Recorded[] = []
	const open: string[][] = Array.from({ length: installCount }, () => [])
	let serviceBackup: string | undefined
	let lostToServiceRestore = new Set<string>()
	let turn = 0
	try {
		for (let index = 0; index < installCount; index++) installs.push(new Installation(stack, index))
		const record = (install: number, kind: 'start' | 'end', messageId: string) => {
			turn += 1
			// Increasing, in the past, and spread over a few hours of the fixture's day.
			const atMs = stack.nowMs - (400 - turn * 3) * minute
			const store = installs[install]!.stores[0]!
			const event =
				kind === 'start'
					? store.record({ threadId: `T-${install}`, messageId, kind, atMs })
					: store.recordEndIfStarted({ threadId: `T-${install}`, messageId, kind, status: 'done', atMs })
			if (event) {
				recorded.push({
					eventId: event.event_id, install, sessionId: event.session_id, kind: event.kind,
					occurredAt: event.occurred_at, order: recorded.length,
				})
			}
		}

		for (const op of ops) {
			switch (op.kind) {
				case 'start': {
					const messageId = `m-${turn}`
					record(op.install, 'start', messageId)
					open[op.install]!.push(messageId)
					break
				}
				case 'end': {
					const messageId = open[op.install]!.shift()
					if (messageId) record(op.install, 'end', messageId)
					break
				}
				case 'sync':
					await installs[op.install]!.sync(op.process, op.faults)
					break
				case 'concurrentSync':
					await Promise.all([installs[op.install]!.sync(0, op.faults[0]), installs[op.install]!.sync(1, op.faults[1])])
					break
				case 'pluginBackup':
					installs[op.install]!.takeBackup()
					break
				case 'pluginRestore':
					await installs[op.install]!.restore()
					break
				case 'serviceBackup':
					serviceBackup = join(stack.directory, `service-backup-${turn}-${Math.random()}.sqlite`)
					vacuumInto(stack.servicePath, serviceBackup)
					break
				case 'serviceRestore':
					if (serviceBackup) {
						const before = new Set(serviceRows(stack).map((row) => row.eventId))
						restoreService(stack, serviceBackup)
						const after = new Set(serviceRows(stack).map((row) => row.eventId))
						for (const id of before) if (!after.has(id)) lostToServiceRestore.add(id)
					}
					break
			}
		}

		// Drain: no more faults, every installation syncs until nothing is pending.
		for (let round = 0; round < 6; round++) {
			for (const install of installs) await install.sync(0)
		}
		const finalSyncs = []
		for (const install of installs) finalSyncs.push(await install.sync(0))
		// A lost event may have been delivered again later from another copy; it is not lost then.
		const stored = new Set(serviceRows(stack).map((row) => row.eventId))
		lostToServiceRestore = new Set([...lostToServiceRestore].filter((id) => !stored.has(id)))

		return {
			recorded,
			rows: serviceRows(stack),
			known: installs.map((install) => new Set(install.knownEventIds())),
			outbox: installs.map((install) => new Set(install.outboxEventIds())),
			lostToServiceRestore,
			counts: installs.map((install) => install.stores[0]!.outboxCounts()),
			pendingLinks: installs.map((install) => install.stores[0]!.pendingThreadSessions().length),
			finalSyncs,
			cached: installs.map((install) => install.stores[0]!.cachedSummary()?.summary),
			service: await stack.client.fetchSummary(stack.token),
		}
	} finally {
		for (const install of installs) await install.close()
		await stack.close()
	}
}

// ---------------------------------------------------------------------------------------------
// Invariants, named as in formal/quint/cukupSync.qnt
// ---------------------------------------------------------------------------------------------

function AtMostOncePerEventId(outcome: Outcome) {
	expect(new Set(outcome.rows.map((row) => row.eventId)).size).toBe(outcome.rows.length)
}

function AtMostOncePerSequence(outcome: Outcome) {
	expect(new Set(outcome.rows.map((row) => `${row.source}:${row.sequence}`)).size).toBe(outcome.rows.length)
}

function NoPhantomEvents(outcome: Outcome) {
	const recorded = new Map(outcome.recorded.map((event) => [event.eventId, event]))
	for (const row of outcome.rows) {
		const event = recorded.get(row.eventId)
		expect(event).toBeDefined()
		expect({ sessionId: row.sessionId, kind: row.kind, occurredAt: row.occurredAt }).toEqual({
			sessionId: event!.sessionId, kind: event!.kind, occurredAt: event!.occurredAt,
		})
	}
}

/**
 * An installation deletes an event from its outbox only once the service has stored it. After a
 * service restore, events the restore removed are the exception.
 */
function AckImpliesStored(outcome: Outcome) {
	const stored = new Set(outcome.rows.map((row) => row.eventId))
	outcome.known.forEach((known, install) => {
		for (const id of known) {
			if (outcome.outbox[install]!.has(id) || outcome.lostToServiceRestore.has(id)) continue
			expect(stored.has(id)).toBeTrue()
		}
	})
}

/**
 * After the network is healthy again, every event an installation still knows about is stored.
 * Events that a restore removed from the plugin or the service are the exception.
 */
function NoLostEvents(outcome: Outcome) {
	const stored = new Set(outcome.rows.map((row) => row.eventId))
	for (const counts of outcome.counts) expect(counts.pending).toBe(0)
	for (const known of outcome.known) {
		for (const id of known) if (!outcome.lostToServiceRestore.has(id)) expect(stored.has(id)).toBeTrue()
	}
}

function NoConflicts(outcome: Outcome) {
	for (const counts of outcome.counts) expect(counts.conflict).toBe(0)
}

/** No evidence in these runs is future-dated, so nothing should be rejected. */
function OnlySkewedRejected(outcome: Outcome) {
	for (const counts of outcome.counts) expect(counts.rejected).toBe(0)
}

/** Thread linking never fails, so every installation finishes its sync cycle. */
function LinksNeverConflict(outcome: Outcome) {
	for (const pending of outcome.pendingLinks) expect(pending).toBe(0)
	for (const result of outcome.finalSyncs) expect(result).toEqual({ authoritativeSummary: true })
}

/** Once quiet, every installation shows the service's summary. */
function ConvergesWhenQuiet(outcome: Outcome) {
	for (const cached of outcome.cached) {
		expect(cached?.daily.worked_minutes).toBe(outcome.service.daily.worked_minutes)
		expect(cached?.weekly.worked_minutes).toBe(outcome.service.weekly.worked_minutes)
	}
}

const invariants = {
	AtMostOncePerEventId,
	AtMostOncePerSequence,
	NoPhantomEvents,
	AckImpliesStored,
	NoLostEvents,
	NoConflicts,
	OnlySkewedRejected,
	LinksNeverConflict,
	ConvergesWhenQuiet,
}

function checkAll(outcome: Outcome) {
	for (const [name, check] of Object.entries(invariants)) {
		try {
			check(outcome)
		} catch (error) {
			throw new Error(`${name} does not hold: ${(error as Error).message}`)
		}
	}
}

// The two restore faults that formal/quint/cukupSync.qnt found, as fixed cases that every run
// checks before the random ones.
const restoredPluginReusesSequence: Op[] = [
	{ kind: 'pluginBackup', install: 0 },
	{ kind: 'start', install: 0 },
	{ kind: 'sync', install: 0, process: 0, faults: { upload: 'ok', link: 'ok', other: 'ok' } },
	{ kind: 'pluginRestore', install: 0 },
	{ kind: 'start', install: 0 },
]
const restoredServiceLosesUnlinkedStart: Op[] = [
	{ kind: 'serviceBackup' },
	{ kind: 'start', install: 0 },
	{ kind: 'sync', install: 0, process: 0, faults: { upload: 'ok', link: 'dropRequest', other: 'ok' } },
	{ kind: 'serviceRestore' },
]

describe('plugin-to-service sync', () => {
	for (const [name, config, examples] of [
		['with lost, repeated and concurrent requests', { installs: 2, pluginRestore: false, serviceRestore: false }, []],
		['when a plugin database goes back to an older copy', { installs: 1, pluginRestore: true, serviceRestore: false }, [restoredPluginReusesSequence]],
		['when the service database goes back to an older backup', { installs: 1, pluginRestore: false, serviceRestore: true }, [restoredServiceLosesUnlinkedStart]],
	] as const) {
		test(`keeps every invariant ${name}`, async () => {
			await fc.assert(
				fc.asyncProperty(fc.array(opArbitrary(config), { minLength: 1, maxLength: 40 }), async (ops) => {
					checkAll(await runScenario(config.installs, ops))
				}),
				{ numRuns: runs(100), examples: examples.map((ops) => [ops]) },
			)
		}, 120_000 * runScale)
	}
})
