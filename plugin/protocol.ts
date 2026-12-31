export const EVENT_SCHEMA_VERSION_V1 = 1 as const
export const EVENT_SCHEMA_VERSION_V2 = 2 as const
export const SUMMARY_SCHEMA_VERSION = 1 as const
export const CAPABILITIES_SCHEMA_VERSION = 1 as const
export const MAX_CLIENT_CLOCK_SKEW_MS = 10 * 60 * 1_000
export const REQUEST_TIMEOUT_MS = 10_000

export type EventKind = 'agent.start' | 'agent.end'

export type CountingMode = 'normal' | 'no-grace' | 'excluded'
export type ThreadSession = { source_instance_id: string; session_id: string; thread_key: string }

type OutboxEventBase = {
	event_id: string
	source_instance_id: string
	source_sequence: number
	session_id: string
	kind: EventKind
	occurred_at: string
	monotonic_duration_ms?: number
}

export type OutboxEvent =
	| (OutboxEventBase & { schema_version: typeof EVENT_SCHEMA_VERSION_V1 })
	| (OutboxEventBase & {
			schema_version: typeof EVENT_SCHEMA_VERSION_V2
			project_slug?: string
		})

export type DeliveryStatus = 'accepted' | 'duplicate' | 'conflict' | 'rejected'

/**
 * A delivery result. `resequence` means the service did not store the event because its
 * source_sequence was already used or too low, as after this plugin's database was restored from
 * an older copy. The event, and every later one, should be resent from `next_source_sequence`.
 * `source_sequence` is the sequence the event was sent with.
 */
export type DeliveryResult =
	| { event_id: string; status: DeliveryStatus }
	| {
			event_id: string
			status: 'resequence'
			source_sequence: number
			next_source_sequence: number
	  }

/** Request header with which the plugin opts in to `resequence` results. */
export const SEQUENCE_RECOVERY_HEADER = 'Cukup-Sequence-Recovery'

export type SummaryPeriod = {
	status: 'UNDER' | 'COMPLETE' | 'OVER'
	worked_minutes: number
	target_minutes: number
	difference_minutes: number
}

export type AuthoritativeSummary = {
	groups?: GroupUsage[]
	schema_version: typeof SUMMARY_SCHEMA_VERSION
	as_of: string
	daily: SummaryPeriod
	weekly: SummaryPeriod
}

export type Track = 'work' | 'play' | 'all'

export type LimitPeriod = {
	status: 'WITHIN' | 'TOLERANCE' | 'EXCEEDED'
	worked_minutes: number
	target_minutes: number
	upper_limit_minutes: number
	difference_minutes: number
}

type PolicyKind = 'hard' | 'soft' | 'minimum' | 'range'
function isPolicy(value: unknown): value is PolicyKind {
	return value === 'hard' || value === 'soft' || value === 'minimum' || value === 'range'
}

type GroupUsage = {
	name: string; today: number; week: number
	limit?: PolicyKind; today_limit?: number; week_limit?: number
}

function parseGroupUsage(value: unknown): GroupUsage[] {
	if (!Array.isArray(value) || !value.every(g => isRecord(g) && typeof g.name === 'string' &&
		isMinutes(g.today) && isMinutes(g.week) && (g.limit === undefined
			? g.today_limit === undefined && g.week_limit === undefined
			: isPolicy(g.limit) && isMinutes(g.today_limit) && (g.week_limit === undefined || isMinutes(g.week_limit))))) {
		throw new ServiceRequestError('protocol', false)
	}
	return value.map(({ name, today, week, limit, today_limit, week_limit }) => ({ name, today, week, limit, today_limit, week_limit }))
}

type Activity = { status: 'ACTIVITY'; worked_minutes: number; target_minutes?: never }

function parseActivity(value: unknown): Activity {
	if (!isRecord(value) || value.status !== 'ACTIVITY' || !isMinutes(value.worked_minutes)) throw new ServiceRequestError('protocol', false)
	return { status: 'ACTIVITY', worked_minutes: value.worked_minutes }
}

export type TrackSummary = {
	groups?: GroupUsage[]
	schema_version: typeof SUMMARY_SCHEMA_VERSION
	track: Track
	timezone: 'Asia/Jakarta'
	as_of: string
	daily: SummaryPeriod | LimitPeriod | Activity
	weekly: SummaryPeriod | LimitPeriod | Activity
	daily_activity?: string
	workweek?: string
}

export function isDailyActivity(value: unknown): value is string {
	return typeof value === 'string' && /^[01]{288}$/.test(value)
}

export function isWorkweek(value: unknown): value is string {
	return typeof value === 'string' && /^[012]{5}$/.test(value)
}

export type ServiceCapabilities = {
	acceptedEventSchemaVersions: Array<1 | 2>
	preferredNewEventSchemaVersion: 1 | 2
	threadCounting?: boolean
	live?: boolean
	contributorAlias?: string
}

export type TargetOverride = {
	date: string
	target_minutes: 0 | 240
}

export type WorkPlanDay = {
	date: string
	target_minutes: number
	override_minutes: 0 | 240 | null
}

export type WorkPlan = {
	groups?: Array<{ name: string; limit?: 'hard' | 'soft'; minutes?: number[]; policies?: ({ limit: PolicyKind; minutes: number; upper?: number; state: string } | null)[] }>
	start_date?: string
	as_of: string
	week: string
	days: WorkPlanDay[]
}

export type ClockSample = {
	offsetMs: number
	roundTripMs: number
	sampledAtMs: number
}

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>

export class ServiceRequestError extends Error {
	constructor(
		readonly kind: 'authentication' | 'network' | 'protocol' | 'service' | 'group-schedule',
		readonly retryable: boolean,
	) {
		super(serviceErrorMessage(kind))
		this.name = 'ServiceRequestError'
	}
}

export class CukupServiceClient {
	readonly #baseURL: URL
	readonly #fetch: Fetcher
	readonly #now: () => number

	constructor(serviceURL: string, fetcher: Fetcher = fetch, now: () => number = Date.now) {
		this.#baseURL = validateServiceURL(serviceURL)
		this.#fetch = fetcher
		this.#now = now
	}

	async sampleTime(token: string): Promise<ClockSample & { serverTimeMs: number }> {
		const startedAtMs = this.#now()
		const response = await this.#request('/v1/time', token, { method: 'GET' })
		const finishedAtMs = this.#now()
		const body = await responseJSON(response)
		if (!isRecord(body) || typeof body.server_time !== 'string') {
			throw new ServiceRequestError('protocol', false)
		}
		const serverTimeMs = parseTimestamp(body.server_time)
		return {
			serverTimeMs,
			offsetMs: serverTimeMs - (startedAtMs + finishedAtMs) / 2,
			roundTripMs: Math.max(0, finishedAtMs - startedAtMs),
			sampledAtMs: finishedAtMs,
		}
	}

	async fetchCapabilities(token: string): Promise<ServiceCapabilities | undefined> {
		const response = await this.#request('/v1/capabilities', token, { method: 'GET' }, true)
		if (response.status === 404) return undefined
		const body = await responseJSON(response)
		const acceptedEventSchemaVersions = isRecord(body)
			? body.accepted_event_schema_versions
			: undefined
		if (
			!isRecord(body) ||
			body.schema_version !== CAPABILITIES_SCHEMA_VERSION ||
			!Array.isArray(acceptedEventSchemaVersions) ||
			!acceptedEventSchemaVersions.every(isEventSchemaVersion) ||
			!isEventSchemaVersion(body.preferred_new_event_schema_version)
		) {
			throw new ServiceRequestError('protocol', false)
		}
		return {
			acceptedEventSchemaVersions: [...acceptedEventSchemaVersions],
			preferredNewEventSchemaVersion: body.preferred_new_event_schema_version,
			...(typeof body.contributor_alias === 'string' ? { contributorAlias: body.contributor_alias } : {}),
			...(body.thread_counting === true ? { threadCounting: true } : {}),
			...(body.live === true ? { live: true } : {}),
		}
	}

	async threadCounting(token: string, key: string, mode?: CountingMode): Promise<CountingMode> {
		if (!/^[a-f0-9]{64}$/.test(key)) throw new ServiceRequestError('protocol', false)
		const response = await this.#request(`/v1/thread-counting/${key}`, token,
			mode === undefined ? { method: 'GET' } : { method: 'PUT', body: JSON.stringify({ mode }) })
		const body = await responseJSON(response)
		if (!isRecord(body) || (body.mode !== 'normal' && body.mode !== 'no-grace' && body.mode !== 'excluded') ||
			(mode !== undefined && body.mode !== mode)) throw new ServiceRequestError('protocol', false)
		return body.mode
	}

	async linkThreadSessions(token: string, sessions: readonly ThreadSession[]): Promise<void> {
		const response = await this.#request('/v1/thread-sessions:batch', token, {
			method: 'POST', body: JSON.stringify({ sessions }),
		})
		const body = await responseJSON(response)
		if (!isRecord(body) || body.linked !== sessions.length) throw new ServiceRequestError('protocol', false)
	}

	async bindExecutorProfile(token: string, hostname: string): Promise<void> {
		if (!hostname || hostname.length > 255 || /\s/.test(hostname)) {
			throw new ServiceRequestError('protocol', false)
		}
		const response = await this.#request('/v1/executor-profile', token, {
			method: 'PUT',
			body: JSON.stringify({ hostname }),
		})
		const body = await responseJSON(response)
		if (!isRecord(body) || body.executor_label !== hostname) {
			throw new ServiceRequestError('protocol', false)
		}
	}

	async uploadLive(token: string, signals: readonly import('../service/types.ts').LiveSignal[]): Promise<void> {
		await this.#request('/v1/live', token, { method: 'POST', body: JSON.stringify({ signals }) })
	}

	async uploadBatch(token: string, events: readonly OutboxEvent[]): Promise<DeliveryResult[]> {
		const response = await this.#request('/v1/events:batch', token, {
			method: 'POST',
			body: JSON.stringify({ events }),
		})
		const body = await responseJSON(response)
		if (!isRecord(body) || !Array.isArray(body.results)) {
			throw new ServiceRequestError('protocol', false)
		}

		const sent = new Map(events.map((event) => [event.event_id, event.source_sequence]))
		const seen = new Set<string>()
		return body.results.map((value): DeliveryResult => {
			if (!isRecord(value) || typeof value.event_id !== 'string' || !sent.has(value.event_id)) {
				throw new ServiceRequestError('protocol', false)
			}
			if (seen.has(value.event_id)) throw new ServiceRequestError('protocol', false)
			seen.add(value.event_id)
			if (value.status === 'resequence') {
				const next = value.next_source_sequence
				if (typeof next !== 'number' || !Number.isSafeInteger(next) || next < 1) {
					throw new ServiceRequestError('protocol', false)
				}
				return {
					event_id: value.event_id,
					status: 'resequence',
					source_sequence: sent.get(value.event_id)!,
					next_source_sequence: next,
				}
			}
			if (!isDeliveryStatus(value.status)) throw new ServiceRequestError('protocol', false)
			return { event_id: value.event_id, status: value.status }
		})
	}

	async groupSettings(token: string) {
		const response = await this.#request('/v1/groups', token, { method: 'GET' }, true)
		if (response.status === 404) return undefined
		const body = await responseJSON(response)
		if (!isRecord(body) || !isMinutes(body.revision) || !Array.isArray(body.groups)) throw new ServiceRequestError('protocol', false)
		return { revision: body.revision, groups: body.groups as unknown[], play_defaults: body.play_defaults }
	}

	async saveGroup(token: string, change: { revision: number; index: number; group: unknown } | { revision: number; play_defaults: unknown }) {
		const response = await this.#request('/v1/groups', token, { method: 'PUT', body: JSON.stringify(change) })
		const body = await responseJSON(response)
		if (!isRecord(body) || body.revision !== change.revision + 1) throw new ServiceRequestError('protocol', false)
		return body.revision
	}

	async groupDaysOff(token: string, group: string, changes?: unknown, revision?: number) {
		const response = await this.#request('/v1/groups/days-off', token, {
			method: revision === undefined ? 'POST' : 'PUT', body: JSON.stringify({ group, changes, revision }),
		}, true)
		if (response.status === 404) throw new Error('This service does not support group days off. Check the service version and group settings.')
		const body = await responseJSON(response)
		if (!isRecord(body) || !isMinutes(body.revision) || typeof body.message !== 'string' || !body.message.startsWith(`${group} (`) ||
			typeof body.changed !== 'boolean' || (revision !== undefined && body.revision !== revision + Number(body.changed))) {
			throw new ServiceRequestError('protocol', false)
		}
		return { revision: body.revision, message: body.message, changed: body.changed }
	}

	async fetchSummary(token: string): Promise<AuthoritativeSummary> {
		const response = await this.#request('/v1/summary', token, { method: 'GET' })
		return parseSummary(await responseJSON(response))
	}

	async fetchTrackSummary(token: string, track: Track, includeTimeline = false): Promise<TrackSummary> {
		const response = await this.#request(`/v1/summary?track=${track}${includeTimeline ? '&timeline=1' : ''}`, token, { method: 'GET' })
		const body = await responseJSON(response)
		if (
			!isRecord(body) || body.schema_version !== SUMMARY_SCHEMA_VERSION ||
			body.track !== track || body.timezone !== 'Asia/Jakarta' || typeof body.as_of !== 'string'
		) throw new ServiceRequestError('protocol', false)
		parseTimestamp(body.as_of)
		const activity = includeTimeline && isDailyActivity(body.daily_activity) ? body.daily_activity : undefined
		if (includeTimeline && activity === undefined) throw new ServiceRequestError('protocol', false)
		const workweek = includeTimeline && track === 'work' ? body.workweek : undefined
		if (workweek !== undefined && !isWorkweek(workweek)) throw new ServiceRequestError('protocol', false)
		return {
			schema_version: SUMMARY_SCHEMA_VERSION,
			track,
			timezone: 'Asia/Jakarta',
			as_of: body.as_of,
			...(body.groups === undefined ? {
				daily: track === 'work' ? parseSummaryPeriod(body.daily) : parseLimitPeriod(body.daily),
				weekly: track === 'work' ? parseSummaryPeriod(body.weekly) : parseLimitPeriod(body.weekly),
			} : { groups: parseGroupUsage(body.groups), daily: parseActivity(body.daily), weekly: parseActivity(body.weekly) }),
			...(activity === undefined ? {} : { daily_activity: activity }),
			...(workweek === undefined ? {} : { workweek }),
		}
	}

	async fetchGroupPlan(token: string, weekStart: string) {
		const start = Date.parse(weekStart)
		if (!isTargetOverrideDate(weekStart) || new Date(start).getUTCDay() !== 1) {
			throw new Error('Supply a Monday in Asia/Jakarta as YYYY-MM-DD.')
		}
		const body = await responseJSON(await this.#request(`/v1/group-plan?weekStart=${weekStart}`, token, { method: 'GET' }))
		if (!isRecord(body) || typeof body.group !== 'string' || !body.group.trim() || body.timeZone !== 'Asia/Jakarta' ||
			body.weekStart !== weekStart || !Array.isArray(body.days) || body.days.length !== 7 ||
			typeof body.asOf !== 'string' || !isRecord(body.today) ||
			body.today.date !== new Intl.DateTimeFormat('sv-SE', { timeZone: body.timeZone }).format(parseTimestamp(body.asOf)) ||
			(body.today.recordedMinutes !== null && !isMinutes(body.today.recordedMinutes))) throw new ServiceRequestError('protocol', false)
		const days = body.days.map((day, i) => {
			if (!isRecord(day) || day.date !== new Date(start + i * 86_400_000).toISOString().slice(0, 10) ||
				(day.targetMinutes !== null && !isMinutes(day.targetMinutes)) || (day.policyType !== null && !isPolicy(day.policyType)) ||
				(day.dayOff !== null && typeof day.dayOff !== 'boolean') || (day.restDay !== null && typeof day.restDay !== 'boolean')) {
				throw new ServiceRequestError('protocol', false)
			}
			const { date, targetMinutes, policyType, dayOff, restDay } = day
			return { date, targetMinutes, policyType, dayOff, restDay }
		})
		return { group: body.group, timeZone: body.timeZone, weekStart, days,
			today: { date: body.today.date, recordedMinutes: body.today.recordedMinutes }, asOf: body.asOf }
	}

	/** Reads Work targets for the Monday–Sunday week containing `date`. Undefined means the service lacks this route. */
	async fetchWorkPlan(token: string, date: string): Promise<WorkPlan | undefined> {
		if (!isTargetOverrideDate(date)) throw new ServiceRequestError('protocol', false)
		const response = await this.#request(`/v1/work-plan?week=${date}`, token, { method: 'GET' }, true)
		if (response.status === 404) return undefined
		const body = await responseJSON(response)
		if (
			!isRecord(body) || body.schema_version !== 1 || body.track !== 'work' ||
			body.timezone !== 'Asia/Jakarta' || typeof body.as_of !== 'string' ||
			typeof body.week !== 'string' || !/^\d{4}-W\d{2}$/.test(body.week)
		) throw new ServiceRequestError('protocol', false)
		parseTimestamp(body.as_of)
		const dateMs = Date.parse(`${date}T00:00:00Z`)
		const start = dateMs - ((new Date(dateMs).getUTCDay() + 6) % 7) * 86_400_000
		if (body.groups !== undefined) {
			if (body.start_date !== new Date(start).toISOString().slice(0, 10) || !Array.isArray(body.groups) ||
				!body.groups.every(g => isRecord(g) && typeof g.name === 'string' && (g.policies !== undefined ?
					Array.isArray(g.policies) && g.policies.length === 7 && g.policies.every(p => p === null || isRecord(p) && isPolicy(p.limit) && isMinutes(p.minutes) && typeof p.state === 'string' && (p.limit !== 'range' || isMinutes(p.upper))) :
					g.limit === undefined ? g.minutes === undefined :
					(g.limit === 'hard' || g.limit === 'soft') && Array.isArray(g.minutes) && g.minutes.length === 7 && g.minutes.every(isMinutes)))) {
				throw new ServiceRequestError('protocol', false)
			}
			return { as_of: body.as_of, week: body.week, days: [], groups: body.groups, start_date: body.start_date }
		}
		if (!Array.isArray(body.days) || body.days.length !== 7) throw new ServiceRequestError('protocol', false)
		const days = body.days.map((day: unknown, index: number): WorkPlanDay => {
			if (
				!isRecord(day) || day.date !== new Date(start + index * 86_400_000).toISOString().slice(0, 10) ||
				!Number.isInteger(day.target_minutes) || (day.target_minutes as number) < 0 || (day.target_minutes as number) > 1_440 ||
				(day.override_minutes !== null && day.override_minutes !== 0 && day.override_minutes !== 240) ||
				(day.override_minutes !== null && day.override_minutes !== day.target_minutes)
			) throw new ServiceRequestError('protocol', false)
			return { date: day.date, target_minutes: day.target_minutes as number, override_minutes: day.override_minutes }
		})
		if (body.start_date !== days[0]!.date || body.end_date !== days[6]!.date) throw new ServiceRequestError('protocol', false)
		return { as_of: body.as_of, week: body.week, days }
	}

	async putTargetOverride(
		token: string,
		date: string,
		targetMinutes: TargetOverride['target_minutes'] = 0,
	): Promise<TargetOverride> {
		if (!isTargetOverrideDate(date)) throw new ServiceRequestError('protocol', false)
		const response = await this.#request(`/v1/target-overrides/${date}`, token, {
			method: 'PUT',
			body: JSON.stringify({ target_minutes: targetMinutes }),
		})
		const body = await responseJSON(response)
		if (
			!isRecord(body) ||
			Object.keys(body).length !== 2 ||
			body.date !== date ||
			body.target_minutes !== targetMinutes
		) {
			throw new ServiceRequestError('protocol', false)
		}
		return { date, target_minutes: targetMinutes }
	}

	async clearTargetOverride(token: string, date: string): Promise<void> {
		if (!isTargetOverrideDate(date)) throw new ServiceRequestError('protocol', false)
		const response = await this.#request(`/v1/target-overrides/${date}`, token, {
			method: 'DELETE',
		})
		if (response.status !== 204) throw new ServiceRequestError('protocol', false)
	}

	async #request(
		path: string,
		token: string,
		init: RequestInit,
		allowNotFound = false,
	): Promise<Response> {
		let response: Response
		try {
			response = await this.#fetch(new URL(path, this.#baseURL).toString(), {
				...init,
				redirect: 'error',
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
				headers: {
					accept: 'application/json',
					...(path.startsWith('/v1/summary') || path.startsWith('/v1/work-plan?') ? { 'Cukup-Groups': '1' } : {}),
					...(path === '/v1/events:batch' ? { [SEQUENCE_RECOVERY_HEADER]: '1' } : {}),
					authorization: `Bearer ${token}`,
					...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
				},
			})
		} catch {
			throw new ServiceRequestError('network', true)
		}

		if (response.ok || (allowNotFound && response.status === 404)) return response
		if (path.startsWith('/v1/target-overrides/') && response.status === 409) throw new ServiceRequestError('group-schedule', false)
		if ((path === '/v1/groups' || path === '/v1/groups/days-off') && (response.status === 409 || response.status === 400)) {
			const body = await responseJSON(response)
			throw new Error(isRecord(body) && typeof body.error === 'string' ? body.error : 'Read the groups again before editing.')
		}
		if (response.status === 401 || response.status === 403) {
			throw new ServiceRequestError('authentication', false)
		}
		if (response.status === 408 || response.status === 425 || response.status === 429) {
			throw new ServiceRequestError('service', true)
		}
		if (response.status >= 500) throw new ServiceRequestError('service', true)
		throw new ServiceRequestError('protocol', false)
	}
}

export function parseSummary(value: unknown): AuthoritativeSummary {
	if (
		!isRecord(value) ||
		value.schema_version !== SUMMARY_SCHEMA_VERSION ||
		typeof value.as_of !== 'string'
	) {
		throw new ServiceRequestError('protocol', false)
	}
	parseTimestamp(value.as_of)
	return {
		schema_version: SUMMARY_SCHEMA_VERSION,
		as_of: value.as_of,
		...(value.groups !== undefined && { groups: parseGroupUsage(value.groups) }),
		daily: parseSummaryPeriod(value.daily),
		weekly: parseSummaryPeriod(value.weekly),
	}
}

export function validateServiceURL(value: string): URL {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw new Error('CUKUP_SERVICE_URL must be an absolute HTTPS URL.')
	}
	if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
		throw new Error('CUKUP_SERVICE_URL must be an origin without credentials, paths, queries, or fragments.')
	}
	const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
	if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
		throw new Error('CUKUP_SERVICE_URL must use HTTPS except for a loopback deployment proxy.')
	}
	return url
}

export function isTargetOverrideDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
	if (!match) return false
	const year = Number(match[1])
	const month = Number(match[2])
	const day = Number(match[3])
	if (year < 1 || month < 1 || month > 12) return false
	const daysInMonth = [
		31,
		year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
		31,
		30,
		31,
		30,
		31,
		31,
		30,
		31,
		30,
		31,
	][month - 1]!
	return day >= 1 && day <= daysInMonth
}

function parseLimitPeriod(value: unknown): LimitPeriod {
	if (
		!isRecord(value) ||
		(value.status !== 'WITHIN' && value.status !== 'TOLERANCE' && value.status !== 'EXCEEDED') ||
		!isMinutes(value.worked_minutes) || !isMinutes(value.target_minutes) ||
		!isMinutes(value.upper_limit_minutes) || !isMinutes(value.difference_minutes) ||
		value.upper_limit_minutes < value.target_minutes
	) throw new ServiceRequestError('protocol', false)
	return {
		status: value.status,
		worked_minutes: value.worked_minutes,
		target_minutes: value.target_minutes,
		upper_limit_minutes: value.upper_limit_minutes,
		difference_minutes: value.difference_minutes,
	}
}

function parseSummaryPeriod(value: unknown): SummaryPeriod {
	if (
		!isRecord(value) ||
		(value.status !== 'UNDER' && value.status !== 'COMPLETE' && value.status !== 'OVER') ||
		!isMinutes(value.worked_minutes) ||
		!isMinutes(value.target_minutes) ||
		!isMinutes(value.difference_minutes)
	) {
		throw new ServiceRequestError('protocol', false)
	}
	return {
		status: value.status,
		worked_minutes: value.worked_minutes,
		target_minutes: value.target_minutes,
		difference_minutes: value.difference_minutes,
	}
}

function responseJSON(response: Response): Promise<unknown> {
	return response.json().catch(() => {
		throw new ServiceRequestError('protocol', false)
	})
}

function parseTimestamp(value: string): number {
	const parsed = Date.parse(value)
	if (!Number.isFinite(parsed) || !value.endsWith('Z')) {
		throw new ServiceRequestError('protocol', false)
	}
	return parsed
}

function isDeliveryStatus(value: unknown): value is DeliveryStatus {
	return value === 'accepted' || value === 'duplicate' || value === 'conflict' || value === 'rejected'
}

function isMinutes(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0
}

function isEventSchemaVersion(value: unknown): value is 1 | 2 {
	return value === EVENT_SCHEMA_VERSION_V1 || value === EVENT_SCHEMA_VERSION_V2
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function serviceErrorMessage(kind: ServiceRequestError['kind']): string {
	switch (kind) {
		case 'group-schedule':
			return 'Change days off in Edit groups or supply the group name to work_hours_update_days_off.'
		case 'authentication':
			return 'Cukup authentication was rejected.'
		case 'network':
			return 'The Cukup service is unreachable.'
		case 'protocol':
			return 'The Cukup service returned an invalid response.'
		case 'service':
			return 'The Cukup service is temporarily unavailable.'
	}
}
