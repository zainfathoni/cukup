import { summarizeWork } from './aggregation.ts'
import { parseClaim } from './claims.ts'
import { isBearerToken, type OidcVerifier } from './auth.ts'
import { SERVICE_TIMEZONE } from './config.ts'
import { jakartaDate, policyOn, type ProjectRules } from './groups.ts'
import type { DashboardBackend } from './dashboard/backend.ts'
import { EXPLAINER_ROUTES } from './dashboard/explainer.ts'
import { buildTrackSummary, buildWorkPlan } from './dashboard/report-builder.ts'
import { SOCIAL_IMAGE_ROUTE } from './dashboard/social-image.ts'
import { ServiceLogger } from './logger.ts'
import {
	MAX_REQUEST_BYTES,
	SEQUENCE_RECOVERY_HEADER,
	batchResults,
	parseBatch,
	parseSignals,
	isThreadKey,
	parseCountingMode,
	parseExecutorProfile,
	parseThreadSessions,
	parseTargetOverride,
	parseTargetOverrideDate,
	type BatchResult,
} from './protocol.ts'
import { ServiceStore } from './store.ts'
import type { Principal } from './types.ts'

type OidcVerification = Pick<OidcVerifier, 'verify'>

type AppOptions = {
	store: ServiceStore
	oidcVerifier: OidcVerification
	now?: () => number
	logger?: ServiceLogger
	requireHttps?: boolean
	trustTlsProxy?: boolean
	fleetHostnames?: ReadonlySet<string>
	preferredNewEventSchemaVersion?: 1 | 2
	workProjects?: ProjectRules
	apiHostname: string
	dashboardHostname: string
	dashboard?: Pick<DashboardBackend, 'fetch'>
}

export function createApp(options: AppOptions): { fetch(request: Request): Promise<Response> } {
	const now = options.now ?? Date.now
	const logger = options.logger ?? new ServiceLogger()
	const requireHttps = options.requireHttps ?? true
	const trustTlsProxy = options.trustTlsProxy ?? false
	const fleetHostnames = options.fleetHostnames ?? new Set<string>()
	const preferredNewEventSchemaVersion = options.preferredNewEventSchemaVersion ?? 1
	const { apiHostname, dashboardHostname } = options

	return {
		async fetch(request: Request): Promise<Response> {
			const startedAt = performance.now()
			const url = new URL(request.url)
			let response: Response
			try {
				const hostname = originalHostname(request, url)
				if (url.pathname === '/up') {
					response =
						request.method === 'GET'
							? json({ ok: true })
							: json({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
				} else if (hostname === dashboardHostname) {
					response =
						options.dashboard && (!requireHttps || isSecureRequest(request, trustTlsProxy))
							? await options.dashboard.fetch(request, url)
							: json({ error: 'not_found' }, 404)
				} else if (hostname !== apiHostname) {
					response = json({ error: 'not_found' }, 404)
				} else if (url.pathname === '/healthz') {
					response =
						request.method === 'GET'
							? json({ ok: true })
							: json({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
				} else if (url.pathname.startsWith('/v1/')) {
					if (requireHttps && !isSecureRequest(request, trustTlsProxy)) {
						response = json({ error: 'secure_transport_required' }, 400)
					} else {
						const principal = await authenticate(request, options.store, options.oidcVerifier)
						response = principal
							? await authenticatedResponse(
									request,
									url,
									principal,
									options.store,
									now,
									fleetHostnames,
									preferredNewEventSchemaVersion,
									options.workProjects,
								)
							: json(
									{ error: 'unauthorized' },
									401,
									{ 'www-authenticate': 'Bearer' },
								)
					}
				} else {
					response = json({ error: 'not_found' }, 404)
				}
			} catch (error) {
				logger.error('request_failed', {
					method: request.method,
					path: logPath(url.pathname),
					error: error instanceof Error ? error.name : 'unknown',
				})
				response = json({ error: 'internal_error' }, 500)
			}
			logger.info('request', {
				method: request.method,
				path: logPath(url.pathname),
				status: response.status,
				duration_ms: Math.round(performance.now() - startedAt),
			})
			return response
		},
	}
}

async function authenticatedResponse(
	request: Request,
	url: URL,
	principal: Principal,
	store: ServiceStore,
	now: () => number,
	fleetHostnames: ReadonlySet<string>,
	preferredNewEventSchemaVersion: 1 | 2,
	workProjects: ProjectRules | undefined,
): Promise<Response> {
	const { contributor } = principal
	if (url.pathname === '/v1/group-plan' && request.method === 'GET') {
		if (!contributor) return json({ error: 'forbidden' }, 403)
		const settings = store.groupSettings()
		const group = settings?.byProject.get(contributor.alias)
		if (!group || group.track !== 'work' || group.archived) return json({ error: 'forbidden' }, 403)
		const weekStart = url.searchParams.get('weekStart')
		const plan = weekStart && url.searchParams.size === 1 && buildWorkPlan(weekStart, new Map())
		if (!plan || plan.start_date !== weekStart || !parseTargetOverrideDate(plan.end_date)) {
			return json({ error: 'invalid_request' }, 400)
		}
		const nowMs = now()
		const usage = buildTrackSummary(store, 'work', nowMs, settings).groups?.find(g => g.name === group.name)
		return json({
			group: group.name, timeZone: SERVICE_TIMEZONE, weekStart,
			days: plan.days.map(({ date }) => {
				const policy = policyOn(group, date)
				return { date, targetMinutes: policy?.minutes ?? null, policyType: policy?.limit ?? null,
					dayOff: policy ? policy.state === 'Day off' : null, restDay: policy ? policy.state === 'Rest day' : null }
			}),
			today: { date: jakartaDate.format(nowMs), recordedMinutes: usage?.today ?? null },
			asOf: new Date(nowMs).toISOString(),
		})
	}
	if (contributor && !(request.method === 'GET' && ['/v1/time', '/v1/capabilities'].includes(url.pathname)) &&
		!(request.method === 'POST' && ['/v1/events:batch', '/v1/live'].includes(url.pathname))) {
		return json({ error: 'forbidden' }, 403)
	}
	if (url.pathname === '/v1/live') {
		if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' })
		if (!isJsonRequest(request)) return json({ error: 'unsupported_media_type' }, 415)
		const body = await requestBody(request)
		const signals = body.outcome === 'valid' && parseSignals(body.value)
		if (!signals) return json({ error: 'invalid_request' }, body.outcome === 'too_large' ? 413 : 400)
		store.observe(principal, signals, now())
		return empty(204)
	}
	if (url.pathname === '/v1/time') {
		return request.method === 'GET'
			? json({ server_time: new Date(now()).toISOString() })
			: json({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
	}
	if (url.pathname === '/v1/groups/days-off') {
		if (url.search) return json({ error: 'invalid_request' }, 400)
		if (request.method !== 'POST' && request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST, PUT' })
		if (!isJsonRequest(request)) return json({ error: 'unsupported_media_type' }, 415)
		const body = await requestBody(request)
		if (body.outcome !== 'valid') return json({ error: 'invalid_request' }, body.outcome === 'too_large' ? 413 : 400)
		const result = store.groupDaysOff(body.value, request.method === 'PUT', now())
		return json(result, result.status)
	}
	if (url.pathname === '/v1/groups') {
		const settings = store.groupSettings()
		if (!settings) return json({ error: 'groups_not_enabled' }, 404)
		if (request.method === 'GET') return json({ revision: settings.revision, groups: settings.groups, play_defaults: settings.play_defaults })
		if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET, PUT' })
		if (!isJsonRequest(request)) return json({ error: 'unsupported_media_type' }, 415)
		const body = await requestBody(request)
		if (body.outcome !== 'valid') return json({ error: 'invalid_request' }, body.outcome === 'too_large' ? 413 : 400)
		const result = store.saveGroup(body.value)
		return json(result, result.status)
	}
	const acceptsGroups = request.headers.get('Cukup-Groups') === '1'
	if (url.pathname === '/v1/summary') {
		if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
		workProjects = store.groupSettings() ?? workProjects
		if (!url.searchParams.has('track')) {
			const nowMs = now()
			const global = summarizeWork(store.events(), nowMs, undefined, store.targetOverrides())
			if (acceptsGroups && workProjects && 'groups' in workProjects) {
				return json({ ...global, groups: buildTrackSummary(store, 'all', nowMs, workProjects).groups })
			}
			return json(global)
		}
		const track = url.searchParams.get('track')
		const includeTimeline = url.searchParams.get('timeline') === '1'
		if (
			(track !== 'work' && track !== 'play' && track !== 'all') ||
			url.searchParams.size !== (includeTimeline ? 2 : 1)
		) return json({ error: 'invalid_request' }, 400)
		const nowMs = now()
		const summary = buildTrackSummary(store, track, nowMs, workProjects, includeTimeline, acceptsGroups)
		return json({
			schema_version: 1,
			track,
			timezone: SERVICE_TIMEZONE,
			as_of: new Date(nowMs).toISOString(),
			daily: summary.today,
			weekly: summary.week,
			groups: summary.groups,
			daily_activity: summary.daily_activity,
			workweek: summary.workweek,
		})
	}
	if (url.pathname === '/v1/work-plan') {
		if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
		const week = url.searchParams.get('week')
		const plan = week !== null && url.searchParams.size === 1
			? buildWorkPlan(week, store.targetOverrides())
			: undefined
		if (!plan) return json({ error: 'invalid_request' }, 400)
		const settings = acceptsGroups && store.groupSettings()
		if (settings) return json({
			schema_version: 1, track: 'work', timezone: SERVICE_TIMEZONE, as_of: new Date(now()).toISOString(),
			week: plan.week, start_date: plan.start_date, end_date: plan.end_date,
			groups: settings.groups.filter(g => g.track === 'work').map(g => {
				const policies = plan.days.map(day => policyOn(g, day.date))
				if (g.periods) return policies.some(Boolean) ? { name: g.name, policies } : undefined
				return g.archived ? undefined : { name: g.name, limit: g.limit, minutes: g.minutes && policies.map(p => p!.minutes) }
			}).filter(Boolean),
		})
		return json({
			schema_version: 1,
			track: 'work',
			timezone: SERVICE_TIMEZONE,
			as_of: new Date(now()).toISOString(),
			...plan,
		})
	}
	if (url.pathname === '/v1/turn-claims') {
		if (principal.kind !== 'bearer') return json({ error: 'forbidden' }, 403)
		if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' })
		if (!isJsonRequest(request)) return json({ error: 'unsupported_media_type' }, 415)
		const body = await requestBody(request)
		if (body.outcome === 'too_large') return json({ error: 'payload_too_large' }, 413)
		const value = body.outcome === 'valid' ? body.value : null
		if (url.search || !value || typeof value !== 'object' || !('key' in value) || !isThreadKey(value.key) ||
			!('claim' in value) || Object.keys(value).some(k => !['key', 'claim', 'revision'].includes(k))) {
			return json({ error: 'invalid_request' }, 400)
		}
		const time = now()
		const claim = value.claim === null ? null : parseClaim(value.claim, time)
		const revision = 'revision' in value ? value.revision : undefined
		if (claim === undefined || (revision !== undefined && !isThreadKey(revision))) return json({ error: 'invalid_request' }, 400)
		const result = store.claimTurns(value.key, claim, time, revision, workProjects)
		return result ? json(result) : json({ error: 'claim_conflict' }, 409)
	}
	if (url.pathname.startsWith('/v1/thread-counting/')) {
		const key = url.pathname.slice('/v1/thread-counting/'.length)
		if (!isThreadKey(key) || url.search !== '') return json({ error: 'invalid_request' }, 400)
		if (request.method === 'GET') return json({ mode: store.countingMode(key) })
		if (request.method !== 'PUT') return json({ error: 'method_not_allowed' }, 405, { allow: 'GET, PUT' })
		if (!isJsonRequest(request)) return json({ error: 'unsupported_media_type' }, 415)
		const body = await requestBody(request)
		if (body.outcome === 'too_large') return json({ error: 'payload_too_large' }, 413)
		const mode = body.outcome === 'valid' ? parseCountingMode(body.value) : undefined
		if (mode === undefined) return json({ error: 'invalid_request' }, 400)
		store.setCountingMode(key, mode)
		return json({ mode })
	}
	if (url.pathname === '/v1/thread-sessions:batch') {
		if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' })
		if (url.search !== '') return json({ error: 'invalid_request' }, 400)
		if (!isJsonRequest(request)) return json({ error: 'unsupported_media_type' }, 415)
		const body = await requestBody(request)
		if (body.outcome === 'too_large') return json({ error: 'payload_too_large' }, 413)
		const sessions = body.outcome === 'valid' ? parseThreadSessions(body.value) : undefined
		if (!sessions) return json({ error: 'invalid_request' }, 400)
		const linked = store.linkThreadSessions(principal, sessions)
		if (!linked) return json({ error: 'session_link_conflict' }, 409)
		return json(linked)
	}
	if (url.pathname.startsWith('/v1/target-overrides/')) {
		if (store.groupSettings()) return json({ error: 'use_group_settings' }, 409)
		const date = parseTargetOverrideDate(url.pathname.slice('/v1/target-overrides/'.length))
		if (date === undefined || url.search !== '') return json({ error: 'invalid_request' }, 400)
		if (request.method === 'DELETE') {
			if (request.body !== null) return json({ error: 'invalid_request' }, 400)
			store.clearTargetOverride(date)
			return empty(204)
		}
		if (request.method !== 'PUT') {
			return json({ error: 'method_not_allowed' }, 405, { allow: 'PUT, DELETE' })
		}
		if (!isJsonRequest(request)) return json({ error: 'unsupported_media_type' }, 415)
		const body = await requestBody(request)
		if (body.outcome === 'too_large') return json({ error: 'payload_too_large' }, 413)
		if (body.outcome === 'invalid') return json({ error: 'invalid_request' }, 400)
		const targetOverride = parseTargetOverride(body.value)
		if (!targetOverride) return json({ error: 'invalid_request' }, 400)
		const stored = store.putTargetOverride(date, targetOverride.targetMinutes, now())
		return json({ date: stored.date, target_minutes: stored.targetMinutes })
	}
	if (url.pathname === '/v1/capabilities') {
		return request.method === 'GET'
			? json({
					schema_version: 1,
					accepted_event_schema_versions: contributor ? [2] : [1, 2],
					preferred_new_event_schema_version: contributor ? 2 : preferredNewEventSchemaVersion,
					thread_counting: !contributor,
					live: true,
					...(contributor && { contributor_alias: contributor.alias }),
				})
			: json({ error: 'method_not_allowed' }, 405, { allow: 'GET' })
	}
	if (url.pathname === '/v1/executor-profile') {
		if (request.method !== 'PUT') {
			return json({ error: 'method_not_allowed' }, 405, { allow: 'PUT' })
		}
		if (principal.kind !== 'bearer') {
			return json({ error: 'physical_bearer_required' }, 403)
		}
		if (!isJsonRequest(request)) return json({ error: 'unsupported_media_type' }, 415)
		const body = await requestBody(request)
		if (body.outcome === 'too_large') return json({ error: 'payload_too_large' }, 413)
		if (body.outcome === 'invalid') return json({ error: 'invalid_request' }, 400)
		const hostname = parseExecutorProfile(body.value)
		if (hostname === undefined || !fleetHostnames.has(hostname)) {
			return json({ error: 'invalid_executor_profile' }, 422)
		}
		const result = store.bindExecutorLabel(principal.tokenId, hostname)
		return result.outcome === 'bound'
			? json({ executor_label: result.executorLabel })
			: json({ error: 'executor_profile_conflict' }, 409)
	}
	if (url.pathname === '/v1/events:batch') {
		if (request.method !== 'POST') {
			return json({ error: 'method_not_allowed' }, 405, { allow: 'POST' })
		}
		if (!isJsonRequest(request)) {
			return json({ error: 'unsupported_media_type' }, 415)
		}
		const body = await requestBody(request)
		if (body.outcome === 'too_large') return json({ error: 'payload_too_large' }, 413)
		if (body.outcome === 'invalid') return json({ error: 'invalid_request' }, 400)
		const entries = parseBatch(body.value)
		if (!entries) return json({ error: 'invalid_request' }, 400)

		const receivedAtMs = now()
		const results: BatchResult[] = batchResults(
			entries,
			(event) => store.ingest(principal, event, receivedAtMs),
			(event) => store.isStored(principal, event),
			request.headers.get(SEQUENCE_RECOVERY_HEADER) === '1',
		)
		return json({ results })
	}
	return json({ error: 'not_found' }, 404)
}

async function authenticate(
	request: Request,
	store: ServiceStore,
	oidcVerifier: OidcVerification,
): Promise<Principal | undefined> {
	const authorization = request.headers.get('authorization')
	const match = authorization ? /^Bearer ([^\s]+)$/.exec(authorization) : null
	if (!match) return undefined
	const credential = match[1]!
	if (isBearerToken(credential)) return credential.startsWith('cukup_runner_v1_')
		? store.authenticateRunner(credential) : store.authenticateBearer(credential)
	return (await oidcVerifier.verify(credential)) || undefined
}

function isSecureRequest(request: Request, trustTlsProxy: boolean): boolean {
	if (trustTlsProxy) return request.headers.get('x-forwarded-proto') === 'https'
	return new URL(request.url).protocol === 'https:'
}

function originalHostname(request: Request, url: URL): string {
	return request.headers.get('host') ?? url.host
}

const explainerPaths: ReadonlySet<string> = new Set(Object.values(EXPLAINER_ROUTES))

function logPath(pathname: string): string {
	if (pathname.startsWith('/v1/thread-counting/')) return '/v1/thread-counting/:key'
	if (pathname.startsWith('/v1/target-overrides/')) {
		return '/v1/target-overrides/:date'
	}
	if (
		pathname === '/up' ||
		pathname === '/healthz' ||
		pathname === '/v1/time' ||
		pathname === '/v1/capabilities' ||
		pathname === '/v1/executor-profile' ||
		pathname === '/v1/events:batch' ||
		pathname === '/v1/thread-sessions:batch' ||
		pathname === '/v1/summary' ||
		pathname === '/v1/group-plan' ||
		pathname === '/v1/work-plan' ||
		pathname === '/' ||
		pathname === '/auth/github' ||
		pathname === '/auth/github/callback' ||
		pathname === '/logout' ||
		pathname === '/dashboard/report' ||
		pathname === '/assets/dashboard.css' ||
		pathname === '/assets/dashboard.js' ||
		pathname === '/assets/favicon.svg' ||
		pathname === SOCIAL_IMAGE_ROUTE ||
		explainerPaths.has(pathname)
	) {
		return pathname
	}
	return pathname.startsWith('/v1/') ? '/v1/*' : 'other'
}

function isJsonRequest(request: Request): boolean {
	return (
		request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ===
		'application/json'
	)
}

async function requestBody(
	request: Request,
): Promise<
	| { outcome: 'valid'; value: unknown }
	| { outcome: 'invalid' }
	| { outcome: 'too_large' }
> {
	const contentLength = Number(request.headers.get('content-length'))
	if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
		return { outcome: 'too_large' }
	}
	const text = await request.text()
	if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) return { outcome: 'too_large' }
	try {
		return { outcome: 'valid', value: JSON.parse(text) }
	} catch {
		return { outcome: 'invalid' }
	}
}

function json(
	body: unknown,
	status = 200,
	headers: Record<string, string> = {},
): Response {
	return Response.json(body, {
		status,
		headers: {
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff',
			...headers,
		},
	})
}

function empty(status: number): Response {
	return new Response(null, {
		status,
		headers: {
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff',
		},
	})
}
