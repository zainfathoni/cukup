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
	if (amp.system.executor.kind !== 'remote') return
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
	amp.registerTool({
		name: 'work_hours_sync_status',
		description: 'Check local Cukup upload status for this orb only.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		execute: async () => {
			const { pending, rejected, conflict } = store.outboxCounts()
			const error = store.syncState().lastErrorKind
			return `Cukup uploads: ${pending} pending, ${rejected} rejected, ${conflict} conflicts.` +
				(error ? ` Last error: ${error}.` : '') + (sync.trackingGap() ? ' Tracking incomplete.' : '')
		},
	})
	sync.start()
	amp.onDispose(async () => {
		await adapter.dispose()
		if (store.outboxCounts().pending) await sync.runNow()
		await sync.dispose()
		store.close()
	})
}
