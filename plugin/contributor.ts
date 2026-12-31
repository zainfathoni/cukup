import type { PluginAPI } from '@ampcode/plugin'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { runnerBinding } from '../service/runner-binding.ts'
import { contributorDirectory, createOidcTokenProvider, readCredentialFile, TokenProviderError } from './auth.ts'
import { createLegacyAmpAdapter } from './legacy-amp-adapter.ts'
import { isProjectSlug } from './project.ts'
import { CukupServiceClient, validateServiceURL } from './protocol.ts'
import { trackingGapReasonLabel } from './status.ts'
import { defaultDatabasePath, WorkHoursStore } from './store.ts'
import { SyncEngine } from './sync.ts'

export const description = 'Upload Amp activity under one project alias. Check sync health and read the assigned Work group plan and today’s minutes.'

function runnerProfile(user: string) {
	const path = join(contributorDirectory(), `${createHash('sha256').update(user).digest('hex')}.json`)
	function read() {
		try {
			const { origin, alias, token } = JSON.parse(readCredentialFile(path))
			if (typeof origin !== 'string' || validateServiceURL(origin).origin !== origin ||
				typeof alias !== 'string' || !isProjectSlug(alias) || typeof token !== 'string') return
			const key = runnerBinding(user, origin, alias)
			if (!token.startsWith(`cukup_runner_v1_${key}_`) || !/^cukup_runner_v1_[a-f0-9]{64}_[A-Za-z0-9_-]{43}$/.test(token)) return
			return { origin, alias, token }
		} catch {
			// Never expose file contents or parser errors in plugin logs.
			return
		}
	}
	const initial = read()
	if (!initial) return
	const { origin, alias } = initial
	return { origin, alias, tokenProvider: { async getToken() {
		const current = read()
		if (!current || current.origin !== origin || current.alias !== alias) throw new TokenProviderError('missing')
		return current.token
	} } }
}

function jakartaTime(value: string | number | null): string {
	return value === null ? 'Unknown' : new Date(value).toLocaleString('en-GB', { timeZone: 'Asia/Jakarta' }) + ' WIB'
}

export default function contributor(amp: PluginAPI) {
	let sync: SyncEngine | undefined
	let status = () => 'Tracking inactive. Check your sign-in and runner credential file (0600).'
	amp.registerCommand('tracking-status', {
		title: 'Tracking status', category: 'cukup',
		description: 'Check tracking and the last confirmed upload on this executor.',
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
			await ctx.ui.notify('Cukup could not save the acknowledgment.')
			return
		}
		await ctx.ui.notify('Historical gap acknowledged. Recorded activity is unchanged.')
	})
	const kind = amp.system.executor.kind
	const user = amp.system.user?.id
	if (kind === 'remote') status = () => 'Tracking inactive. Check your sign-in, CUKUP_SERVICE_URL and CUKUP_PROJECT_ALIAS in this orb.'
	if (!user || (kind !== 'local' && kind !== 'remote')) return
	const profile = kind === 'local' ? runnerProfile(user) : {
		alias: process.env.CUKUP_PROJECT_ALIAS?.trim(), origin: process.env.CUKUP_SERVICE_URL?.trim(),
		tokenProvider: createOidcTokenProvider(amp.$),
	}
	if (!profile?.origin || !profile.alias || !isProjectSlug(profile.alias)) return
	const { origin, alias, tokenProvider } = profile
	const client = new CukupServiceClient(origin)
	const key = runnerBinding(user, origin, alias)
	const location = kind === 'local' ? 'runner' : 'orb'
	const store = new WorkHoursStore(join(dirname(defaultDatabasePath()), 'contributors', kind === 'local' ? 'runners' : '', key, 'state.sqlite'))
	sync = new SyncEngine({ store, client, tokenProvider,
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
		const lines = [`${alias} · ${tracking} on this ${location}`, `Last confirmed upload: ${last ? jakartaTime(last) : 'None yet'}`,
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
		description: 'Check local Cukup upload status for this executor only.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		execute: async () => status(),
	})
	amp.registerTool({
		name: 'work_hours_group_plan',
		description: 'Read the assigned Work group’s Monday–Sunday plan and today’s recorded group minutes in Asia/Jakarta as JSON. Null means unknown.',
		inputSchema: { type: 'object', properties: { weekStart: { type: 'string', description: 'Monday in WIB, YYYY-MM-DD.' } },
			required: ['weekStart'], additionalProperties: false },
		execute: async input => {
			if (typeof input.weekStart !== 'string' || Object.keys(input).length !== 1) throw new Error('Supply only weekStart.')
			const token = await tokenProvider.getToken()
			if ((await client.fetchCapabilities(token))?.contributorAlias !== alias) throw new Error('Contributor alias mismatch.')
			return JSON.stringify(await client.fetchGroupPlan(token, input.weekStart))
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
