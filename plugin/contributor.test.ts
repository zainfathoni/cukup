import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../service/app.ts'
import { ServiceLogger } from '../service/logger.ts'
import { ServiceStore } from '../service/store.ts'
import contributor from './contributor.ts'

test('only the matching orb uploads, without project lookups, thread links or personal reports', async () => {
	const root = mkdtempSync(join(tmpdir(), 'cukup-contributor-'))
	const store = new ServiceStore(join(root, 'service', 'state.sqlite'))
	const token = 'synthetic-contributor-token'.repeat(2)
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
			const tools = new Map<string, () => Promise<string>>()
			let failSubscription = false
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
			await hooks.get('agent.end')!(event, ctx)
			expect([...tools.keys()]).toEqual(['work_hours_sync_status'])
			const status = tools.get('work_hours_sync_status')!
			const expected = alias === 'wrong' ? '2 pending' : '0 pending'
			const ready = alias === 'wrong' ? 'Upload issue' : 'Tracking active'
			for (let attempt = 0; attempt < 100 && !(await status()).includes(ready); attempt++) {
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
