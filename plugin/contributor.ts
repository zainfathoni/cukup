import type { PluginAPI } from '@ampcode/plugin'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { createOidcTokenProvider } from './auth.ts'
import { createLegacyAmpAdapter } from './legacy-amp-adapter.ts'
import { isProjectSlug } from './project.ts'
import { CukupServiceClient } from './protocol.ts'
import { trackingGapReasonLabel } from './status.ts'
import { defaultDatabasePath, WorkHoursStore } from './store.ts'
import { SyncEngine } from './sync.ts'

export const description = 'Upload Amp orb activity under one project alias. Check local sync health without reading personal reports.'

function jakartaTime(value: string | number | null): string {
	return value === null ? 'Unknown' : new Date(value).toLocaleString('en-GB', { timeZone: 'Asia/Jakarta' }) + ' WIB'
}

export default function contributor(amp: PluginAPI) {
	let sync: SyncEngine | undefined
	let status = () => 'Tracking inactive. This plugin only tracks Amp orbs.'
	amp.registerCommand('tracking-status', {
		title: 'Tracking status', category: 'cukup',
		description: 'Check tracking and the last confirmed upload for this orb.',
	}, async ctx => {
		const gap = sync?.trackingGap()
		const action = await ctx.ui.select({ title: 'Cukup tracking status', message: status(),
			options: gap ? ['Close', 'Acknowledge tracking gap'] : ['Close'] })
		if (!sync || !gap || action !== 'Acknowledge tracking gap') return
		let approvedBy: string | undefined
		if (!await ctx.ui.confirm({ title: 'Acknowledge historical tracking gap?', requireHuman: true,
			message: 'This only dismisses the warning. It cannot restore missing activity or change your totals.',
			onAnswered: ({ responder }) => { approvedBy = responder?.userID },
			confirmButtonText: 'Acknowledge gap' })) return
		if (!approvedBy || approvedBy !== user) {
			await ctx.ui.notify('Only the signed-in Amp user can acknowledge this gap.')
			return
		}
		try {
			if (gap !== sync.trackingGap() || !sync.acknowledgeTrackingGap()) {
				await ctx.ui.notify('The gap changed. Check tracking status again.')
				return
			}
		} catch {
			await ctx.ui.notify('Cukup could not save the acknowledgment in this orb.')
			return
		}
		await ctx.ui.notify('Historical gap acknowledged. Recorded activity is unchanged.')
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
	sync = new SyncEngine({ store, client, tokenProvider: createOidcTokenProvider(amp.$),
		executorProfile: { kind: 'contributor', alias } })
	const adapter = createLegacyAmpAdapter({ amp, store, sync })
	status = () => {
		const { pending, rejected, conflict } = store.outboxCounts()
		const error = store.syncState().lastErrorKind
		const last = store.lastConfirmedUpload()
		const gap = sync?.trackingGap()
		const tracking = adapter.observationInterrupted() ? 'Thread observation interrupted'
			: error || rejected || conflict ? 'Upload issue'
			: last && gap?.lastObservedAtMs != null && Date.parse(last) <= gap.lastObservedAtMs ? 'No confirmed upload since the gap'
			: last ? 'Tracking active' : 'Waiting for the first upload'
		const lines = [`${alias} · ${tracking} in this orb`, `Last confirmed upload: ${last ? jakartaTime(last) : 'None yet'}`,
			`${pending} pending, ${rejected} rejected, ${conflict} conflicts.` + (error ? ` Last error: ${error}.` : '')]
		if (gap) {
			lines.push(`Historical gap: ${gap.reasons.map(trackingGapReasonLabel).join(', ')}. Some activity may be missing.`)
			if (gap.firstObservedAtMs === gap.lastObservedAtMs) lines.push(`Observed: ${jakartaTime(gap.firstObservedAtMs)}`)
			else lines.push(`First observed: ${jakartaTime(gap.firstObservedAtMs)}`, `Last observed: ${jakartaTime(gap.lastObservedAtMs)}`)
		}
		return lines.join('\n')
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
