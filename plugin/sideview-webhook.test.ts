import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { CreateWebhookOptions, PluginAPI, WebhookEvent, WebhookHandlerContext } from '@ampcode/plugin'
import { publishSideviewSnapshot, SideviewPublishError } from './sideview-publisher.ts'
import { registerSideviewWebhook } from './sideview-webhook.ts'

const secret = 'a'.repeat(64)
const url = 'https://amp.invalid/private-capability'
const owner = 'T-test-owner'
const wireBody = '{"type":"summary.changed"}'

test('registration is opt-in in exactly one Orb thread and keeps the capability private', async () => {
	const root = await mkdtemp(join(tmpdir(), 'cukup-webhook-test-'))
	try {
		const armed = {
			CUKUP_SIDEVIEW_WEBHOOK_THREAD_ID: owner,
			CUKUP_SIDEVIEW_WEBHOOK_SECRET: secret,
			AMP_THREAD_ID: owner,
			AMP_CURRENT_THREAD_ID: owner,
			AMP_ORB: '1',
			AMP_PROJECT_ID: 'e068fe2a-7bee-4d2d-af39-af4e24415250',
		}
		const registrations: CreateWebhookOptions[] = []
		const messages: string[] = []
		const logger = { log: (value: string) => { messages.push(value) } }
		const amp = {
			createWebhook: async (options: CreateWebhookOptions) => { registrations.push(options); return { url } },
			system: { ampURL: new URL('https://ampcode.com') },
			logger,
		} as PluginAPI
		let calls = 0
		const publish = async (signal: AbortSignal) => {
			calls++
			if (calls === 1) throw new Error(`private error mentioning ${url} and ${secret}`)
			if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
			throw new SideviewPublishError('cancelled')
		}
		for (const env of [{},
			{ ...armed, CUKUP_SIDEVIEW_WEBHOOK_SECRET: '' }, { ...armed, CUKUP_SIDEVIEW_WEBHOOK_SECRET: 'wrong' },
			{ ...armed, CUKUP_SIDEVIEW_WEBHOOK_THREAD_ID: undefined }, { ...armed, AMP_THREAD_ID: 'T-other' },
			{ ...armed, AMP_CURRENT_THREAD_ID: 'T-other' }, { ...armed, AMP_PROJECT_ID: 'other' }, { ...armed, AMP_ORB: '0' },
		]) await registerSideviewWebhook(amp, env, root, publish)
		await registerSideviewWebhook({ ...amp, system: { ...amp.system, ampURL: new URL('https://other.invalid') } }, armed, root, publish)
		expect(registrations).toHaveLength(0)
		await chmod(root, 0o755)
		await registerSideviewWebhook(amp, armed, root, publish)
		expect(registrations).toHaveLength(0)
		await chmod(root, 0o700)
		const urlFile = join(root, 'cukup-sideview-webhook-url')
		await writeFile(urlFile, 'old', { mode: 0o644 })
		await registerSideviewWebhook(amp, armed, root, publish)
		await registerSideviewWebhook(amp, armed, root, publish)
		const nextOwner = 'T-test-next-owner'
		await registerSideviewWebhook(amp, { ...armed, CUKUP_SIDEVIEW_WEBHOOK_THREAD_ID: nextOwner,
			AMP_THREAD_ID: nextOwner, AMP_CURRENT_THREAD_ID: nextOwner }, root, publish)
		expect(registrations[0]!.key).toBe(registrations[1]!.key)
		expect(registrations[0]!.key).not.toBe('cukup-sideview-summary-changed-v1')
		expect(registrations[2]!.key).not.toBe(registrations[0]!.key)
		expect(registrations[0]!.headers).toEqual(['authorization'])
		expect(await readFile(urlFile, 'utf8')).toBe(url)
		expect((await stat(urlFile)).mode & 0o777).toBe(0o600)
		expect(await readdir(root)).toEqual(['cukup-sideview-webhook-url'])
		const deliver = ({ authorization = `Bearer ${secret}`, body = wireBody, thread = owner, signal = new AbortController().signal } = {}) =>
			registrations[0]!.handler({ id: 'same-delivery-id', body: Buffer.from(body), headers: { authorization },
				payload: null, metadata: {}, receivedAt: new Date().toISOString() } satisfies WebhookEvent,
				{ thread: { id: thread }, signal, logger } as WebhookHandlerContext)
		await deliver({ authorization: `bearer ${secret}` })
		await deliver({ authorization: `Bearer ${'b'.repeat(64)}` })
		await deliver({ body: '{"type":"summary.changed","data":1}' })
		await deliver({ thread: 'T-other' })
		await deliver({ signal: AbortSignal.abort() })
		expect(calls).toBe(0)
		await deliver() // Persistent failure is acknowledged; its raw error is not logged.
		const controller = new AbortController()
		const inFlight = deliver({ signal: controller.signal })
		controller.abort()
		await inFlight
		expect(calls).toBe(2)
		expect(messages).toEqual(['Cukup Sideview: url-file', 'Cukup Sideview: publish', 'Cukup Sideview: cancelled'])
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})

test('loopback summaries publish verified snapshot-only commits without racing or regressing main', async () => {
	const root = await mkdtemp(join(tmpdir(), 'cukup-publisher-test-'))
	const remote = join(root, 'fixture.git')
	const seed = join(root, 'seed')
	const sshKey = join(root, 'fixture-key')
	const signers = join(root, 'allowed-signers')
	const path = 'sideviews/cukup-preview/sideview.html'
	const template = '\ufeff<title>Cukup</title>\r\n<script>\r\nconst snapshot = [null,null]\r\nconst timeline = null\r\nconst workweek = null\r\n</script>\r\n'
	const gitEnvironment = {
		GIT_CONFIG_COUNT: '6',
		GIT_CONFIG_KEY_0: 'gpg.format', GIT_CONFIG_VALUE_0: 'ssh',
		GIT_CONFIG_KEY_1: 'gpg.ssh.program', GIT_CONFIG_VALUE_1: 'ssh-keygen',
		GIT_CONFIG_KEY_2: 'gpg.ssh.allowedSignersFile', GIT_CONFIG_VALUE_2: signers,
		GIT_CONFIG_KEY_3: 'user.signingKey', GIT_CONFIG_VALUE_3: sshKey,
		GIT_CONFIG_KEY_4: 'user.name', GIT_CONFIG_VALUE_4: 'Local Fixture',
		GIT_CONFIG_KEY_5: 'user.email', GIT_CONFIG_VALUE_5: 'fixture@example.invalid',
	}
	const savedEnvironment = Object.fromEntries(Object.keys(gitEnvironment).map((key) => [key, process.env[key]]))
	const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env } })
	let asOf = '2026-12-01T01:00:00Z'
	let playAsOf: string | undefined
	let worked = 37
	const activity = { work: '001' + '0'.repeat(285), play: '100' + '0'.repeat(285), all: '101' + '0'.repeat(285) }
	let workweek: string | undefined = '01002'
	let failed = false
	let legacyService = false
	let onRequests: (() => void) | undefined
	let requests: string[] = []
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch(req) {
		const url = new URL(req.url)
		const track = url.searchParams.get('track')
		if (req.method !== 'GET' || req.headers.get('authorization') !== 'Bearer fixture-oidc' || url.pathname !== '/v1/summary' ||
			(track !== 'work' && track !== 'play' && track !== 'all')) return new Response(null, { status: 401 })
		requests.push(track)
		onRequests?.()
		if (failed && track === 'play') return new Response(null, { status: 503 })
		if (legacyService && url.searchParams.has('timeline')) return new Response(null, { status: 400 })
		const period = track === 'work'
			? { worked_minutes: worked, target_minutes: 240, status: 'UNDER', difference_minutes: 240 - worked }
			: { worked_minutes: 12, target_minutes: 90, upper_limit_minutes: 105, status: 'WITHIN', difference_minutes: 78 }
		return Response.json({ schema_version: 1, track, timezone: 'Asia/Jakarta', as_of: track === 'play' ? playAsOf ?? asOf : asOf,
			daily: period, weekly: period, ...(url.searchParams.get('timeline') === '1' ? {
				daily_activity: activity[track], ...(track === 'work' ? { workweek } : {}),
			} : {}) })
	} })
	try {
		Object.assign(process.env, gitEnvironment)
		execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', sshKey])
		await writeFile(signers, `fixture@example.invalid ${await readFile(`${sshKey}.pub`, 'utf8')}`)
		await mkdir(seed)
		git(seed, 'init', '--quiet', '--initial-branch=main')
		await mkdir(dirname(join(seed, path)), { recursive: true })
		await writeFile(join(seed, path), template)
		git(seed, 'add', '--', path)
		git(seed, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Fixture')
		git(root, 'clone', '--quiet', '--bare', '--', seed, remote)
		const head = () => git(remote, 'rev-parse', 'main').trim()
		const blob = () => git(remote, 'cat-file', 'blob', `main:${path}`)
		const seedCommit = head()
		const options = { remote, serviceURL: server.url.origin, checkoutRoot: root, getToken: async () => 'fixture-oidc' }
		const signal = new AbortController().signal
		const publish = () => publishSideviewSnapshot(options, signal)
		expect(await publish()).toBe('published')
		const first = head()
		git(remote, 'verify-commit', first)
		expect(git(remote, 'rev-parse', 'main^').trim()).toBe(seedCommit)
		expect(git(remote, 'diff', '--name-only', seedCommit, first).trim()).toBe(path)
		expect(blob()).toBe(template.replace('[null,null]', JSON.stringify(['2026-12-01T01:00:00.000Z', [
			[[37, 240, null, 'UNDER'], [37, 240, null, 'UNDER']],
			[[12, 90, 105, 'WITHIN'], [12, 90, 105, 'WITHIN']],
			[[12, 90, 105, 'WITHIN'], [12, 90, 105, 'WITHIN']],
		]])).replace('const timeline = null', `const timeline = ${JSON.stringify(['2026-12-01T01:00:00.000Z', [activity.work, activity.play, activity.all]])}`)
			.replace('const workweek = null', 'const workweek = ["2026-12-01T01:00:00.000Z","01002"]'))
		expect([...requests].sort()).toEqual(['all', 'play', 'work'])
		expect(await publish()).toBe('unchanged') // At-least-once redelivery has no second Git effect.
		asOf = '2026-12-01T16:59:59Z'
		expect(await publish()).toBe('unchanged')
		activity.work = '010' + '0'.repeat(285)
		const totals = blob().match(/^const snapshot = .+$/m)![0]
		expect(await publish()).toBe('published') // Timing can change without changing the totals.
		expect(blob()).toContain(totals)
		expect(blob()).toContain(`const timeline = ${JSON.stringify(['2026-12-01T16:59:59.000Z', [activity.work, activity.play, activity.all]])}`)
		const timing = head()
		asOf = '2026-12-01T16:59:59.500Z'
		workweek = '02001' // A swap of half and full days preserves the weekly work target.
		expect(await publish()).toBe('published')
		expect(blob()).toBe(git(remote, 'cat-file', 'blob', `${timing}:${path}`)
			.replace('["2026-12-01T01:00:00.000Z","01002"]', '["2026-12-01T16:59:59.500Z","02001"]'))
		const shifted = head()
		asOf = '2026-12-01T00:00:00Z'
		worked = 40
		expect(await publish()).toBe('unchanged')
		asOf = '2026-12-01T17:00:01Z'
		playAsOf = '2026-12-01T16:59:59Z'
		await expect(publish()).rejects.toMatchObject({ stage: 'summary' })
		playAsOf = undefined
		failed = true
		await expect(publish()).rejects.toMatchObject({ stage: 'summary' })
		failed = false
		const abort = new AbortController()
		onRequests = () => abort.abort()
		await expect(publishSideviewSnapshot(options, abort.signal)).rejects.toMatchObject({ stage: 'cancelled' })
		onRequests = undefined
		process.env.GIT_CONFIG_VALUE_2 = join(root, 'untrusted-signers')
		await expect(publish()).rejects.toMatchObject({ stage: 'verify' })
		process.env.GIT_CONFIG_VALUE_2 = signers
		expect(head()).toBe(shifted)
		worked = 37
		expect(await publish()).toBe('published') // Unchanged values on a new Jakarta day still publish.
		const rollover = head()
		let competitor = ''
		let attempts = 0
		requests = []
		expect(await publishSideviewSnapshot({ ...options, async getToken() {
			if (++attempts === 1) {
				// The other writer wins after our clone and before our summary reads.
				asOf = '2026-12-01T18:00:00Z'
				worked = 42
				expect(await publish()).toBe('published')
				competitor = head()
				asOf = '2026-12-01T17:30:00Z'
				worked = 40
			}
			return 'fixture-oidc'
		} }, signal)).toBe('unchanged')
		expect(attempts).toBe(2)
		expect(requests).toHaveLength(9) // Winner, losing attempt, and fresh reads after re-cloning.
		expect(head()).toBe(competitor)
		expect(git(remote, 'rev-parse', 'main^').trim()).toBe(rollover)
		git(remote, 'verify-commit', competitor)
		expect(blob()).toContain('2026-12-01T18:00:00.000Z')

		const weekBeforeRollback = blob().match(/^const workweek = .+$/m)![0]
		workweek = undefined // The first timeline service did not send a working week.
		asOf = '2026-12-01T18:30:00Z'
		worked = 43
		expect(await publish()).toBe('published')
		expect(blob()).toContain('[[43,240,null,"UNDER"]')
		expect(blob()).toContain(weekBeforeRollback)

		// Restore totals-only HTML before rolling back the service.
		git(seed, 'pull', '--ff-only', remote, 'main')
		await writeFile(join(seed, path), blob().replace(/^const (timeline|workweek) = .*\r\n/gm, ''))
		git(seed, 'add', '--', path)
		git(seed, 'commit', '--quiet', '--no-gpg-sign', '-m', 'Restore totals-only HTML')
		git(seed, 'push', '--quiet', '--', remote, 'main')
		legacyService = true
		asOf = '2026-12-01T19:00:00Z'
		worked = 45
		expect(await publish()).toBe('published')
		expect(blob()).toContain('[[45,240,null,"UNDER"]')
		expect(blob()).not.toContain('const timeline =')
		expect((await readdir(root)).filter((name) => name.startsWith('cukup-sideview-'))).toEqual([])
	} finally {
		await server.stop(true)
		for (const [key, value] of Object.entries(savedEnvironment)) {
			if (value === undefined) delete process.env[key]
			else process.env[key] = value
		}
		await rm(root, { recursive: true, force: true })
	}
}, 15_000)
