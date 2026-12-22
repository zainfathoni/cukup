import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { dirname, join } from 'node:path'
import { configuredWorkProjects, isCanonicalProjectSlug, SERVICE_TIMEZONE } from './config.ts'
import { groupColors, type GroupColor } from './group-colors.ts'
import { parseTargetOverrideDate } from './protocol.ts'

export type Commitment = {
	start: string
	end?: string
	limit: 'hard' | 'soft' | 'minimum' | 'range'
	minutes: number[]
	upper?: number[]
	dates?: Record<string, number>
}

export function scheduleOn(group: ProjectGroup, date: string) {
	return group.periods ? group.periods.find(p => p.start <= date && (!p.end || p.end >= date))
		: group.archived ? undefined : group
}

export function policyOn(group: ProjectGroup, date: string, regular = false) {
	const schedule = scheduleOn(group, date)
	if (!schedule?.minutes || !schedule.limit) return undefined
	// Older previews allowed Play targets. Keep the stored policy for correction, but never apply it.
	if (group.track === 'play' && (schedule.limit === 'minimum' || schedule.limit === 'range')) return undefined
	const weekday = (new Date(`${date}T00:00Z`).getUTCDay() + 6) % 7
	const exception = regular ? undefined : schedule.dates?.[date]
	const minutes = exception ?? schedule.minutes[weekday]!
	const upper = 'upper' in schedule && schedule.upper ? exception ?? schedule.upper[weekday] : undefined
	return { limit: schedule.limit, minutes, upper,
		state: minutes || upper ? 'Scheduled' : exception === 0 ? 'Day off' : 'Rest day' }
}

export type ProjectGroup = {
	name: string
	color?: GroupColor
	track: 'work' | 'play'
	projects: string[]
	archived?: boolean
	periods?: Commitment[]
	limit?: 'hard' | 'soft'
	/** Monday through Sunday, in minutes. Zero means off. */
	minutes?: number[]
	dates?: Record<string, number>
}

export type PlayDefaults = { soft: number; upper: number }
export const defaultPlayMinutes: PlayDefaults = { soft: 180, upper: 240 }
export type ProjectGroups = { groups: ProjectGroup[]; byProject: Map<string, ProjectGroup>; play_defaults: PlayDefaults }
export type ProjectRules = ReadonlySet<string> | ProjectGroups

export function configuredProjectRules(databasePath: string, seed?: string): ProjectRules {
	const file = seed ?? join(dirname(databasePath), 'groups.json')
	let contents: string
	try {
		contents = readFileSync(file, 'utf8')
	} catch (error) {
		if (!seed && (error as NodeJS.ErrnoException).code === 'ENOENT') return configuredWorkProjects()
		throw error
	}
	const rules = parseGroups(JSON.parse(contents))
	if (seed && !rules.groups.length) throw new Error('Missing initial groups')
	return rules
}

export function validMinutes(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440
}

export function validPlayDefaults(value: unknown): value is PlayDefaults {
	return !!value && typeof value === 'object' && 'soft' in value && 'upper' in value &&
		validMinutes(value.soft) && value.soft > 0 && validMinutes(value.upper) && value.upper >= value.soft
}

export const jakartaDate = new Intl.DateTimeFormat('sv-SE', { timeZone: SERVICE_TIMEZONE })

export function parseGroups(input: unknown, today = jakartaDate.format(Date.now()), saved?: 'load' | readonly ProjectGroup[]): ProjectGroups {
	if (!Array.isArray(input)) throw new Error('groups.json must contain an array')
	const names = new Set<string>()
	const byProject = new Map<string, ProjectGroup>()
	for (const [index, group] of input.entries()) {
		const location = `Group ${index + 1}`
		if (!group || typeof group !== 'object' ||
			Object.keys(group).some(key => !['name', 'color', 'track', 'projects', 'archived', 'limit', 'minutes', 'dates', 'periods'].includes(key)) ||
			typeof group.name !== 'string' || !group.name.trim() || group.name.length > 80 || /[\x00-\x1f]/.test(group.name) || group.name !== group.name.trim() || names.has(group.name) ||
			(group.track !== 'work' && group.track !== 'play') ||
			(group.archived !== undefined && typeof group.archived !== 'boolean') ||
			!Array.isArray(group.projects)) {
			throw new Error(`${location}: expected a unique name, track and projects`)
		}
		names.add(group.name)
		if (group.color !== undefined && !groupColors.includes(group.color)) {
			throw new Error(`${location}: choose a color from the palette.`)
		}
		for (const slug of group.projects) {
			if (typeof slug !== 'string' || !isCanonicalProjectSlug(slug)) {
				throw new Error(`${location}: enter a valid project slug.`)
			}
			const owner = byProject.get(slug)
			if (owner) {
				if (owner === group) throw new Error(`List “${slug}” only once in ${group.name}.`)
				throw new Error(`Use “${slug}” only once. It appears in both ${owner.name} and ${group.name}.`)
			}
			byProject.set(slug, group)
		}
		if (group.periods !== undefined) {
			if (group.limit !== undefined || group.minutes !== undefined || group.dates !== undefined) {
				throw new Error(`${location}: put limits and exceptions inside the dated periods.`)
			}
			if (!Array.isArray(group.periods) || !group.periods.length) throw new Error(`${location}: enter a commitment.`)
			let last = ''
			for (const p of group.periods) {
				if (!p || Object.keys(p).some(key => !['start', 'end', 'limit', 'minutes', 'upper', 'dates'].includes(key)) ||
					typeof p.start !== 'string' || !parseTargetOverrideDate(p.start) || p.start <= last ||
					(p.end !== undefined && (typeof p.end !== 'string' || !parseTargetOverrideDate(p.end) || p.end < p.start))) {
					throw new Error(`${location}: enter ordered, non-overlapping dates.`)
				}
				last = p.end ?? '9999-12-31'
				if (saved !== 'load' && group.track === 'play' && (p.limit === 'minimum' || p.limit === 'range')) {
					const original = saved?.[index]
					if (original?.track !== 'play' || !original.periods?.some(old => isDeepStrictEqual(old, p))) {
						throw new Error(`${location}: Play is optional. Choose a soft or hard limit.`)
					}
				}
				if (!['minimum', 'range', 'hard', 'soft'].includes(p.limit) || !Array.isArray(p.minutes) || p.minutes.length !== 7 || !p.minutes.every(validMinutes) ||
					(p.limit === 'range' ? !Array.isArray(p.upper) || p.upper.length !== 7 || !p.upper.every((n: number, i: number) => validMinutes(n) && n >= p.minutes[i]) : p.upper !== undefined)) {
					throw new Error(`${location}: check the policy and seven daily values. Each maximum must cover its minimum.`)
				}
				validateDates(p.dates, location)
			}
			// Persist on save and refresh on load if the last day passed without an edit.
			group.archived = last < today
		}
		if (group.limit === undefined && group.minutes === undefined && group.dates === undefined) continue
		if ((group.limit !== 'hard' && group.limit !== 'soft') ||
			!Array.isArray(group.minutes) || group.minutes.length !== 7 || !group.minutes.every(validMinutes)) {
			throw new Error(`${location}: specify hard or soft and seven daily limits in minutes`)
		}
		validateDates(group.dates, location)
	}
	return { groups: input, byProject, play_defaults: defaultPlayMinutes }
}

function validateDates(dates: unknown, location: string) {
	if (dates !== undefined && (!dates || typeof dates !== 'object' || Array.isArray(dates) ||
		Object.entries(dates).some(([date, value]) => !parseTargetOverrideDate(date) || !validMinutes(value)))) {
		throw new Error(`${location}: expected dates with valid daily limits`)
	}
}

export function projectTrack(slug: string | undefined | null, rules?: ProjectRules): 'work' | 'play' | 'archived' {
	if (!slug || !rules) return 'play'
	if (!('byProject' in rules)) return rules.has(slug) ? 'work' : 'play'
	const group = rules.byProject.get(slug)
	return group?.archived && !group.periods ? 'archived' : group?.track ?? 'play'
}
