import type {
	PluginAPI,
	PluginCommandContext,
	PluginExecutorKind,
	ThreadID,
} from '@ampcode/plugin'
import { existsSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { groupColors } from '../service/group-colors.ts'
import {
	contributorDirectory,
	createFileTokenProvider,
	createOidcTokenProvider,
	TokenProviderError,
	unavailableTokenProvider,
	type TokenProvider,
} from './auth.ts'
import {
	createExperimentalAmpShadowCollector,
	EXPERIMENTAL_AMP_SHADOW_WARNING,
	type ExperimentalAmpShadowCollector,
} from './experimental-amp-shadow-collector.ts'
import { createLegacyAmpAdapter } from './legacy-amp-adapter.ts'
import { CukupServiceClient, isTargetOverrideDate, ServiceRequestError, type CountingMode } from './protocol.ts'
import { formatStatusDisplay, readWorkHoursStatus, readWorkPlan } from './status.ts'
import { WorkHoursStore, threadCountingKey } from './store.ts'
import { REMOTE_EXECUTOR_LABEL, SyncEngine, type ExecutorProfile } from './sync.ts'
import {
	classifyWork,
	formatMinutes,
	formatStatus,
	jakartaDateString,
	jakartaDayBounds,
	latestUnmatchedStarts,
	parseDailyTarget,
	turnKey,
	workedMilliseconds,
} from './tracker.ts'

export const description =
	'Tracks work inferred from Amp turns and reports authoritative daily and weekly Cukup status.'

export default function (amp: PluginAPI) {
	if (amp.system.executor.kind !== 'remote') {
		const owner = process.env.CUKUP_OWNER_USER_ID?.trim()
		if (owner ? owner !== amp.system.user?.id : existsSync(contributorDirectory())) {
			amp.logger.log('Owner tracking inactive. Check CUKUP_OWNER_USER_ID on this machine.')
			return
		}
	}
	const store = new WorkHoursStore()
	const now = Date.now
	const serviceURL = process.env.CUKUP_SERVICE_URL?.trim()
	const client = createClient(serviceURL, now)
	const tokenProvider = client ? selectTokenProvider(amp) : unavailableTokenProvider()
	const sync = new SyncEngine({
		store,
		client,
		tokenProvider,
		now,
		executorProfile: executorProfileFor(amp.system.executor.kind),
	})
	const legacyAmpAdapter = createLegacyAmpAdapter({ amp, store, sync, now })
	const { resolveProjectAttribution } = legacyAmpAdapter
	const experimentalAmpShadowCollector = serviceURL ? startExperimentalAmpShadowCollector(amp) : undefined

	async function setThreadCounting(
		threadId: string, mode: CountingMode, ui: PluginCommandContext['ui'], signal?: AbortSignal,
	): Promise<string> {
		if (!client) throw new Error('Set CUKUP_SERVICE_URL to your Cukup API origin.')
		const userID = amp.system.user?.id
		if (!userID) throw new Error('Sign in to Amp to approve Cukup thread settings.')
		const rule = mode === 'normal' ? 'Count turns plus 15-minute grace'
			: mode === 'no-grace' ? 'Count turns without grace' : 'Exclude turns and grace from totals'
		let approvedBy: string | undefined
		const approved = await ui.confirm({
			title: 'Change Cukup thread counting?',
			message: `${threadId}\n\n${rule}. This applies to the whole thread, including manual messages and all linked history. Work/Play classification and raw turn records stay unchanged. Historical sessions need their original plugin state to sync the thread link.`,
			confirmButtonText: 'Apply thread setting', requireHuman: true,
			onAnswered: ({ responder }) => { approvedBy = responder?.userID },
		})
		if (!approved || approvedBy !== userID) return 'No thread setting changed. The signed-in Amp user must approve.'
		signal?.throwIfAborted()
		const token = await tokenProvider.getToken()
		signal?.throwIfAborted()
		await client.threadCounting(token, threadCountingKey(threadId), mode)
		try {
			store.cacheThreadCountingMode(threadId, mode)
		} catch {
			return `Cukup saved ${mode} for ${threadId}. The local cache could not be updated. Original turn records are unchanged.`
		}
		const result = await sync.runNow()
		return `Cukup saved ${mode} for ${threadId}: ${rule}. Original turn records are unchanged. ` +
			(result.errorKind ? 'Thread links have not finished syncing; totals may still include unlinked sessions.'
				: 'This installation synced its available thread links. Older sessions on other installations need those plugins to sync.')
	}

	amp.registerTool({
		name: 'work_hours_thread_counting',
		title: 'Cukup thread counting',
		description: 'Read or change how Cukup counts one thread. Omit thread_id for this thread, or supply an Amp thread ID or URL. Omit mode to read. Set normal for turns plus 15-minute grace, no-grace for turns only, or excluded for unattended routines that should add no time. Changes require human approval and apply to the whole thread, including manual turns and linked history. Raw records and Work/Play classification stay unchanged. Do not infer exclusion from a title or schedule.',
		inputSchema: {
			type: 'object', properties: {
				thread_id: { type: 'string', description: 'Amp thread ID or https://ampcode.com/threads/ URL. Defaults to this thread.' },
				mode: { type: 'string', enum: ['normal', 'no-grace', 'excluded'] },
			}, additionalProperties: false,
		},
		execute: async ({ thread_id, mode }, { thread, ui, signal }) => {
			const threadId = countingThreadId(thread_id, thread.id)
			if (mode !== undefined && mode !== 'normal' && mode !== 'no-grace' && mode !== 'excluded') {
				throw new Error('Choose normal, no-grace, or excluded.')
			}
			if (mode !== undefined) return setThreadCounting(threadId, mode, ui, signal)
			if (!client) throw new Error('Set CUKUP_SERVICE_URL to your Cukup API origin.')
			const current = await client.threadCounting(await tokenProvider.getToken(), threadCountingKey(threadId))
			return `Cukup thread ${threadId}: ${current}. Applies to the whole thread and linked history. Raw records are unchanged.`
		},
	})

	amp.registerCommand('thread-counting-set', {
		title: 'Thread counting', category: 'cukup',
		description: 'Choose normal, no grace, or excluded for this thread or another thread.',
	}, async (ctx) => {
		if (!ctx.thread) { await ctx.ui.notify('Open a thread to set Cukup thread counting.'); return }
		try {
			const choice = await ctx.ui.select({
				title: 'Cukup thread counting', options: ['This thread'], allowOther: true,
				message: 'Choose This thread, or enter another Amp thread ID or URL in Other.',
			})
			if (choice === undefined) return
			const threadId = countingThreadId(choice === 'This thread' ? undefined : choice, ctx.thread.id)
			if (!client) throw new Error('Set CUKUP_SERVICE_URL to your Cukup API origin.')
			const current = await client.threadCounting(await tokenProvider.getToken(), threadCountingKey(threadId))
			const labels = ['Normal: turns + 15-minute grace', 'No grace: turns only', 'Excluded: no counted time']
			const selection = await ctx.ui.select({
				title: 'Choose thread counting', message: `${threadId}\n\nCurrent setting: ${current}. Changes also affect linked history.`,
				options: labels,
			})
			if (selection === undefined) return
			const mode = (['normal', 'no-grace', 'excluded'] as const)[labels.indexOf(selection)]
			if (mode) await ctx.ui.notify(await setThreadCounting(threadId, mode, ctx.ui))
		} catch (error) {
			await ctx.ui.notify(error instanceof Error ? error.message : 'Cukup could not confirm the thread setting.')
		}
	})

	async function acknowledgeTrackingGap(ctx: PluginCommandContext): Promise<void> {
		if (!sync.trackingGap()) {
			await ctx.ui.notify('Cukup has no historical tracking gap to acknowledge.')
			return
		}
		const confirmed = await ctx.ui.confirm({
			title: 'Acknowledge historical tracking gap?',
			message: 'This dismisses the warning only. Missing evidence will not be recovered or added to your totals.',
			confirmButtonText: 'Acknowledge gap',
		})
		if (!confirmed) return
		try {
			if (!sync.acknowledgeTrackingGap()) {
				await ctx.ui.notify('The gap changed. Check tracking status again.')
				return
			}
			await ctx.ui.notify('Historical tracking-gap warning acknowledged. Recorded evidence is unchanged.')
		} catch {
			await ctx.ui.notify('Cukup could not acknowledge the tracking gap because local state is unavailable.')
		}
	}

	amp.registerTool({
		name: 'work_hours_status',
		description: 'Read Cukup daily and Monday–Sunday weekly status and group warnings in Asia/Jakarta. Defaults to active Work. Play includes active Play groups, unlisted projects and Unassigned. All includes archives. Uses only GET /v1/summary?track=... and local diagnostics, without sync or uploads. Do not add overlapping totals. Use work_hours_plan for another week.',
		inputSchema: {
			type: 'object',
			properties: { track: { type: 'string', enum: ['work', 'play', 'all'], default: 'work' } },
			additionalProperties: false,
		},
		execute: async (input) => {
			const track = input.track ?? 'work'
			if (track !== 'work' && track !== 'play' && track !== 'all') throw new Error('Choose work, play, or all.')
			return readWorkHoursStatus({ client, track, tokenProvider, store, trackingGap: () => sync.trackingGap(), now })
		},
	})

	amp.registerTool({
		name: 'work_hours_plan',
		title: 'Read Cukup Work plan',
		description: 'Read daily Work limits and days off for each group in one Monday–Sunday week in Asia/Jakarta. Services without groups return daily Work targets. This does not change settings or show recorded time.',
		inputSchema: {
			type: 'object',
			properties: {
				date: { type: 'string', description: 'Any Asia/Jakarta date in the week, for example the Monday 2027-01-11.' },
			},
			required: ['date'],
			additionalProperties: false,
		},
		execute: async ({ date }) => {
			if (typeof date !== 'string' || !isTargetOverrideDate(date)) {
				throw new Error('Supply a real Asia/Jakarta date in YYYY-MM-DD format.')
			}
			return readWorkPlan({ client, tokenProvider, date })
		},
	})

	amp.registerTool({
		name: 'work_hours_update_days_off',
		title: 'Update Cukup days off',
		description: 'Supply an exact group name alone to read upcoming exceptions. For a vacation, send all dates and inclusive ranges in one changes array for one owner approval. Use Asia/Jakarta dates, at most 366 days without overlap. Ask which group if unclear. Only omit group for legacy Work targets (up to 31 individual dates, no custom minutes).',
		inputSchema: {
			type: 'object',
			properties: {
				group: { type: 'string', description: 'Exact name from work_hours_groups.' },
				changes: {
					type: 'array',
					minItems: 1,
					maxItems: 366,
					items: {
						type: 'object',
						properties: {
							date: { type: 'string', description: 'Asia/Jakarta calendar date, for example 2027-01-15.' },
							end: { type: 'string', description: 'Optional last date, inclusive. For example, date 2027-12-30 and end 2028-01-03.' },
							minutes: { type: 'integer', minimum: 0, maximum: 1440, description: 'Required only for custom.' },
							action: {
								type: 'string',
								enum: ['full_day_off', 'half_day', 'custom', 'clear'],
								description: 'Half uses the regular target (4h for legacy Work). Clear restores the schedule. Rest days stay off unless they already have a positive exception. For that exception, use custom minutes instead of half_day.',
							},
						},
						required: ['date', 'action'],
						additionalProperties: false,
					},
				},
			},
			additionalProperties: false,
		},
		execute: async ({ group, changes }, { ui, signal }) => {
			if (!client) throw new Error('Set CUKUP_SERVICE_URL to your Cukup API origin.')
			const userID = amp.system.user?.id
			if (!userID) throw new Error('Sign in to Amp to approve Cukup day-off changes.')
			async function confirm(message: string) {
				let approvedBy: string | undefined
				const approved = await ui.confirm({
					title: 'Update Cukup days off?', message, confirmButtonText: 'Apply changes', requireHuman: true,
					onAnswered: ({ responder }) => { approvedBy = responder?.userID },
				})
				if (!approved) return 'No Cukup days changed. Approval was not given.'
				if (approvedBy !== userID) return 'No Cukup days changed. The signed-in Amp user must approve.'
				signal.throwIfAborted()
			}
			if (group !== undefined) {
				if (typeof group !== 'string' || !group.trim()) throw new Error('Supply the exact group name.')
				const batch = structuredClone(changes)
				const preview = await client.groupDaysOff(await tokenProvider.getToken(), group, batch)
				if (batch === undefined || !preview.changed) return preview.message
				const refusal = await confirm(preview.message)
				if (refusal) return refusal
				const token = await tokenProvider.getToken()
				signal.throwIfAborted()
				const saved = await client.groupDaysOff(token, group, batch, preview.revision)
				return `Cukup confirmed revision ${saved.revision}.\n${saved.message}`
			}
			if (!Array.isArray(changes) || changes.length < 1 || changes.length > 31) {
				throw new Error('Supply a group name or 1 to 31 legacy day-off changes.')
			}
			const updates = new Map<string, 0 | 240 | null>()
			for (const change of changes) {
				if (typeof change?.date !== 'string' || !isTargetOverrideDate(change.date)) {
					throw new Error('Each change needs a real Asia/Jakarta date in YYYY-MM-DD format.')
				}
				const { date, action } = change
				if (change.end !== undefined || change.minutes !== undefined || action === 'custom') throw new Error('Ranges and custom minutes require a group name.')
				if (updates.has(date)) throw new Error(`Supply only one change for ${date}.`)
				if (action !== 'full_day_off' && action !== 'half_day' && action !== 'clear') {
					throw new Error(`Choose full_day_off, half_day, or clear for ${date}.`)
				}
				updates.set(date, action === 'full_day_off' ? 0 : action === 'half_day' ? 240 : null)
			}
			const plan = [...updates].map(([date, minutes]) => (
				`${date}: ${minutes === null ? 'Restore default target' : minutes === 0 ? 'Full day off (0h)' : 'Half day (4h)'}`
			))
			const refusal = await confirm(`Asia/Jakarta dates:\n\n- ${plan.join('\n- ')}\n\nOnly work targets change. Recorded work time stays the same.`)
			if (refusal) return refusal
			const token = await tokenProvider.getToken()
			let applied = 0
			for (const [date, minutes] of updates) {
				signal.throwIfAborted()
				try {
					if (minutes === null) await client.clearTargetOverride(token, date)
					else await client.putTargetOverride(token, date, minutes)
				} catch (error) {
					const detail = error instanceof ServiceRequestError ? ` ${error.message}` : ''
					return [
						`Cukup did not confirm ${plan[applied]}.${detail}`,
						`Confirmed: ${plan.slice(0, applied).join('; ') || 'none'}.`,
						`Not attempted: ${plan.slice(applied + 1).join('; ') || 'none'}.`,
					].join('\n')
				}
				applied++
			}
			return `Cukup confirmed these Asia/Jakarta changes:\n- ${plan.join('\n- ')}`
		},
	})

	amp.registerCommand(
		'work-hours-status',
		{
			title: 'Status',
			category: 'cukup',
			description: 'Show authoritative daily and Monday–Sunday weekly Cukup status.',
		},
		async (ctx) => {
			let message: string
			let canAcknowledgeGap = false
			try {
				const result = await sync.runNow()
				const nowMs = now()
				const cache = store.cachedSummary()
				const trackingGap = sync.trackingGap()
				message = formatStatusDisplay({
					cache,
					authoritative: result.authoritativeSummary,
					trackingGap,
					counts: store.outboxCounts(),
					syncState: store.syncState(),
					nowMs,
					localFallback: cache ? undefined : await calculateLocalFallback(amp, store, nowMs),
					transientErrorKind: result.errorKind,
				})
				canAcknowledgeGap = trackingGap !== undefined && result.errorKind !== 'local-state'
			} catch {
				sync.markTrackingIncomplete('status-local-state')
				message = 'UNKNOWN · TRACKING INCOMPLETE · Cukup local state is unavailable.'
			}
			const action = await ctx.ui.select({
				title: 'Cukup status',
				message,
				options: canAcknowledgeGap ? ['Acknowledge tracking gap', 'Close'] : ['Close'],
			})
			if (action === 'Acknowledge tracking gap') await acknowledgeTrackingGap(ctx)
		},
	)

	amp.registerTool({
		name: 'work_hours_groups', title: 'Cukup project groups',
		description: 'Read groups and default Play limits with no arguments first. Send the current revision with either play_defaults alone or a zero-based index and complete group. Use the array length as index to add. Preserve past periods. Set the inclusive end date to finish a commitment. Changes require human approval.',
		inputSchema: {
			type: 'object', additionalProperties: false, properties: {
				revision: { type: 'integer' }, index: { type: 'integer' },
				play_defaults: { type: 'object', additionalProperties: false, required: ['soft', 'upper'],
					description: 'Daily minutes for Play and All when no active Play group has a limit. Upper must be at least soft.',
					properties: { soft: { type: 'integer', minimum: 1, maximum: 1440 }, upper: { type: 'integer', minimum: 1, maximum: 1440 } },
				},
				group: { type: 'object', additionalProperties: false, required: ['name', 'track', 'projects'], properties: {
					name: { type: 'string' }, track: { type: 'string', enum: ['work', 'play'] }, archived: { type: 'boolean' },
					color: { type: 'string', enum: [...groupColors] },
					projects: { type: 'array', items: { type: 'string' }, description: 'Exact project slugs without the owner.' },
					periods: { type: 'array', description: 'Ordered commitments in Jakarta time. Use instead of top-level limit, minutes and dates. Each period has seven Monday to Sunday values. For a range, upper contains the seven maximums.', items: {
						type: 'object', additionalProperties: false, required: ['start', 'limit', 'minutes'], properties: {
							start: { type: 'string' }, end: { type: 'string' }, limit: { type: 'string', enum: ['minimum', 'range', 'hard', 'soft'] },
							minutes: { type: 'array', items: { type: 'integer' } }, upper: { type: 'array', items: { type: 'integer' } },
							dates: { type: 'object', additionalProperties: { type: 'integer' } },
						},
					} },
					limit: { type: 'string', enum: ['hard', 'soft'] },
					minutes: { type: 'array', items: { type: 'integer' }, description: 'Required with limit. Seven daily limits, Monday through Sunday. Zero means off.' },
					dates: { type: 'object', additionalProperties: { type: 'integer' }, description: 'Map of YYYY-MM-DD dates in Asia/Jakarta to replacement minutes.' },
				} },
			},
		},
		execute: async ({ revision, index, group, play_defaults }, { ui, signal }) => {
			if (!client) throw new Error('Set CUKUP_SERVICE_URL to your Cukup API origin.')
			const settings = await client.groupSettings(await tokenProvider.getToken())
			if (!settings) return 'This service has no group settings. Enable project groups on the service first.'
			if (group === undefined && play_defaults === undefined) return JSON.stringify(settings)
			if (revision !== settings.revision) throw new Error('Read groups again. Use the current revision.')
			let change, message, subject
			if (play_defaults !== undefined) {
				if (!settings.play_defaults) throw new Error('Update the Cukup service to edit Play defaults.')
				if (group !== undefined || index !== undefined) throw new Error('Edit Play defaults separately from groups.')
				change = { revision, play_defaults }
				subject = 'Play defaults'
				message = `Daily Play limits in minutes, including weekends. Active Play group limits take precedence.\n\nBefore: ${JSON.stringify(settings.play_defaults)}\n\nAfter: ${JSON.stringify(play_defaults)}`
			} else {
				if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > settings.groups.length) throw new Error('Use the current group index.')
				change = { revision, index, group }
				subject = `group ${index}`
				message = `Before: ${JSON.stringify(settings.groups[index] ?? 'New group')}\n\nAfter: ${JSON.stringify(group)}\n\nMinutes run Monday through Sunday. Membership changes affect all dates. Recorded turns stay intact.`
			}
			const userID = amp.system.user?.id
			if (!userID) throw new Error('Sign in to Amp to approve group changes.')
			let approvedBy: string | undefined
			const approved = await ui.confirm({
				title: `Save Cukup ${subject}?`, confirmButtonText: 'Save changes', requireHuman: true, message,
				onAnswered: ({ responder }) => { approvedBy = responder?.userID },
			})
			if (!approved || approvedBy !== userID) return 'No group changed. The signed-in Amp user must approve.'
			signal?.throwIfAborted()
			const token = await tokenProvider.getToken()
			signal?.throwIfAborted()
			const saved = await client.saveGroup(token, change)
			return `Cukup saved ${subject} at revision ${saved}.`
		},
	})

	amp.registerCommand(
		'tracking-gap-acknowledge',
		{
			title: 'Acknowledge tracking gap',
			category: 'cukup',
			description: 'Dismiss the historical tracking-gap warning without changing recorded evidence.',
		},
		acknowledgeTrackingGap,
	)

	amp.registerCommand(
		'project-slug-set',
		{
			title: 'Project attribution',
			category: 'cukup',
			description: 'Show the automatically resolved Amp Project attribution for future turns.',
		},
		async (ctx) => {
			const projectAttribution = await resolveProjectAttribution()
			await ctx.ui.select({
				title: 'Cukup project attribution',
				message: projectAttribution
					? `Amp Project: **${projectAttribution.name}**\n\nProject Slug: **${projectAttribution.slug}**\n\nThis is resolved from the immutable Amp Project ID and applies across its machines and orbs. No repository setting is used.`
					: 'No valid Amp Project could be resolved. Future attributed turns will be **Unassigned** rather than guessed from a checkout path or package name.',
				options: ['Close'],
			})
		},
	)

	amp.registerCommand(
		'day-off-set',
		{
			title: 'Set day off or half day',
			category: 'cukup',
			description: 'Set or clear an authoritative full- or half-day target override.',
		},
		async (ctx) => {
			const today = jakartaDateString(now())
			const dateChoice = await ctx.ui.select({
				title: 'Set day off or half day',
				message: `Today in Asia/Jakarta: **${today}**\n\nChoose **Today**, or enter another YYYY-MM-DD date in **Other**.`,
				options: ['Today'],
				allowOther: true,
			})
			if (dateChoice === undefined) return
			const date = dateChoice === 'Today' ? today : dateChoice
			if (!isTargetOverrideDate(date)) {
				await ctx.ui.notify('Enter a real date in exact YYYY-MM-DD format.')
				return
			}
			const action = await ctx.ui.select({
				title: 'Set day off',
				message: `Asia/Jakarta date: **${date}**`,
				options: ['Full day off (0m)', 'Half day (4h)', 'Clear / undo'],
			})
			const targetMinutes =
				action === 'Full day off (0m)' ? 0 : action === 'Half day (4h)' ? 240 : undefined
			const clearing = action === 'Clear / undo'
			if (targetMinutes === undefined && !clearing) return
			const targetLabel = targetMinutes === 0 ? '0m' : '240m (4h)'
			const confirmed = await ctx.ui.confirm({
				title: clearing
					? `Clear day off for ${date}?`
					: targetMinutes === 0
						? `Set full day off for ${date}?`
						: `Set half day for ${date}?`,
				message: clearing
					? 'The authoritative target will return to the default for that weekday. Work-time evidence remains unchanged.'
					: `The authoritative target will be **${targetLabel}**. Work-time evidence remains unchanged.`,
				confirmButtonText: clearing
					? 'Clear / undo'
					: targetMinutes === 0
						? 'Set full day off'
						: 'Set half day',
			})
			if (!confirmed) return
			if (!client) {
				await ctx.ui.notify('Authoritative day-off update failed. Set CUKUP_SERVICE_URL to your Cukup API origin.')
				return
			}
			try {
				const token = await tokenProvider.getToken()
				if (targetMinutes === undefined) await client.clearTargetOverride(token, date)
				else await client.putTargetOverride(token, date, targetMinutes)
			} catch (error) {
				const detail =
					error instanceof TokenProviderError || error instanceof ServiceRequestError
						? ` ${error.message}`
						: ''
				await ctx.ui.notify(`Authoritative day-off update failed.${detail}`)
				return
			}
			await ctx.ui.notify(
				targetMinutes === undefined
					? `Authoritative day-off override for ${date} is cleared.`
					: `Authoritative target for ${date} is now ${targetLabel}.`,
			)
		},
	)

	amp.registerCommand(
		'work-hours-set-target',
		{
			title: 'Set local fallback target',
			category: 'cukup',
			description: 'Set the non-authoritative local fallback target in H:MM format.',
		},
		async (ctx) => {
			const input = await ctx.ui.select({
				title: 'Set local fallback weekday target',
				message: 'Choose the authoritative default, or enter another H:MM value in **Other**.',
				options: ['8:00'],
				allowOther: true,
			})
			if (input === undefined) return
			const minutes = parseDailyTarget(input)
			if (minutes === undefined) {
				await ctx.ui.notify('Enter a target from 0:00 to 24:00 in H:MM format.')
				return
			}
			store.setWeekdayTargetMinutes(minutes)
			await ctx.ui.notify(`Weekday target set to ${formatMinutes(minutes)}.`)
		},
	)

	sync.start()
	amp.onDispose(async () => {
		const shadowDisposal = experimentalAmpShadowCollector?.dispose()
		const legacyDisposal = (async () => {
			await legacyAmpAdapter.dispose()
			await sync.dispose()
			store.close()
		})()
		const [legacyResult] = await Promise.allSettled([legacyDisposal, shadowDisposal])
		if (legacyResult.status === 'rejected') throw legacyResult.reason
	})
}

function startExperimentalAmpShadowCollector(amp: PluginAPI): ExperimentalAmpShadowCollector | undefined {
	if (process.env.CUKUP_EXPERIMENTAL_AMP_SHADOW !== '1') return undefined
	const runtimeStateDirectory = process.env.CUKUP_EXPERIMENTAL_RUNTIME_STATE_DIR?.trim()
	if (!runtimeStateDirectory) {
		amp.logger.log(EXPERIMENTAL_AMP_SHADOW_WARNING)
		return undefined
	}
	const stateHome = process.env.XDG_STATE_HOME?.trim() || join(homedir(), '.local', 'state')
	const collectorStateDirectory =
		process.env.CUKUP_EXPERIMENTAL_AMP_SHADOW_STATE_DIR?.trim() ||
		join(stateHome, 'amp-work-hours', 'experimental-amp-shadow')
	try {
		return createExperimentalAmpShadowCollector({
			amp,
			runtimeStateDirectory,
			collectorStateDirectory,
		})
	} catch {
		amp.logger.log(EXPERIMENTAL_AMP_SHADOW_WARNING)
		return undefined
	}
}

export function executorProfileFor(
	kind: PluginExecutorKind,
	getHostname: () => string = hostname,
): ExecutorProfile | undefined {
	if (kind === 'local') return { kind: 'local', hostname: getHostname() }
	if (kind === 'remote') return { kind: 'remote', executorLabel: REMOTE_EXECUTOR_LABEL }
	return undefined
}

function createClient(serviceURL: string | undefined, now: () => number): CukupServiceClient | undefined {
	if (!serviceURL) return undefined
	try {
		return new CukupServiceClient(serviceURL, fetch, now)
	} catch {
		return undefined
	}
}

function selectTokenProvider(amp: PluginAPI): TokenProvider {
	if (amp.system.executor.kind === 'remote') return createOidcTokenProvider(amp.$)
	if (amp.system.executor.kind === 'local') {
		return createFileTokenProvider(
			process.env.CUKUP_TOKEN_FILE?.trim() || join(homedir(), '.config', 'cukup', 'token'),
		)
	}
	return unavailableTokenProvider()
}

async function calculateLocalFallback(
	amp: PluginAPI,
	store: WorkHoursStore,
	nowMs: number,
): Promise<string> {
	const events = store.events()
	const activeTurnKeys = new Set<string>()
	for (const start of latestUnmatchedStarts(events)) {
		try {
			const state = await amp.threads.get(start.threadId as ThreadID).state.get()
			if (state === 'running' || state === 'awaiting-approval') activeTurnKeys.add(turnKey(start))
		} catch {
			// If thread state is unavailable, use the conservative unmatched-start cap.
		}
	}

	const day = jakartaDayBounds(nowMs)
	const targetMinutes = day.weekend ? 0 : store.weekdayTargetMinutes()
	return formatStatus(
		classifyWork(
			workedMilliseconds(events, nowMs, day.startMs, day.endMs, activeTurnKeys, store.threadCountingModes()),
			targetMinutes,
		),
	)
}

function countingThreadId(input: unknown, current: string): string {
	if (input === undefined) return current
	if (typeof input !== 'string') throw new Error('Supply an Amp thread ID or URL.')
	const match = /^(?:https:\/\/ampcode\.com\/threads\/)?(T-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i.exec(input.trim())
	if (!match) throw new Error('Supply an Amp thread ID or https://ampcode.com/threads/ URL.')
	return `T-${match[1]!.slice(2).toLowerCase()}`
}
