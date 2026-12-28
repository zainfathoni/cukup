import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../service/app.ts'
import { parseGroups } from '../service/groups.ts'
import { runnerBinding } from '../service/runner-binding.ts'
import { ServiceLogger } from '../service/logger.ts'
import { ServiceStore } from '../service/store.ts'
import contributor from './contributor.ts'
import owner from './index.ts'

test('private runners isolate accounts, credentials and offline queues on one machine', async () => {
	const root = mkdtempSync(join(tmpdir(), 'cukup-runner-'))
	const directory = join(root, 'cukup', 'contributors')
	mkdirSync(directory, { recursive: true })
	const origin = 'https://api.example.test'
	const aliases = new Map<string, string>()
	const store = new ServiceStore(join(root, 'service', 'db'), aliases)
	const app = createApp({ store, apiHostname: 'api.example.test', dashboardHostname: 'example.test',
		logger: new ServiceLogger(() => {}), oidcVerifier: { verify: async () => false } })
	const original = globalThis.fetch
	const settings = { XDG_CONFIG_HOME: root, XDG_STATE_HOME: root, CUKUP_SERVICE_URL: 'https://wrong.test',
		CUKUP_PROJECT_ALIAS: 'wrong', CUKUP_OWNER_USER_ID: 'owner' }
	const previous = new Map(Object.keys(settings).map(key => [key, process.env[key]]))
	const path = (id: string) => join(directory, createHash('sha256').update(id).digest('hex') + '.json')
	function issue(id: string, alias: string, replace?: string) {
		const binding = runnerBinding(id, origin, alias)
		aliases.set(binding, alias)
		const issued = store.issueRunner(binding, 'desk', replace)
		const file = JSON.stringify({ origin, alias, token: issued.token })
		writeFileSync(path(id), file, { mode: 0o600 })
		return { file, ...issued }
	}
	let offline = true
	const requests: string[] = []
	async function turn(id: string, message: string, owned = true) {
		const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>()
		let dispose = async () => {}
		contributor({ system: { user: { id }, executor: { kind: 'local' } }, registerCommand() {}, registerTool() {},
			threads: { get: () => ({
				labels: async () => { if (!owned) throw new Error('denied'); return ['private-label'] },
				state: { get: async () => owned ? 'idle' : 'running', subscribe: () => ({ unsubscribe() {} }) },
			}) },
			on: hooks.set.bind(hooks), onDispose(callback: typeof dispose) { dispose = callback } } as never)
		const event = { id: message, thread: { id: 'private-thread' }, status: 'done' }
		for (const hook of ['session.start', 'agent.start', 'agent.end']) await hooks.get(hook)?.(event, { ui: { notify() {} } })
		await dispose()
		return hooks.size > 0
	}
	try {
		Object.assign(process.env, settings)
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			const request = new Request(url, init)
			requests.push(url + ' ' + await request.clone().text())
			if (offline) throw new Error('offline')
			return app.fetch(request)
		}) as typeof fetch
		const first = issue('first', 'studio')
		writeFileSync(path('second'), first.file, { mode: 0o600 })
		expect(await turn('second', 'wrong-user')).toBeFalse()
		chmodSync(path('first'), 0o644)
		expect(await turn('first', 'unsafe')).toBeFalse()
		chmodSync(path('first'), 0o600)
		owner({ system: { user: { id: 'first' }, executor: { kind: 'local' } }, logger: { log() {} } } as never)
		expect(existsSync(join(root, 'amp-work-hours', 'state.sqlite'))).toBeFalse()
		expect(requests).toHaveLength(0)
		expect(await turn('first', 'one')).toBeTrue()
		offline = false
		issue('second', 'lab')
		await turn('second', 'other-member', false)
		expect(store.events()).toHaveLength(0)
		await turn('second', 'one')
		expect(store.events().map(e => e.projectSlug)).toEqual(['lab', 'lab'])
		issue('first', 'studio', first.tokenId)
		await turn('first', 'two')
		expect(store.events().filter(e => e.projectSlug === 'studio')).toHaveLength(4)
		expect(requests.join(' ')).not.toMatch(/private-|wrong|summary|thread-sessions|executor-profile/)
	} finally {
		globalThis.fetch = original
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
		store.close()
		rmSync(root, { recursive: true, force: true })
	}
})

test('only the matching orb uploads, without project lookups, thread links or personal reports', async () => {
	const root = mkdtempSync(join(tmpdir(), 'cukup-contributor-'))
	const store = new ServiceStore(join(root, 'service', 'state.sqlite'))
	const token = 'synthetic-contributor-token'.repeat(2)
	store.seedGroups(parseGroups([{ name: 'Studio', projects: ['studio'], track: 'work' }]))
	const app = createApp({ store, apiHostname: 'api.example.test', dashboardHostname: 'example.test',
		logger: new ServiceLogger(() => {}), oidcVerifier: { verify: async value => value === token &&
			{ kind: 'oidc', contributor: { namespace: 'account', alias: 'studio' } } } })
	const settings = { XDG_STATE_HOME: root, CUKUP_SERVICE_URL: 'https://api.example.test',
		CUKUP_PROJECT_ALIAS: 'studio', AMP_PROJECT_ID: 'private-project' }
	const previous = new Map(Object.keys(settings).map(key => [key, process.env[key]]))
	const originalFetch = globalThis.fetch
	const requests: string[] = []
	const commands: string[] = []
	try {
		Object.assign(process.env, settings)
		globalThis.fetch = (async (url: string, init: RequestInit) => {
			const request = new Request(url, init)
			requests.push(request.url + ' ' + await request.clone().text())
			return app.fetch(request)
		}) as typeof fetch
		let message = ''
		let acknowledge = false
		let approved = false
		let responderID = 'teammate'
		const ui = {
			select: async (dialog: { message: string; options: string[] }) => {
				message = dialog.message
				return acknowledge ? dialog.options.find(option => option === 'Acknowledge tracking gap') : 'Close'
			},
			confirm: async (dialog: { requireHuman: boolean; onAnswered: (answer: { responder: { userID: string } }) => void }) => {
				expect(dialog.requireHuman).toBeTrue()
				dialog.onAnswered?.({ responder: { userID: responderID } })
				return approved
			},
			notify: async () => {},
		}
		let show = async () => {}
		function registerCommand(id: string, options: { title: string; category: string }, run: (ctx: { ui: typeof ui }) => Promise<void>) {
			expect(id).toBe('tracking-status')
			expect(options).toMatchObject({ title: 'Tracking status', category: 'cukup' })
			show = () => run({ ui })
		}
		contributor({ registerCommand, system: { executor: { kind: 'local' } } } as never)
		await show()
		expect(message).toContain('Tracking inactive')
		contributor({ registerCommand, logger: { log() {} }, system: { executor: { kind: 'remote' } } } as never)
		await show()
		expect(message).toContain('Check your sign-in')
		for (const alias of ['wrong', 'studio']) {
			process.env.CUKUP_PROJECT_ALIAS = alias
			const hooks = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>()
			const tools = new Map<string, (input?: Record<string, string>) => Promise<string>>()
			let failSubscription = false
			let updateState: (value: string) => void = () => {}
			let dispose = async () => {}
			contributor({
				registerCommand,
				system: { executor: { kind: 'remote' }, user: { id: 'test-user' } },
				$: async (parts: TemplateStringsArray) => {
					commands.push(parts[0]!)
					return { exitCode: 0, stdout: token, stderr: '' }
				},
				threads: { get: (id: string) => ({ state: {
					get: async () => {
						if (id === 'private-thread' && alias === 'studio') throw new Error('private-thread')
						return 'idle'
					},
					subscribe: (emit: (value: string) => void) => {
						if (failSubscription) throw new Error('private-subscription')
						updateState = emit
						emit('idle')
						return { unsubscribe() {} }
					},
				} }) },
				on: hooks.set.bind(hooks), onDispose(callback: typeof dispose) { dispose = callback },
				registerTool(tool: { name: string; execute: () => Promise<string> }) { tools.set(tool.name, tool.execute) },
			} as never)
			const event = { id: 'private-message', thread: { id: 'private-thread' }, status: 'done' }
			const ctx = { ui: { notify: async () => {} } }
			await hooks.get('agent.start')!(event, ctx)
			if (alias === 'studio') {
				updateState('awaiting-approval')
				const signal = () => store.liveSignal(store.events()[0]?.eventId ?? '')
				for (let attempt = 0; attempt < 200 && !signal(); attempt++) await Bun.sleep(5)
				expect(signal()?.state).toBe('awaiting-approval')
				expect(requests.filter(r => r.includes('/v1/live '))).toHaveLength(1)
			}
			await hooks.get('agent.end')!(event, ctx)
			expect([...tools.keys()]).toEqual(['work_hours_sync_status', 'work_hours_group_plan'])
			const plan = tools.get('work_hours_group_plan')!
			const weekStart = '2026-12-28'
			await expect(plan({ weekStart, group: 'Another' })).rejects.toThrow('only weekStart')
			if (alias === 'wrong') await expect(plan({ weekStart })).rejects.toThrow('alias mismatch')
			else {
				await expect(plan({ weekStart: '2026-12-29' })).rejects.toThrow('Monday')
				const result = JSON.parse(await plan({ weekStart }))
				expect(result.group).toBe('Studio')
				expect(result.days[6]).toEqual({ date: '2027-01-03', targetMinutes: null, policyType: null, dayOff: null, restDay: null })
			}
			const status = tools.get('work_hours_sync_status')!
			const expected = alias === 'wrong' ? '2 pending' : '0 pending'
			const ready = alias === 'wrong' ? 'Upload issue' : 'Tracking active'
			for (let attempt = 0; attempt < 100; attempt++) {
				const current = await status()
				if (current.includes(ready) && current.includes(expected)) break
				await Bun.sleep(5)
			}
			expect(await status()).toContain(`${expected}, 0 rejected, 0 conflicts`)
			const count = requests.length
			await show()
			expect(message).toBe(await status())
			expect(message).toContain(alias === 'wrong' ? 'Last confirmed upload: None yet' : ' WIB')
			expect(message).toContain(ready)
			if (alias === 'wrong') {
				expect(message).not.toContain('Historical gap')
			} else {
				expect(message).toContain('Historical gap: initial thread state read')
				expect(message).toMatch(/Observed: .* WIB/)
				acknowledge = true
				await show()
				expect(await status()).toContain('Historical gap')
				approved = true
				await show()
				expect(await status()).toContain('Historical gap')
				responderID = 'test-user'
				await show()
				expect(await status()).not.toContain('Historical gap')
				const observe = () => hooks.get('session.start')!({ thread: { id: 'retry' } }, ctx)
				failSubscription = true
				await observe()
				expect(await status()).toContain('Thread observation interrupted')
				failSubscription = false
				await observe()
				expect(await status()).not.toContain('Thread observation interrupted')
				expect(await status()).toContain('Historical gap: thread state subscription.')
				expect(await status()).not.toContain('private-')
			}
			expect(requests.length).toBe(count)
			await dispose()
			if (alias === 'wrong') expect(requests.every(r => r.endsWith('/capabilities '))).toBeTrue()
		}
		expect(store.events().map(e => e.projectSlug)).toEqual(['studio', 'studio'])
		expect(commands.every(c => c.startsWith('amp orb id-token'))).toBeTrue()
		expect(requests.join('\n')).not.toMatch(/private-|thread_key|summary|groups|work-plan|thread-sessions/)
	} finally {
		globalThis.fetch = originalFetch
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
		store.close()
		rmSync(root, { recursive: true, force: true })
	}
})
