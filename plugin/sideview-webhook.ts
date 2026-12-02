import type { PluginAPI, WebhookEvent } from '@ampcode/plugin'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { lstat, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { publishProductionSideview, SideviewPublishError } from './sideview-publisher.ts'

// Immutable ID of ampcode.com/@zainfathoni/cukup, not just a matching checkout name.
const projectID = 'e068fe2a-7bee-4d2d-af39-af4e24415250'
const summaryChanged = Buffer.from('{"type":"summary.changed"}')

export default async function (amp: PluginAPI) {
	const uid = process.getuid?.()
	if (uid === undefined) return
	await registerSideviewWebhook(amp, process.env, `/run/user/${uid}`, publishProductionSideview)
}

export async function registerSideviewWebhook(
	amp: Pick<PluginAPI, 'createWebhook' | 'system' | 'logger'>,
	env: NodeJS.ProcessEnv,
	runtimeDirectory: string,
	publish: (signal: AbortSignal) => Promise<unknown>,
) {
	const owner = env.CUKUP_SIDEVIEW_WEBHOOK_THREAD_ID
	const secret = env.CUKUP_SIDEVIEW_WEBHOOK_SECRET
	// createWebhook uses the hosting Orb thread at load time; activeThread is UI focus, not ownership.
	if (!owner || !/^T-[a-zA-Z0-9-]+$/.test(owner) || env.AMP_THREAD_ID !== owner ||
		(env.AMP_CURRENT_THREAD_ID !== undefined && env.AMP_CURRENT_THREAD_ID !== owner) ||
		env.AMP_ORB !== '1' || env.AMP_PROJECT_ID !== projectID ||
		amp.system.ampURL.origin !== 'https://ampcode.com' ||
		!secret || !/^[a-f0-9]{64}$/.test(secret)) return

	let stage = 'url-file'
	try {
		const directory = await lstat(runtimeDirectory)
		if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o777) !== 0o700) {
			throw new Error('Unsafe runtime directory')
		}
		const authorization = Buffer.from(`Bearer ${secret}`)
		stage = 'registration'
		const { url } = await amp.createWebhook({
			// Amp pins each registration to the first thread that claims its key.
			key: `cukup-sideview-summary-changed-v1-${owner}`,
			headers: ['authorization'],
			handler: async (event, ctx) => {
				if (ctx.thread.id !== owner || ctx.signal.aborted || !isSummaryChanged(event, authorization)) return
				try {
					await publish(AbortSignal.any([ctx.signal, AbortSignal.timeout(24_000)]))
				} catch (error) {
					// A signal is only an invalidation hint. Acknowledge failures and let daily reconciliation
					// recover instead of spending an hour of native retries on persistent Git/auth failures.
					const stage = error instanceof SideviewPublishError ? error.stage : 'publish'
					ctx.logger.log(`Cukup Sideview: ${stage}`)
				}
			},
		})
		const capability = new URL(url)
		if (capability.protocol !== 'https:' || capability.username || capability.password || capability.hash) {
			throw new Error('Invalid capability URL')
		}
		stage = 'url-file'
		const temporary = join(runtimeDirectory, `cukup-sideview-webhook-url-${randomUUID()}`)
		try {
			await writeFile(temporary, url, { flag: 'wx', mode: 0o600 })
			await rename(temporary, join(runtimeDirectory, 'cukup-sideview-webhook-url'))
		} finally {
			await rm(temporary, { force: true })
		}
	} catch {
		amp.logger.log(`Cukup Sideview: ${stage}`)
	}
}

function isSummaryChanged(event: WebhookEvent, authorization: Buffer): boolean {
	const supplied = Buffer.from(event.headers.authorization ?? '')
	return supplied.length === authorization.length && timingSafeEqual(supplied, authorization) &&
		event.body.byteLength === summaryChanged.length && timingSafeEqual(event.body, summaryChanged)
}
