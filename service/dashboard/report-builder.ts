import {
	addDays,
	buildGlobalIntervals,
	buildSessionIntervals,
	localDateAt,
	periodStatus,
	sessionPairs,
	startOfZonedDay,
	targetMinutesFor,
	unionIntervals,
	type CivilDate,
	type Interval,
} from '../aggregation.ts'
import { SERVICE_TIMEZONE } from '../config.ts'
import { defaultGroupColor } from '../group-colors.ts'
import { defaultPlayMinutes, policyOn, projectTrack, scheduleOn, type ProjectGroup, type ProjectGroups, type ProjectRules } from '../groups.ts'
import { allocateDays } from './allocation.ts'
import { CLAIMED_TURNS_LABEL, LIVE_EXPIRY_MS, LIVE_TTL_MS, type AttributedStoredWorkEvent, type LiveSignal, type StoredWorkEvent } from '../types.ts'
import { liveStates, type LiveProject, maxFilterValues, withPlayAllowance } from './report.ts'
import type {
	ActivityInterval,
	ActivityPeriod,
	DashboardReport,
	DashboardSelection,
	DayBreakdown,
	DayDetail,
	ExecutorSummary,
	GroupReport,
	OverallSummary,
	Panel,
	Timeline,
	TimelineLane,
	Track,
	Trend,
	TrendSeries,
} from './report.ts'

export type DashboardReportStore = {
	readonly liveHistorySince?: number
	liveSignal?(startId: string): LiveSignal | undefined
	dashboardRevision?(): string
	events(): StoredWorkEvent[]
	attributedEvents(): AttributedStoredWorkEvent[]
	targetOverrides(): ReadonlyMap<string, number>
	listBearerMetadata(): Array<{
		revokedAt: string | null
		executorLabel: string | null
	}>
}

export type DashboardLabels = { projects: string[]; executors: string[] }

type AttributedInterval = Interval & { project: string; executor: string }

type DashboardSnapshot = {
	labels: DashboardLabels
	intervals: ReturnType<typeof sessionHistory>
	presence?: ReturnType<typeof presenceHistory>
	executors: ExecutorSummary[]
}

/** One snapshot per owner backend. Never retain event records or rendered responses. */
export function dashboardSnapshotReader(store: DashboardReportStore) {
	let cached: { revision: string; snapshot: DashboardSnapshot } | undefined
	return () => {
		const revision = store.dashboardRevision?.()
		if (cached && cached.revision === revision) return cached.snapshot
		cached = undefined
		const events = store.attributedEvents()
		const credentials = store.listBearerMetadata()
		const snapshot = {
			labels: dashboardLabels(events, credentials),
			intervals: sessionHistory(events),
			presence: store.liveSignal ? presenceHistory(events) : undefined,
			executors: buildExecutors(events, credentials),
		}
		if (revision !== undefined && revision === store.dashboardRevision?.()) cached = { revision, snapshot }
		return snapshot
	}
}

export function availableDashboardLabels(store: DashboardReportStore): DashboardLabels {
	return dashboardLabels(store.attributedEvents(), store.listBearerMetadata())
}

function dashboardLabels(events: readonly AttributedStoredWorkEvent[], credentials: ReturnType<DashboardReportStore['listBearerMetadata']>): DashboardLabels {
	const projects = new Set<string>(['Unassigned'])
	const executors = new Set<string>()
	for (const event of events) {
		if (event.kind === 'agent.start') projects.add(event.projectSlug ?? 'Unassigned')
		executors.add(event.executorLabel)
	}
	for (const credential of credentials) {
		executors.add(credential.executorLabel ?? 'unassigned-executor')
	}
	return {
		projects: [...projects].sort(labelOrder),
		executors: [...executors].sort(labelOrder),
	}
}

export function parseDashboardSelection(
	value: unknown,
	labels: DashboardLabels,
): DashboardSelection | undefined {
	if (
		!isRecord(value) ||
		!hasExactKeys(value, [
			'projects', 'executors', 'range',
			...('timeline_date' in value ? ['timeline_date'] : []),
			...('track' in value ? ['track'] : []),
		])
	) {
		return undefined
	}
	if (value.track !== undefined && value.track !== 'work' && value.track !== 'play' && value.track !== 'all') return undefined
	const selectedTrack = value.track === undefined ? {} : { track: value.track as Track }
	const projects = parseSelectionValues(value.projects, new Set(labels.projects))
	const executors = parseSelectionValues(value.executors, new Set(labels.executors))
	if (!projects || !executors || !isRecord(value.range)) return undefined
	const timelineDate = value.timeline_date
	if (timelineDate !== undefined && (typeof timelineDate !== 'string' || !parseCivilDate(timelineDate))) {
		return undefined
	}
	const selectedDate = timelineDate === undefined ? {} : { timeline_date: timelineDate }
	const range = value.range
	if (range.preset === 7 || range.preset === 30 || range.preset === 90) {
		if (!hasExactKeys(range, ['preset'])) return undefined
		return { projects, executors, ...selectedDate, ...selectedTrack, range: { preset: range.preset } }
	}
	if (
		range.preset !== 'custom' ||
		!hasExactKeys(range, ['preset', 'start_date', 'end_date']) ||
		typeof range.start_date !== 'string' ||
		typeof range.end_date !== 'string'
	) {
		return undefined
	}
	const start = parseCivilDate(range.start_date)
	const end = parseCivilDate(range.end_date)
	if (!start || !end) return undefined
	const days = civilDayNumber(end) - civilDayNumber(start)
	if (days < 0 || days > 365) return undefined
	return {
		projects,
		executors,
		...selectedDate,
		...selectedTrack,
		range: {
			preset: 'custom',
			start_date: range.start_date,
			end_date: range.end_date,
		},
	}
}

export function buildDashboardReport(
	store: DashboardReportStore,
	selection: DashboardSelection,
	nowMs: number,
	workProjects?: ProjectRules,
	snapshot?: DashboardSnapshot,
): DashboardReport {
	const asOf = new Date(nowMs).toISOString()
	const track = selection.track ?? 'all'
	const serviceDate = localDateAt(nowMs, SERVICE_TIMEZONE)
	const today = civilDateString(serviceDate)
	let computed: AttributedInterval[] | undefined
	let overrides: ReadonlyMap<string, number> | undefined
	const groups = workProjects && 'groups' in workProjects ? workProjects : undefined
	let history = snapshot?.intervals
	let raw: AttributedStoredWorkEvent[] | undefined
	const events = () => raw ??= store.attributedEvents()
	const sessions = () => history ??= sessionHistory(events())
	const targets = () => overrides ??= store.targetOverrides()
	const intervals = () => computed ??= currentIntervals(
		sessions(), nowMs, track, workProjects,
	)
	let rules: PeriodRules
	const periods = () => rules ??= groups ? comparisonRules(groups, sessions(), nowMs) : targets()
	let labels: DashboardLabels = { projects: [], executors: [] }
	let todayProjects: DayBreakdown[] | undefined
	let live: DashboardReport['live'] = store.liveSignal ? null : undefined
	try {
		labels = availableDashboardLabelsForWeek(intervals(), selection, nowMs)
		if (store.liveSignal) live = liveProjects(snapshot?.presence ?? presenceHistory(events()), store, nowMs, track, workProjects)
		// Overview retains the History filters. A custom range can omit today's project totals.
		const range = selection.range
		if (groups && range.preset === 'custom' && (today < range.start_date || today > range.end_date)) {
			todayProjects = todayProjectMinutes(sessions(), nowMs, track, groups)
		}
	} catch {
		// Label discovery is not allowed to make otherwise independent panels look healthy.
	}
	return {
		schema_version: 1,
		track,
		...(todayProjects && { today_projects: todayProjects }),
		...(live !== undefined && { live }),
		as_of: asOf,
		timezone: SERVICE_TIMEZONE,
		timeline_date: selection.timeline_date ?? today,
		available_projects: labels.projects,
		available_executors: labels.executors,
		overall: buildPanel('Working-time summary is unavailable.', () =>
			// SQLite attributes every event through its source owner. Standalone stores can have a separate summary source.
			track === 'all' && !snapshot && !groups
				? buildTrackSummary(store, track, nowMs)
				: summarizeIntervals(unionIntervals(intervals()), track, nowMs, periods(), false),
		),
		...(groups && {
			groups: buildPanel('Group totals are unavailable.', () =>
				buildGroupReports(currentIntervals(sessions(), nowMs, 'all', groups), groups, selection, nowMs)
					.map((row, i) => ({ ...row, calendar: groupCalendar(groups.groups[i]!, serviceDate) }))),
		}),
		next_work_day_off: buildPanel('Work schedule is unavailable.', () =>
			nextWorkDayOff(serviceDate, groups ?? targets())),
		upcoming_time_off: buildPanel('Upcoming time off could not be loaded.', () =>
			groups ? [] : [...targets()]
				.filter(([date]) => date >= `${today.slice(0, 7)}-01` && mondayOffset(parseCivilDate(date)!) < 5)
				.sort(([left], [right]) => left.localeCompare(right, 'en'))
				.map(([date, target_minutes]) => ({ date, target_minutes })),
		),
		timeline: buildPanel('Activity timeline is unavailable.', () =>
			buildTimeline(intervals(), selection, nowMs, periods()),
		),
		trend: buildPanel('Activity trend is unavailable.', () => {
			const allTracks = groups && track !== 'all' ? currentIntervals(sessions(), nowMs, 'all', groups) : intervals()
			const trend = buildTrend(intervals(), selection, nowMs, periods(), allTracks)
			if (groups) {
				const first = sessions().reduce((ms, s) => s.slug ? Math.min(ms, s.startMs) : ms, Infinity)
				if (Number.isFinite(first)) trend.first_project_date = civilDateString(localDateAt(first, SERVICE_TIMEZONE))
			}
			return trend
		}),
		executors: buildPanel('Executor details are unavailable.', () =>
			snapshot?.executors ?? buildExecutors(store.attributedEvents(), store.listBearerMetadata()),
		),
	}
}

function groupCalendar(group: ProjectGroup, today: CivilDate) {
	const first = { ...today, day: 1 }
	const days = civilDayNumber({ ...first, month: first.month + 3 }) - civilDayNumber(first)
	const calendar: NonNullable<GroupReport['calendar']> = {}
	let active = false
	for (let i = 0; i < days; i++) {
		const date = civilDateString(addDays(first, i))
		const regular = policyOn(group, date, true)
		if (!regular) continue
		if (i >= today.day - 1) active = true
		const exception = scheduleOn(group, date)?.dates?.[date]
		const { limit, minutes, upper } = exception === undefined ? regular : policyOn(group, date)!
		const mark = exception === undefined ? (regular.state === 'Rest day' ? 'Rest' : undefined)
			: exception === 0 ? 'Full'
			: exception * 2 === regular.minutes && (regular.upper ?? regular.minutes) === regular.minutes ? 'Half' : 'Custom'
		calendar[date] = { limit, minutes, upper, mark }
	}
	return active ? calendar : undefined
}

function nextWorkDayOff(today: CivilDate, schedule: ProjectGroups | ReadonlyMap<string, number>) {
	// Match the dashboard calendar: this month and the next two calendar months.
	const days = civilDayNumber({ ...today, month: today.month + 3, day: 1 }) - civilDayNumber(today)
	for (let offset = 0; offset < days; offset++) {
		const day = addDays(today, offset)
		const date = civilDateString(day)
		let explicit: boolean
		if ('groups' in schedule) {
			const policies = schedule.groups.filter(group => group.track === 'work')
				.map(group => policyOn(group, date)).filter(policy => policy !== undefined)
			if (!policies.length || policies.some(policy => policy.state === 'Scheduled')) continue
			explicit = policies.some(policy => policy.state === 'Day off')
		} else {
			if (targetMinutesFor(day, schedule) !== 0) continue
			explicit = schedule.has(date)
		}
		return { date, kind: explicit ? 'day_off' as const : 'rest_day' as const }
	}
	return null
}

function buildGroupReports(
	activity: AttributedInterval[], rules: ProjectGroups, selection: DashboardSelection, nowMs: number,
): GroupReport[] {
	const today = localDateAt(nowMs, SERVICE_TIMEZONE)
	const monday = addDays(today, -mondayOffset(today))
	const week = Array.from({ length: 7 }, (_, i) => civilDateString(addDays(monday, i)))
	const range = trendRange(selection, nowMs)
	const bounds = [
		{ startMs: startOfZonedDay(today, SERVICE_TIMEZONE), endMs: nowMs },
		{ startMs: startOfZonedDay(monday, SERVICE_TIMEZONE), endMs: nowMs },
		{ startMs: startOfZonedDay(range.start, SERVICE_TIMEZONE), endMs: startOfZonedDay(addDays(range.end, 1), SERVICE_TIMEZONE) },
	]
	const intervals = new Map<string, Interval[]>()
	for (const interval of activity) {
		const group = rules.byProject.get(interval.project)
		if (!group) continue
		const lane = intervals.get(group.name) ?? []
		lane.push(interval)
		intervals.set(group.name, lane)
	}
	return rules.groups.map((group, index) => {
		const union = unionIntervals(intervals.get(group.name) ?? [])
		const [daily, weekly, history] = bounds.map(bound => dayStatistics(union, [bound])[0]!)
		const schedule = week.flatMap(date => {
			const policy = policyOn(group, date)
			return policy ? [{ date, ...policy }] : []
		})
		const current = schedule.find(day => day.date === civilDateString(today))
		const weekLimit = schedule.reduce((total, day) => total + day.minutes, 0)
		const committedWeek = group.periods && current && schedule.length < 7 ? totalMinutes(schedule.flatMap(day => {
			const date = parseCivilDate(day.date)!
			return clipAttributedIntervals(union, startOfZonedDay(date, SERVICE_TIMEZONE), startOfZonedDay(addDays(date, 1), SERVICE_TIMEZONE))
		})) : weekly!.minutes
		return {
			name: group.name, projects: group.projects, track: group.track, archived: !!group.archived,
			periods: group.periods?.map(({ start, end }) => ({ start, end })),
			color: group.color ?? defaultGroupColor(index),
			today: daily!.minutes, week: committedWeek, range: Math.round(history!.milliseconds / 60_000), schedule,
			start_date: civilDateString(range.start), end_date: civilDateString(range.end),
			...(current && {
				limit: current.limit, today_limit: current.minutes,
				week_limit: schedule.every(day => day.limit === current.limit) ? weekLimit : undefined,
			}),
		}
	})
}

export function buildTrackSummary(
	store: Pick<DashboardReportStore, 'events' | 'attributedEvents' | 'targetOverrides'>,
	track: Track,
	nowMs: number,
	workProjects?: ProjectRules,
	includeTimeline = false,
	acceptsGroups = true,
): OverallSummary & { daily_activity?: string; workweek?: string; groups?: GroupReport[] } {
	// Older clients still need the original periods, but use the same project classification.
	if (acceptsGroups && workProjects && 'groups' in workProjects) {
		const all = currentIntervals(sessionHistory(store.attributedEvents()), nowMs, 'all', workProjects)
		const selected = track === 'all' ? all : all.filter(item => projectTrack(item.project, workProjects) === track)
		const groups = buildGroupReports(all, workProjects, { range: { preset: 7 }, projects: [], executors: [] }, nowMs)
		return {
			...summarizeIntervals(unionIntervals(selected), track, nowMs, undefined, includeTimeline),
			groups: groups.filter(group => (group.periods ? group.today_limit !== undefined : !group.archived) && (track === 'all' || group.track === track)),
		}
	}
	const intervals = track === 'all'
		? buildGlobalIntervals(store.events(), nowMs)
		: unionIntervals(currentIntervals(sessionHistory(store.attributedEvents()), nowMs, track, workProjects))
	return summarizeIntervals(intervals, track, nowMs, store.targetOverrides(), includeTimeline)
}

function summarizeIntervals(
	intervals: readonly Interval[],
	track: Track,
	nowMs: number,
	overrides: PeriodRules,
	includeTimeline: boolean,
) {
	const today = localDateAt(nowMs, SERVICE_TIMEZONE)
	const weekStart = addDays(today, -mondayOffset(today))
	const minutesSince = (date: CivilDate) => {
		const startMs = startOfZonedDay(date, SERVICE_TIMEZONE)
		return totalMinutes(intervals.map((interval) => ({
			startMs: Math.max(startMs, interval.startMs),
			endMs: Math.max(startMs, interval.endMs),
		})))
	}
	return {
		today: trackPeriod(track, minutesSince(today), today, overrides),
		week: trackPeriod(track, minutesSince(weekStart), weekStart, overrides, 7),
		...(includeTimeline ? { daily_activity: dailyActivity(intervals, startOfZonedDay(today, SERVICE_TIMEZONE)) } : {}),
		// Each digit represents the number of half days off on that weekday, Monday through Friday.
		...(includeTimeline && overrides && !('groups' in overrides) && track === 'work' ? {
			workweek: Array.from({ length: 5 }, (_, i) => {
				const target = overrides.get(civilDateString(addDays(weekStart, i)))
				return target === 0 ? '2' : target === 240 ? '1' : '0'
			}).join(''),
		} : {}),
	}
}

export type WorkPlanDay = {
	date: string
	target_minutes: number
	override_minutes: number | null
}

/** Work targets for the Monday–Sunday week that contains `date`. It reads no evidence. */
export function buildWorkPlan(
	date: string,
	overrides: ReadonlyMap<string, number>,
): { week: string; start_date: string; end_date: string; days: WorkPlanDay[] } | undefined {
	const civilDate = parseCivilDate(date)
	if (!civilDate) return undefined
	const weekStart = addDays(civilDate, -mondayOffset(civilDate))
	const days = Array.from({ length: 7 }, (_, offset) => {
		const day = addDays(weekStart, offset)
		const key = civilDateString(day)
		return {
			date: key,
			target_minutes: targetMinutesFor(day, overrides),
			override_minutes: overrides.get(key) ?? null,
		}
	})
	return { week: isoWeek(civilDate), start_date: days[0]!.date, end_date: days[6]!.date, days }
}

// A fixed-size, five-minute map of the Jakarta day. It contains no project or executor data.
function dailyActivity(intervals: readonly Interval[], startMs: number): string {
	const buckets = Array<string>(288).fill('0')
	for (const interval of intervals) {
		const first = Math.max(0, Math.floor((interval.startMs - startMs) / 300_000))
		const end = Math.min(buckets.length, Math.ceil((interval.endMs - startMs) / 300_000))
		if (first < end) buckets.fill('1', first, end)
	}
	return buckets.join('')
}

type PeriodRules = ReadonlyMap<string, number> | (ProjectGroups & { outside: Map<string, Set<string>> }) | undefined

// Index only activity without a matching schedule, once for all report panels.
function comparisonRules(groups: ProjectGroups, sessions: ReturnType<typeof sessionHistory>, now: number) {
	const outside = new Map<string, Set<string>>()
	for (const { slug, startMs, endMs } of sessions) {
		const end = Math.min(endMs, now)
		if (end <= startMs) continue
		const group = slug && groups.byProject.get(slug)
		if (group && group.track !== 'work') continue
		if (slug && !group) continue
		const last = civilDayNumber(localDateAt(end - 1, SERVICE_TIMEZONE))
		for (let day = localDateAt(startMs, SERVICE_TIMEZONE); civilDayNumber(day) <= last; day = addDays(day, 1)) {
			const key = civilDateString(day)
			if (group && policyOn(group, key)) continue
			const projects = outside.get(key) ?? new Set<string>()
			projects.add(slug ?? 'Unassigned')
			outside.set(key, projects)
		}
	}
	return { ...groups, outside }
}

/** Unlike limits, minimum goals cannot be offset by unrelated capacity. */
export function trackPeriod(
	track: Track,
	minutes: number,
	date: CivilDate,
	overrides: PeriodRules,
	days: 1 | 7 = 1,
	projects: readonly string[] = [],
): ActivityPeriod {
	if (!overrides) return { status: 'ACTIVITY', worked_minutes: minutes, target_minutes: 0 }
	if ('groups' in overrides) {
		const active = overrides.groups.filter(group => track === 'all' || group.track === track)
		const selected = projects.length ? active.filter(group => group.projects.some(slug => projects.includes(slug))) : active
		const includesPlay = track !== 'work' && (!projects.length || projects.some(slug => projectTrack(slug, overrides) === 'play'))
		const kinds = new Set<string>()
		const minimumGroups = new Set<string>()
		let incomplete = false
		let defaultDays = 0
		let limit = 0
		for (let offset = 0; offset < days; offset++) {
			const key = civilDateString(addDays(date, offset))
			for (const slug of overrides.outside.get(key) ?? []) {
				if (!projects.length || projects.includes(slug) || slug === 'Unassigned') incomplete = true
			}
			for (const group of selected) {
				const p = policyOn(group, key)
				if (!p) continue
				if (p.limit === 'minimum') minimumGroups.add(group.name)
				kinds.add(p.limit === 'hard' || p.limit === 'soft' ? 'limit' : p.limit)
				limit += p.minutes
			}
			if (includesPlay && !active.some(g => g.track === 'play' && policyOn(g, key))) {
				defaultDays++
				kinds.add('limit')
			}
		}
		// A track total cannot establish that each separate commitment was met.
		if (kinds.size !== 1 || kinds.has('range')) {
			return { status: 'ACTIVITY', worked_minutes: minutes, target_minutes: 0 }
		}
		const mixedMinimum = minimumGroups.size > 0 && (minimumGroups.size > 1 || includesPlay ||
			projects.some(slug => !minimumGroups.has(overrides.byProject.get(slug)?.name ?? '')))
		if (mixedMinimum || (incomplete && track !== 'play')) {
			return { status: 'ACTIVITY', worked_minutes: minutes, target_minutes: limit }
		}
		if (kinds.has('minimum')) return periodStatus(minutes * 60_000, limit * 60_000)
		if (defaultDays) return withPlayAllowance(minutes, limit, defaultDays, overrides.play_defaults)
		return { status: 'LIMIT', worked_minutes: minutes, target_minutes: limit }
	}
	let workTarget = 0
	if (track !== 'play') {
		for (let offset = 0; offset < days; offset += 1) {
			workTarget += targetMinutesFor(addDays(date, offset), overrides)
		}
	}
	if (track === 'work') return periodStatus(minutes * 60_000, workTarget * 60_000)
	return withPlayAllowance(minutes, workTarget, days, defaultPlayMinutes)
}

function availableDashboardLabelsForWeek(
	allIntervals: readonly AttributedInterval[],
	selection: DashboardSelection,
	nowMs: number,
): DashboardLabels {
	const today = localDateAt(nowMs, SERVICE_TIMEZONE)
	const date = selection.timeline_date === undefined ? today : parseCivilDate(selection.timeline_date)!
	const weekStart = addDays(date, -mondayOffset(date))
	const startMs = startOfZonedDay(weekStart, SERVICE_TIMEZONE)
	const endMs = Math.min(startOfZonedDay(addDays(weekStart, 7), SERVICE_TIMEZONE), nowMs)
	const intervals = clipAttributedIntervals(allIntervals, startMs, endMs)
	return {
		projects: [...new Set(intervals.map((interval) => interval.project))].sort(labelOrder),
		executors: [...new Set(intervals.map((interval) => interval.executor))].sort(labelOrder),
	}
}

function sessionHistory(events: readonly AttributedStoredWorkEvent[]) {
	// Keep future starts and full grace periods. Each request clips them to its own clock.
	return buildSessionIntervals(events, Infinity).map(({ startMs, endMs, start }) => ({
		startMs, endMs, slug: start.projectSlug, executor: start.executorLabel,
	}))
}

// Counting exclusions and grace periods do not affect presence.
// A later turn on the same linked thread and source supersedes a missing stop.
// Contributors have no thread links.
function presenceHistory(events: readonly AttributedStoredWorkEvent[]) {
	const turns = new Map<string, { sequence: number; startId: string; slug?: string; observed: number; stopped: boolean }>()
	for (const { start, end } of sessionPairs(events)) {
		const key = start.threadKey ? `${start.sourceInstance}:${start.threadKey}` : start.eventId
		if ((turns.get(key)?.sequence ?? -1) >= start.sourceSequence) continue
		const latest = end ?? start
		turns.set(key, { sequence: start.sourceSequence, startId: start.eventId, slug: start.projectSlug,
			observed: Math.min(latest.occurredAtMs, latest.receivedAtMs), stopped: !!end })
	}
	return [...turns.values()]
}

export function liveProjects(history: ReturnType<typeof presenceHistory>, store: DashboardReportStore,
	now: number, track: Track, rules?: ProjectRules): LiveProject[] {
	const projects = new Map<string, LiveProject>()
	for (const turn of history) {
		const { startId, stopped, slug } = turn
		const signal = stopped ? undefined : store.liveSignal?.(startId)
		const observed = signal?.observed_ms ?? turn.observed
		if (observed > now) continue
		const age = now - observed
		// A restart loses heartbeats. Require a full window of silence before inferring a stop.
		const silentSince = signal ? observed : Math.max(observed, store.liveHistorySince ?? observed)
		const state = stopped || now - silentSince >= LIVE_EXPIRY_MS ? 'stopped'
			: age >= LIVE_TTL_MS ? 'unconfirmed'
			: signal?.state ?? 'running'
		// A fresh unattributed turn could belong to either track. Do not change its accounting.
		const unknownTrack = !slug && (state === 'running' || state === 'awaiting-approval')
		if (!unknownTrack && track !== 'all' && track !== projectTrack(slug, rules)) continue
		const project = slug ?? 'Unassigned'
		const previous = projects.get(project)
		if (previous && (liveStates.indexOf(previous.state) < liveStates.indexOf(state) ||
			(previous.state === state && Date.parse(previous.observed_at) >= observed))) continue
		projects.set(project, { project, state, observed_at: new Date(observed).toISOString() })
	}
	return [...projects.values()].sort((a, b) => labelOrder(a.project, b.project))
}

export function todayProjectMinutes(history: DashboardSnapshot['intervals'], now: number, track: Track = 'all', rules?: ProjectRules) {
	const start = startOfZonedDay(localDateAt(now, SERVICE_TIMEZONE), SERVICE_TIMEZONE)
	const today = currentIntervals(clipAttributedIntervals(history, start, now), now, track, rules)
	const totals = breakdownByDay(today, [{ startMs: start, endMs: now }], i => i.project)
	return [...totals].map(([label, days]) => ({ label, minutes: days[0]!.minutes }))
}

function currentIntervals(
	intervals: ReturnType<typeof sessionHistory>,
	nowMs: number,
	track: Track,
	workProjects: ProjectRules | undefined,
): AttributedInterval[] {
	const result: AttributedInterval[] = []
	for (const { startMs, endMs, slug, executor } of intervals) {
		if (startMs >= nowMs) continue
		if (track !== 'all' && track !== projectTrack(slug, workProjects)) continue
		result.push({ startMs, endMs: Math.min(endMs, nowMs), project: slug ?? 'Unassigned', executor })
	}
	return result
}

function buildTimeline(
	intervals: readonly AttributedInterval[],
	selection: DashboardSelection,
	nowMs: number,
	targetOverrides: PeriodRules,
): Timeline {
	const today = localDateAt(nowMs, SERVICE_TIMEZONE)
	const date = selection.timeline_date === undefined ? today : parseCivilDate(selection.timeline_date)!
	const startMs = startOfZonedDay(date, SERVICE_TIMEZONE)
	const endMs = Math.min(startOfZonedDay(addDays(date, 1), SERVICE_TIMEZONE), nowMs)
	const selectedIntervals = intervals.filter((interval) => matchesSelection(interval, selection))
	const selected = clipAttributedIntervals(selectedIntervals, startMs, endMs)
	const weekStart = addDays(date, -mondayOffset(date))
	const weekStartMs = startOfZonedDay(weekStart, SERVICE_TIMEZONE)
	const weekEndMs = Math.min(startOfZonedDay(addDays(weekStart, 7), SERVICE_TIMEZONE), nowMs)
	const selectedWeek = clipAttributedIntervals(selectedIntervals, weekStartMs, weekEndMs)
	const minutes = totalMinutes(unionIntervals(selected))
	const weekMinutes = totalMinutes(unionIntervals(selectedWeek))
	const dayLanes = [
		...timelineLanes('project', selected, (interval) => interval.project),
		...timelineLanes('executor', selected, (interval) => interval.executor),
	]
	const track = selection.track ?? 'all'
	return {
		date: civilDateString(date),
		week: isoWeek(date),
		minutes,
		week_minutes: weekMinutes,
		day_period: trackPeriod(track, minutes, date, targetOverrides, 1, selection.projects),
		week_period: trackPeriod(track, weekMinutes, weekStart, targetOverrides, 7, selection.projects),
		intervals: concurrencyIntervals(selected),
		lanes: dayLanes,
	}
}

function clipAttributedIntervals<T extends Interval>(
	intervals: readonly T[],
	startMs: number,
	endMs: number,
): T[] {
	return intervals
		.filter((interval) => interval.endMs > startMs && interval.startMs < endMs)
		.map((interval) => ({
			...interval,
			startMs: Math.max(interval.startMs, startMs),
			endMs: Math.min(interval.endMs, endMs),
		}))
		.filter((interval) => interval.endMs > interval.startMs)
}
/**
 * One Gantt lane per label with selected activity today. Bars are unioned
 * within a lane, so a lane never overlaps itself and every visible overlap is
 * genuine cross-lane concurrency. Lanes are ordered by first activity.
 */
function timelineLanes(
	kind: TimelineLane['kind'],
	intervals: readonly AttributedInterval[],
	labelOf: (interval: AttributedInterval) => string,
): TimelineLane[] {
	const grouped = new Map<string, AttributedInterval[]>()
	for (const interval of intervals) {
		const label = labelOf(interval)
		const lane = grouped.get(label) ?? []
		lane.push(interval)
		grouped.set(label, lane)
	}
	return [...grouped]
		.map(([label, lane]) => {
			const union = unionIntervals(lane)
			return {
				kind,
				label,
				minutes: totalMinutes(union),
				startMs: union[0]!.startMs,
				intervals: union.map((interval) => ({
					start: new Date(interval.startMs).toISOString(),
					end: new Date(interval.endMs).toISOString(),
				})),
			}
		})
		.sort((left, right) => left.startMs - right.startMs || labelOrder(left.label, right.label))
		.map(({ startMs: _startMs, ...lane }) => lane)
}

function totalMinutes(union: readonly Interval[]): number {
	let total = 0
	for (const interval of union) total += interval.endMs - interval.startMs
	return Math.floor(total / 60_000)
}

function concurrencyIntervals(intervals: readonly Interval[]): ActivityInterval[] {
	const changes = new Map<number, number>()
	for (const interval of intervals) {
		changes.set(interval.startMs, (changes.get(interval.startMs) ?? 0) + 1)
		changes.set(interval.endMs, (changes.get(interval.endMs) ?? 0) - 1)
	}
	const boundaries = [...changes].sort(([left], [right]) => left - right)
	const result: ActivityInterval[] = []
	let concurrency = 0
	for (let index = 0; index < boundaries.length - 1; index += 1) {
		const [at, change] = boundaries[index]!
		concurrency += change
		const next = boundaries[index + 1]![0]
		if (concurrency <= 0 || next <= at) continue
		const previous = result.at(-1)
		if (previous?.concurrency === concurrency && previous.end === new Date(at).toISOString()) {
			previous.end = new Date(next).toISOString()
		} else {
			result.push({
				start: new Date(at).toISOString(),
				end: new Date(next).toISOString(),
				concurrency,
			})
		}
	}
	return result
}

function buildTrend(
	history: readonly AttributedInterval[],
	selection: DashboardSelection,
	nowMs: number,
	targetOverrides: PeriodRules,
	allTracks: readonly AttributedInterval[],
): Trend {
	const range = trendRange(selection, nowMs)
	// Weekly totals include the full first and last weeks, even for a partial date range.
	const firstMonday = addDays(range.start, -mondayOffset(range.start))
	const startMs = startOfZonedDay(firstMonday, SERVICE_TIMEZONE)
	const endMs = startOfZonedDay(addDays(range.end, 7 - mondayOffset(range.end)), SERVICE_TIMEZONE)
	const intervals = history.filter((interval) => interval.endMs > startMs && interval.startMs < endMs)
	const dates: CivilDate[] = []
	for (let date = range.start; civilDayNumber(date) <= civilDayNumber(range.end); date = addDays(date, 1)) {
		dates.push(date)
	}
	const days = dayBounds(dates)
	const series: TrendSeries[] = [
		trendSeries('overall', selection.track === 'work' ? 'Work activity' : selection.track === 'play' ? 'Play activity' : 'Overall working time', intervals, dates, days),
	]
	for (const project of selection.projects) {
		series.push(
			trendSeries(
				'project',
				project,
				intervals.filter(
					(interval) =>
						interval.project === project &&
						(selection.executors.length === 0 || selection.executors.includes(interval.executor)),
				),
				dates,
				days,
			),
		)
	}
	for (const executor of selection.executors) {
		series.push(
			trendSeries(
				'executor',
				executor,
				intervals.filter(
					(interval) =>
						interval.executor === executor &&
						(selection.projects.length === 0 || selection.projects.includes(interval.project)),
				),
				dates,
				days,
			),
		)
	}
	if (selection.projects.length > 0 && selection.executors.length > 0) {
		series.push(
			trendSeries(
				'combined',
				'Selected project and executor activity',
				intervals.filter((interval) => matchesSelection(interval, selection)),
				dates,
				days,
			),
		)
	}
	const weekStarts: CivilDate[] = []
	for (let date = firstMonday; civilDayNumber(date) <= civilDayNumber(range.end); date = addDays(date, 7)) {
		weekStarts.push(date)
	}
	const weekBounds = weekStarts.map((date) => ({
		startMs: startOfZonedDay(date, SERVICE_TIMEZONE),
		endMs: startOfZonedDay(addDays(date, 7), SERVICE_TIMEZONE),
	}))
	const union = unionIntervals(intervals)
	const weeks = dayStatistics(union, weekBounds)
	const weekDates = weekStarts.flatMap((date) => Array.from({ length: 7 }, (_, index) => addDays(date, index)))
	const weekDays = dayStatistics(union, dayBounds(weekDates))
	return {
		start_date: civilDateString(range.start),
		end_date: civilDateString(range.end),
		series,
		days: buildDayDetails(intervals, dates, days, targetOverrides, allTracks.filter(s => s.endMs > startMs && s.startMs < endMs), selection.track),
		weeks: weekStarts.map((date, index) => {
			let cumulativeMs = 0
			return {
				start_date: civilDateString(date),
				end_date: civilDateString(addDays(date, 6)),
				period: trackPeriod(selection.track ?? 'all', weeks[index]!.minutes, date, targetOverrides, 7),
				days: weekDates.slice(index * 7, index * 7 + 7).map((day, offset) => {
					const statistics = weekDays[index * 7 + offset]!
					cumulativeMs += statistics.milliseconds
					return {
						date: civilDateString(day),
						period: trackPeriod(selection.track ?? 'all', statistics.minutes, day, targetOverrides),
						cumulative_minutes: Math.floor(cumulativeMs / 60_000),
					}
				}),
			}
		}),
	}
}

/** Zoned midnight-to-midnight bounds, resolved once per date and shared by every series. */
function dayBounds(dates: readonly CivilDate[]): Interval[] {
	const last = dates.at(-1)
	if (last === undefined) return []
	const starts = dates.map((date) => startOfZonedDay(date, SERVICE_TIMEZONE))
	starts.push(startOfZonedDay(addDays(last, 1), SERVICE_TIMEZONE))
	return dates.map((_date, index) => ({ startMs: starts[index]!, endMs: starts[index + 1]! }))
}

function trendSeries(
	kind: TrendSeries['kind'],
	label: string,
	intervals: readonly Interval[],
	dates: readonly CivilDate[],
	days: readonly Interval[],
): TrendSeries {
	const stats = dayStatistics(unionIntervals(intervals), days)
	return {
		kind,
		label,
		points: dates.map((date, index) => ({
			date: civilDateString(date),
			minutes: stats[index]!.minutes,
		})),
	}
}

/**
 * Unioned detail for the selected track. Project and executor filters do not
 * change these values or the track summary.
 */
function buildDayDetails(
	intervals: readonly AttributedInterval[],
	dates: readonly CivilDate[],
	days: readonly Interval[],
	targetOverrides: PeriodRules,
	allTracks: readonly AttributedInterval[],
	track: Track = 'all',
): DayDetail[] {
	const overall = dayStatistics(unionIntervals(intervals), days)
	const projects = breakdownByDay(intervals, days, (interval) => interval.project)
	const executors = breakdownByDay(intervals, days, (interval) => interval.executor)
	const allocation = targetOverrides && 'groups' in targetOverrides
		? allocateDays(allTracks, days, dates.map(civilDateString), targetOverrides, track) : undefined
	return dates.map((date, index) => {
		const statistics = overall[index]!
		return {
			allocation: allocation?.[index],
			...(targetOverrides && 'groups' in targetOverrides && targetOverrides.outside.get(civilDateString(date))?.has('Unassigned') && { missing_project: true }),
			date: civilDateString(date),
			period: trackPeriod(track, statistics.minutes, date, targetOverrides),
			interval_count: statistics.count,
			first_activity_at: statistics.firstMs === null ? null : new Date(statistics.firstMs).toISOString(),
			last_activity_at: statistics.lastMs === null ? null : new Date(statistics.lastMs).toISOString(),
			projects: breakdownAt(projects, index),
			executors: breakdownAt(executors, index),
		}
	})
}

function breakdownByDay(
	intervals: readonly AttributedInterval[],
	days: readonly Interval[],
	labelOf: (interval: AttributedInterval) => string,
): Map<string, DayStatistics[]> {
	const grouped = new Map<string, AttributedInterval[]>()
	for (const interval of intervals) {
		const label = labelOf(interval)
		const group = grouped.get(label) ?? []
		group.push(interval)
		grouped.set(label, group)
	}
	return new Map(
		[...grouped].map(([label, group]) => [label, dayStatistics(unionIntervals(group), days)]),
	)
}

function breakdownAt(statistics: Map<string, DayStatistics[]>, index: number): DayBreakdown[] {
	return [...statistics]
		.map(([label, days]) => ({ label, minutes: days[index]!.minutes }))
		.filter((entry) => entry.minutes > 0)
		.sort((left, right) => right.minutes - left.minutes || labelOrder(left.label, right.label))
}

type DayStatistics = {
	minutes: number
	milliseconds: number
	count: number
	firstMs: number | null
	lastMs: number | null
}

/**
 * Single forward walk over sorted unioned intervals and ascending day bounds,
 * so a 366-day range costs one pass per series rather than one pass per day.
 */
function dayStatistics(union: readonly Interval[], days: readonly Interval[]): DayStatistics[] {
	const statistics: DayStatistics[] = []
	let cursor = 0
	for (const day of days) {
		while (cursor < union.length && union[cursor]!.endMs <= day.startMs) cursor += 1
		let scan = cursor
		let overlapMs = 0
		let count = 0
		let firstMs: number | null = null
		let lastMs: number | null = null
		while (scan < union.length && union[scan]!.startMs < day.endMs) {
			const start = Math.max(union[scan]!.startMs, day.startMs)
			const end = Math.min(union[scan]!.endMs, day.endMs)
			overlapMs += end - start
			count += 1
			if (firstMs === null) firstMs = start
			lastMs = end
			scan += 1
		}
		statistics.push({ minutes: Math.floor(overlapMs / 60_000), milliseconds: overlapMs, count, firstMs, lastMs })
	}
	return statistics
}

function trendRange(
	selection: DashboardSelection,
	nowMs: number,
): { start: CivilDate; end: CivilDate } {
	if (selection.range.preset === 'custom') {
		return {
			start: parseCivilDate(selection.range.start_date)!,
			end: parseCivilDate(selection.range.end_date)!,
		}
	}
	const end = localDateAt(nowMs, SERVICE_TIMEZONE)
	return { start: addDays(end, -(selection.range.preset - 1)), end }
}

function buildExecutors(
	events: readonly AttributedStoredWorkEvent[],
	credentials: ReturnType<DashboardReportStore['listBearerMetadata']>,
): ExecutorSummary[] {
	const latest = new Map<string, { activity: number; sync: number }>()
	for (const event of events) {
		const previous = latest.get(event.executorLabel)
		latest.set(event.executorLabel, {
			activity: Math.max(previous?.activity ?? -Infinity, event.occurredAtMs),
			sync: Math.max(previous?.sync ?? -Infinity, event.receivedAtMs),
		})
	}
	const labels = new Set(latest.keys())
	for (const credential of credentials) {
		labels.add(credential.executorLabel ?? 'unassigned-executor')
	}
	return [...labels].sort(labelOrder).map((label) => {
		const times = latest.get(label)
		const matchingCredentials = credentials.filter(
			(credential) => (credential.executorLabel ?? 'unassigned-executor') === label,
		)
		return {
			label,
			last_activity_at: times ? new Date(times.activity).toISOString() : null,
			last_synchronized_at: times ? new Date(times.sync).toISOString() : null,
			credential_state:
				label === 'amp-orb' || label === CLAIMED_TURNS_LABEL
					? 'not-applicable'
					: matchingCredentials.some((credential) => credential.revokedAt === null)
						? 'active'
						: 'revoked',
		}
	})
}

function matchesSelection(interval: AttributedInterval, selection: DashboardSelection): boolean {
	return (
		(selection.projects.length === 0 || selection.projects.includes(interval.project)) &&
		(selection.executors.length === 0 || selection.executors.includes(interval.executor))
	)
}

function parseSelectionValues(value: unknown, allowed: ReadonlySet<string>): string[] | undefined {
	if (!Array.isArray(value) || value.length > maxFilterValues || value.some((item) => typeof item !== 'string')) {
		return undefined
	}
	const values = value as string[]
	if (new Set(values).size !== values.length || values.some((item) => !allowed.has(item))) {
		return undefined
	}
	return [...values]
}

function parseCivilDate(value: string): CivilDate | undefined {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
	if (!match) return undefined
	const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }
	return civilDateString(date) === value ? date : undefined
}

function civilDateString(date: CivilDate): string {
	const normalized = new Date(Date.UTC(date.year, date.month - 1, date.day))
	return [
		String(normalized.getUTCFullYear()).padStart(4, '0'),
		String(normalized.getUTCMonth() + 1).padStart(2, '0'),
		String(normalized.getUTCDate()).padStart(2, '0'),
	].join('-')
}

function civilDayNumber(date: CivilDate): number {
	return Date.UTC(date.year, date.month - 1, date.day) / 86_400_000
}

function mondayOffset(date: CivilDate): number {
	return (new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay() + 6) % 7
}

/** ISO week-year and Monday-based week number for a civil date. */
function isoWeek(date: CivilDate): string {
	const thursday = addDays(date, 3 - mondayOffset(date))
	const firstThursday = addDays({ year: thursday.year, month: 1, day: 4 }, 3 - mondayOffset({
		year: thursday.year,
		month: 1,
		day: 4,
	}))
	const week = 1 + Math.round((civilDayNumber(thursday) - civilDayNumber(firstThursday)) / 7)
	return `${String(thursday.year).padStart(4, '0')}-W${String(week).padStart(2, '0')}`
}

function buildPanel<T>(message: string, build: () => T): Panel<T> {
	try {
		return { state: 'ready', data: build() }
	} catch {
		return { state: 'unavailable', message }
	}
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
	const keys = Object.keys(value).sort()
	const expectedKeys = [...expected].sort()
	return keys.length === expectedKeys.length && keys.every((key, index) => key === expectedKeys[index])
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function labelOrder(left: string, right: string): number {
	return left.localeCompare(right, 'en')
}
