import { connect, type ClientHttp2Session } from 'node:http2'
import { importPKCS8, SignJWT } from 'jose'
import type { SendPush, Subscription } from './live-activity.ts'
import type { ServiceLogger } from './logger.ts'

type Environment = Subscription['environment']
const origins = {
	sandbox: 'https://api.sandbox.push.apple.com',
	production: 'https://api.push.apple.com',
}

export async function configureApns(env: NodeJS.ProcessEnv, logger: ServiceLogger, open = connect) {
	const senders = new Map<Environment, SendPush>()
	const sessions = new Set<ClientHttp2Session>()
	for (const environment of ['sandbox', 'production'] as const) {
		const secret = env[`CUKUP_APNS_${environment.toUpperCase()}`]
		if (!secret) continue
		try {
			const [kid, encoded] = secret.split(':')
			if (!/^[A-Z0-9]{10}$/.test(kid)) throw new Error('Invalid key ID')
			const key = await importPKCS8(Buffer.from(encoded, 'base64').toString(), 'ES256')
			let session: ClientHttp2Session | undefined
			let jwt: Promise<string> | undefined
			let refresh = 0
			senders.set(environment, async (activity, body) => {
				try {
					const now = Math.floor(Date.now() / 1000)
					if (!jwt || now >= refresh) {
						jwt = new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid })
							.setIssuer('4DWX3LN39N').setIssuedAt(now).sign(key)
						refresh = now + 30 * 60
					}
					const authorization = `bearer ${await jwt}`
					if (!session || session.closed || session.destroyed) {
						session = open(origins[environment])
						const client = session
						sessions.add(client)
						client.on('close', () => sessions.delete(client))
						client.on('error', () => client.destroy())
						client.on('goaway', () => client.close())
						client.setTimeout(120_000, () => client.close())
					}
					const { status, reason } = await post(session, authorization, activity, body)
					if (status === 200) return 'sent'
					logger.error('apns_rejected', { environment, status })
					if (status === 410 || reason === 'BadDeviceToken' || reason === 'DeviceTokenNotForTopic') return 'invalid'
				} catch {
					logger.error('apns_unavailable', { environment })
				}
				return 'retry'
			})
		} catch {
			logger.error('apns_disabled', { environment, error: 'invalid_key' })
		}
	}
	return { senders, close: () => { for (const session of sessions) session.destroy() } }
}

function post(session: ClientHttp2Session, authorization: string, activity: Subscription, body: Parameters<SendPush>[1]) {
	return new Promise<{ status: number; reason?: string }>((resolve, reject) => {
		const stream = session.request({
			':method': 'POST', ':path': `/3/device/${activity.token}`, authorization,
			'apns-topic': 'dev.cukup.time.push-type.liveactivity', 'apns-push-type': 'liveactivity',
			'apns-priority': body.aps.event === 'end' ? '10' : '5',
			'apns-expiration': String('stale-date' in body.aps ? body.aps['stale-date'] : Math.floor(activity.expires_ms / 1000)),
		})
		let status = 0
		let response = ''
		const timeout = setTimeout(() => { reject(); session.destroy() }, 10_000)
		stream.on('response', headers => { status = Number(headers[':status']) })
		stream.on('data', chunk => { response += chunk })
		stream.on('error', reject)
		stream.on('close', () => { clearTimeout(timeout); reject() })
		stream.on('end', () => {
			try { resolve({ status, reason: response ? JSON.parse(response).reason : undefined }) }
			catch { reject() }
		})
		stream.end(JSON.stringify(body))
	})
}
