import type { PluginAPI } from '@ampcode/plugin'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { createOidcTokenProvider } from './auth.ts'
import { createLegacyAmpAdapter } from './legacy-amp-adapter.ts'
import { isProjectSlug } from './project.ts'
import { CukupServiceClient } from './protocol.ts'
import { defaultDatabasePath, WorkHoursStore } from './store.ts'
import { SyncEngine } from './sync.ts'

export const description = 'Upload Amp orb activity under one project alias. Check local sync health without reading personal reports.'

export default function contributor(amp: PluginAPI) {
	let status = () => 'Tracking inactive. This plugin only tracks Amp orbs.'
	amp.registerCommand('tracking-status', {
		title: 'Tracking status', category: 'cukup',
		description: 'Check tracking and the last confirmed upload for this orb.',
	}, async ctx => {
		await ctx.ui.select({ title: 'Cukup tracking status', message: status(), options: ['Close'] })
	})
	if (amp.system.executor.kind !== 'remote') return
	status = () => 'Tracking inactive. Check your sign-in, CUKUP_SERVICE_URL and CUKUP_PROJECT_ALIAS in this orb.'
	const alias = process.env.CUKUP_PROJECT_ALIAS?.trim()
	const origin = process.env.CUKUP_SERVICE_URL?.trim()
	const user = amp.system.user?.id
	if (!user || !origin || !alias || !isProjectSlug(alias)) {
		amp.logger.log('Cukup is inactive. Sign in and set CUKUP_SERVICE_URL and a valid CUKUP_PROJECT_ALIAS.')
		return
	}
	const client = new CukupServiceClient(origin)
	const key = createHash('sha256').update(JSON.stringify([user, origin, alias])).digest('hex')
	const store = new WorkHoursStore(join(dirname(defaultDatabasePath()), 'contributors', key, 'state.sqlite'))
	const sync = new SyncEngine({ store, client, tokenProvider: createOidcTokenProvider(amp.$),
		executorProfile: { kind: 'contributor', alias } })
	const adapter = createLegacyAmpAdapter({ amp, store, sync })
	status = () => {
		const { pending, rejected, conflict } = store.outboxCounts()
		const error = store.syncState().lastErrorKind
		const last = store.lastConfirmedUpload()
		const time = last ? new Date(last).toLocaleString('en-GB', { timeZone: 'Asia/Jakarta' }) + ' WIB' : 'None yet'
		const tracking = sync.trackingGap() || error || rejected || conflict ? 'Tracking incomplete'
			: last ? 'Tracking active' : 'Waiting for the first upload'
		return `${alias} · ${tracking} in this orb\nLast confirmed upload: ${time}\n` +
			`${pending} pending, ${rejected} rejected, ${conflict} conflicts.` + (error ? ` Last error: ${error}.` : '')
	}
	amp.registerTool({
		name: 'work_hours_sync_status',
		description: 'Check local Cukup upload status for this orb only.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		execute: async () => status(),
	})
	sync.start()
	amp.onDispose(async () => {
		await adapter.dispose()
		if (store.outboxCounts().pending) await sync.runNow()
		await sync.dispose()
		store.close()
	})
}
