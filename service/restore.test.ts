import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { copyFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CukupServiceClient } from '../plugin/protocol.ts'
import { WorkHoursStore } from '../plugin/store.ts'
import { SyncEngine } from '../plugin/sync.ts'
import { createLocalStack, type LocalStack } from './fixture.ts'

const minute = 60_000

function recordTurn(store: WorkHoursStore, messageId: string, startMinutesAgo: number, endMinutesAgo: number, nowMs: number) {
	store.record({ threadId: 'T-restore', messageId, kind: 'start', atMs: nowMs - startMinutesAgo * minute })
	store.recordEndIfStarted({
		threadId: 'T-restore', messageId, kind: 'end', status: 'done', atMs: nowMs - endMinutesAgo * minute,
	})
}

function syncFor(stack: LocalStack, store: WorkHoursStore, client = stack.client): SyncEngine {
	return new SyncEngine({
		store,
		client,
		tokenProvider: { getToken: async () => stack.token },
		now: () => stack.nowMs,
		executorProfile: { kind: 'local', hostname: 'synthetic-machine' },
	})
}

function snapshot(path: string, destination: string): void {
	const database = new Database(path)
	try {
		database.exec(`VACUUM INTO '${destination}'`)
	} finally {
		database.close()
	}
}

test('a plugin database restored from an older copy renumbers new turns instead of stranding them', async () => {
	const stack = createLocalStack()
	const copy = join(stack.directory, 'state-copy.sqlite')
	let restored: WorkHoursStore | undefined
	let restoredSync: SyncEngine | undefined
	try {
		recordTurn(stack.pluginStore, 'first', 120, 100, stack.nowMs)
		snapshot(stack.pluginPath, copy)
		recordTurn(stack.pluginStore, 'second', 90, 70, stack.nowMs)
		expect((await stack.sync.runNow()).errorKind).toBeUndefined()
		expect(stack.serviceStore.events()).toHaveLength(4)

		// Put the older copy back. Its next source_sequence is 3, which the service already holds.
		await stack.sync.dispose()
		stack.pluginStore.close()
		for (const suffix of ['', '-wal', '-shm']) rmSync(stack.pluginPath + suffix, { force: true })
		copyFileSync(copy, stack.pluginPath)
		restored = new WorkHoursStore(stack.pluginPath)
		restoredSync = syncFor(stack, restored)

		recordTurn(restored, 'third', 40, 20, stack.nowMs)
		expect((await restoredSync.runNow()).errorKind).toBeUndefined()

		expect(restored.outboxCounts()).toEqual({ pending: 0, conflict: 0, rejected: 0 })
		const stored = stack.serviceStore.events()
		expect(stored).toHaveLength(6)
		expect(new Set(stored.map((event) => event.sourceSequence)).size).toBe(6)
		// Turns 120-100, 90-70 and 40-20 minutes ago, each with 15 minutes of grace: 65 + 35.
		expect((await stack.client.fetchSummary(stack.token)).daily.worked_minutes).toBe(100)
	} finally {
		await restoredSync?.dispose()
		restored?.close()
		await stack.close()
	}
})

test('after a service restore, a session the service no longer has does not block sync', async () => {
	const stack = createLocalStack()
	let failLinks = true
	const flaky = new CukupServiceClient(
		'https://api.example.test',
		async (input, init) => {
			const request = new Request(input, init)
			if (failLinks && new URL(request.url).pathname === '/v1/thread-sessions:batch') {
				return new Response('{}', { status: 503 })
			}
			return stack.fetch(request)
		},
		() => stack.nowMs,
	)
	const sync = syncFor(stack, stack.pluginStore, flaky)
	try {
		recordTurn(stack.pluginStore, 'lost', 60, 40, stack.nowMs)
		// The start is delivered and deleted from the outbox, but linking it fails for now.
		expect((await sync.runNow()).errorKind).toBe('service')
		expect(stack.pluginStore.outboxCounts().pending).toBe(0)
		expect(stack.pluginStore.pendingThreadSessions()).toHaveLength(1)

		// The service goes back to a backup taken before the turn arrived.
		const raw = new Database(stack.servicePath)
		try {
			raw.exec('DELETE FROM events')
		} finally {
			raw.close()
		}
		failLinks = false

		const result = await sync.runNow()
		expect(result).toEqual({ authoritativeSummary: true })
		expect(stack.pluginStore.pendingThreadSessions()).toHaveLength(0)

		recordTurn(stack.pluginStore, 'next', 20, 10, stack.nowMs)
		expect(await sync.runNow()).toEqual({ authoritativeSummary: true })
		expect(stack.pluginStore.cachedSummary()?.summary.daily.worked_minutes).toBe(20)
	} finally {
		await sync.dispose()
		await stack.close()
	}
})
