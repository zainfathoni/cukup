import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { connect, createServer, type ClientHttp2Session, type IncomingHttpHeaders } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportPKCS8, generateKeyPair, jwtVerify } from 'jose'
import { configureApns } from './apns.ts'
import { activityDispatcher, type SendPush } from './live-activity.ts'
import { ServiceLogger } from './logger.ts'
import { ServiceStore } from './store.ts'

const owner = '123'
const registration = { action: 'register', activity_id: 'id', token: 'abcdef', environment: 'production', track: 'work' } as const
const rules = new Set(['studio'])
const directory = mkdtempSync(join(tmpdir(), 'cukup-live-'))
afterEach(() => rmSync(directory, { recursive: true, force: true }))

function fixture() {
	const store = new ServiceStore(join(directory, 'db'))
	const now = Math.ceil(Date.now() / 1000) * 1000
	const phone = store.connectPhone(owner, store.issuePhoneCode(owner, now)!, now)!
	store.changeActivity(owner, phone, registration, now)
	function start(projectSlug: string) {
		const eventId = crypto.randomUUID()
		store.ingest({ kind: 'oidc' }, {
			schemaVersion: 2, projectSlug, eventId, sourceInstance: crypto.randomUUID(),
			sourceSequence: 1, sessionId: crypto.randomUUID(), kind: 'agent.start',
			occurredAt: new Date(now).toISOString(), occurredAtMs: now,
		}, now)
		return eventId
	}
	return { store, now, phone, start }
}

test('pushes project counts, follows silent signals and retries a final end without restarting', async () => {
	const { store, now, start } = fixture()
	try {
		start('games')
		const id = start('studio')
		const sent: Parameters<SendPush>[1][] = []
		const tick = activityDispatcher(store, owner, rules, async (_, body) => {
			sent.push(body)
			return sent.length === 4 ? 'retry' : 'sent'
		})
		const t = now / 1000
		await tick(now)
		await tick(now + 5000)
		expect(sent).toEqual([{ aps: { event: 'update', timestamp: t, 'stale-date': t + 150,
			'content-state': { running: 1, waiting: 0, unconfirmed: 0, updated: t } } }])
		store.observe({ kind: 'oidc' }, [{ start_id: id, state: 'awaiting-approval', observed_ms: now + 10_000 }], now + 10_000)
		await tick(now + 20_000)
		expect(sent[1]?.aps).toMatchObject({ 'stale-date': t + 160, 'content-state': { waiting: 1, running: 0 } })
		await tick(now + 160_000)
		expect(sent[2]?.aps).toMatchObject({ event: 'update', 'content-state': { waiting: 0, unconfirmed: 1 } })
		await tick(now + 910_000)
		expect(sent[3]?.aps).toEqual({ event: 'end', timestamp: t + 910, 'dismissal-date': t + 909,
			'content-state': { running: 0, waiting: 0, unconfirmed: 0, updated: t + 910 } })
		store.observe({ kind: 'oidc' }, [{ start_id: id, state: 'running', observed_ms: now + 915_000 }], now + 915_000)
		await tick(now + 915_000)
		expect(sent[4]?.aps.event).toBe('end')
		expect(store.activities(owner, now + 915_000)).toEqual([])
	} finally { store.close() }
})

test('rotation does not extend the eight-hour registration', () => {
	const { store, now, phone } = fixture()
	try {
		const expiry = now + 8 * 3600_000
		store.changeActivity(owner, phone, { ...registration, token: 'cafe' }, expiry - 1)
		expect(store.activities(owner, expiry - 1)[0]?.token).toBe('cafe')
		expect(store.activities(owner, expiry)).toEqual([])
	} finally { store.close() }
})

test('sends a signed ActivityKit request over HTTP/2 and retires a rejected token', async () => {
	const { store, now, start } = fixture()
	const server = createServer()
	let client: ClientHttp2Session | undefined
	try {
		start('studio')
		const requests: IncomingHttpHeaders[] = []
		server.on('request', (request, response) => {
			requests.push(request.headers)
			request.resume()
			response.writeHead(requests.length === 1 ? 200 : 410)
			response.end()
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		const { port } = server.address() as { port: number }
		const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true })
		const secret = 'ABCDE12345:' + Buffer.from(await exportPKCS8(privateKey)).toString('base64')
		let origin = ''
		const { senders } = await configureApns({ CUKUP_APNS_PRODUCTION: secret }, new ServiceLogger(() => {}), url => {
			origin = String(url)
			return client = connect(`http://127.0.0.1:${port}`)
		})
		const tick = activityDispatcher(store, owner, rules, senders.get('production')!)
		await tick(now)
		expect(origin).toBe('https://api.push.apple.com')
		expect(requests[0]).toMatchObject({ ':method': 'POST', ':path': '/3/device/abcdef',
			'apns-topic': 'dev.cukup.time.push-type.liveactivity', 'apns-push-type': 'liveactivity', 'apns-priority': '5' })
		const jwt = requests[0]!.authorization!.split(' ')[1]!
		const verified = await jwtVerify(jwt, publicKey, { issuer: '4DWX3LN39N' })
		expect(verified.protectedHeader.kid).toBe('ABCDE12345')
		await tick(now + 150_000)
		expect(store.activities(owner, now + 150_000)).toEqual([])
	} finally {
		client?.destroy()
		server.close()
		store.close()
	}
})
