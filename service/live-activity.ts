import { dashboardSnapshotReader, liveProjects, todayProjectMinutes } from './dashboard/report-builder.ts'
import type { LiveProject, Track } from './dashboard/report.ts'
import { jakartaDate, policyOn, type ProjectRules } from './groups.ts'
import type { ServiceStore } from './store.ts'
import { LIVE_EXPIRY_MS, LIVE_TTL_MS } from './types.ts'

type Registration = { activity_id: string; token: string; track: Track; environment: 'production' | 'sandbox' }
export type ActivityRequest = (Registration & { action: 'register' }) | { action: 'end'; activity_id: string }
export type Subscription = Registration & { phone: string; expires_ms: number; ended: number }

export function parseActivityRequest(value: unknown): ActivityRequest | undefined {
	if (!value || typeof value !== 'object') return
	const { action, activity_id, token, track, environment } = value as Record<string, unknown>
	if (typeof activity_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(activity_id)) return
	if (action === 'end' && Object.keys(value).length === 2) return { action, activity_id }
	if (action !== 'register' || Object.keys(value).length !== 5 || typeof token !== 'string' ||
		!/^(?:[0-9a-f]{2}){1,512}$/.test(token) || (track !== 'work' && track !== 'play' && track !== 'all') ||
		(environment !== 'production' && environment !== 'sandbox')) return
	return { action, activity_id, token, track, environment }
}

function projectProgress(projects: LiveProject[], rules: ProjectRules, minutes: Map<string, number>, now: number) {
	if (!('groups' in rules)) return []
	const date = jakartaDate.format(now)
	return projects.flatMap(({ project, state }) => {
		if (state !== 'running' && state !== 'awaiting-approval') return []
		const group = rules.byProject.get(project)
		const worked = minutes.get(project)
		if (!group || worked === undefined) return []
		const policy = policyOn(group, date)
		if (!policy) return []
		const target = policy.upper ?? policy.minutes
		if (!target) return []
		const kind = policy.limit === 'minimum' ? 'goal' : policy.limit === 'range' ? 'range' : 'limit'
		return [{ minutes: worked, target, kind, shared: group.projects.length > 1 }]
	}).sort((a, b) => Number(b.kind === 'goal') - Number(a.kind === 'goal') || b.minutes - a.minutes).slice(0, 2)
}

function payload(projects: LiveProject[], now: number, expires: number, progress: ReturnType<typeof projectProgress>) {
	const timestamp = Math.floor(now / 1000)
	const counts = { running: 0, waiting: 0, unconfirmed: 0, updated: timestamp }
	let stale = Math.min(now + LIVE_TTL_MS, expires)
	for (const { state, observed_at } of projects) {
		if (state === 'stopped') continue
		counts[state === 'awaiting-approval' ? 'waiting' : state]++
		stale = Math.min(stale, Date.parse(observed_at) + (state === 'unconfirmed' ? LIVE_EXPIRY_MS : LIVE_TTL_MS))
	}
	const active = counts.running + counts.waiting + counts.unconfirmed > 0
	const aps = { timestamp, 'content-state': { ...counts, ...(progress.length && { progress }) } }
	return active
		? { aps: { ...aps, event: 'update', 'stale-date': Math.floor(stale / 1000) } }
		: { aps: { ...aps, event: 'end', 'dismissal-date': timestamp - 1 } }
}

export type SendPush = (activity: Subscription, body: ReturnType<typeof payload>) => Promise<'sent' | 'invalid' | 'retry'>

export function activityDispatcher(store: ServiceStore, owner: string, rules: ProjectRules, send: SendPush) {
	const snapshot = dashboardSnapshotReader(store)
	const previous = new Map<string, { counts: string; refresh: number; stale: number; delay: number }>()
	return async (now: number) => {
		const activities = store.activities(owner, now)
		const keys = activities.map(a => `${a.phone}:${a.activity_id}:${a.token}`)
		for (const key of previous.keys()) if (!keys.includes(key)) previous.delete(key)
		if (!activities.length) return
		const groups = store.groupSettings() ?? rules
		const { presence, intervals } = snapshot()
		const minutes = new Map('groups' in groups ? todayProjectMinutes(intervals, now).map(p => [p.label, p.minutes]) : [])
		await Promise.all(activities.map(async (activity, index) => {
			const projects = activity.ended ? [] : liveProjects(presence!, store, now, activity.track, groups)
			const progress = projectProgress(projects, groups, minutes, now)
			const body = payload(projects, now, activity.expires_ms, progress)
			const { running, waiting, unconfirmed } = body.aps['content-state']
			const counts = `${running}:${waiting}:${unconfirmed}:${JSON.stringify(progress)}`
			const key = keys[index]!
			const last = previous.get(key)
			const stale = 'stale-date' in body.aps ? body.aps['stale-date'] * 1000 : 0
			if (last?.counts === counts) {
				if (last.delay && now < last.refresh) return
				if (!last.delay && (stale === last.stale || (stale > last.stale && now < last.refresh))) return
			}
			// A failed end must stay final even if a new turn starts before the retry.
			const ending = body.aps.event === 'end'
			if (ending && !activity.ended) store.finishActivity(activity, 'ending')
			const result = await send(activity, body)
			if (result === 'invalid') return store.finishActivity(activity, 'invalid')
			if (result === 'retry') {
				const delay = Math.min(60_000, Math.max(5000, (last?.delay ?? 0) * 2))
				previous.set(key, { counts, stale, refresh: now + delay, delay })
				return
			}
			if (ending) store.finishActivity(activity, 'ended')
			else previous.set(key, { counts, refresh: Math.min(now + LIVE_TTL_MS / 2, stale - 30_000), stale, delay: 0 })
		}))
	}
}
