import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { configuredWorkProjects, isCanonicalProjectSlug } from './config.ts'
import { groupColors, type GroupColor } from './group-colors.ts'
import { parseTargetOverrideDate } from './protocol.ts'

export type ProjectGroup = {
	name: string
	color?: GroupColor
	track: 'work' | 'play'
	projects: string[]
	archived?: boolean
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

function validMinutes(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1440
}

export function validPlayDefaults(value: unknown): value is PlayDefaults {
	return !!value && typeof value === 'object' && 'soft' in value && 'upper' in value &&
		validMinutes(value.soft) && value.soft > 0 && validMinutes(value.upper) && value.upper >= value.soft
}

export function parseGroups(input: unknown): ProjectGroups {
	if (!Array.isArray(input)) throw new Error('groups.json must contain an array')
	const names = new Set<string>()
	const byProject = new Map<string, ProjectGroup>()
	for (const [index, group] of input.entries()) {
		const location = `Group ${index + 1}`
		if (!group || typeof group !== 'object' ||
			Object.keys(group).some(key => !['name', 'color', 'track', 'projects', 'archived', 'limit', 'minutes', 'dates'].includes(key)) ||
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
		if (group.limit === undefined && group.minutes === undefined && group.dates === undefined) continue
		if ((group.limit !== 'hard' && group.limit !== 'soft') ||
			!Array.isArray(group.minutes) || group.minutes.length !== 7 || !group.minutes.every(validMinutes)) {
			throw new Error(`${location}: specify hard or soft and seven daily limits in minutes`)
		}
		if (group.dates !== undefined && (!group.dates || typeof group.dates !== 'object' || Array.isArray(group.dates) ||
			Object.entries(group.dates).some(([date, value]) => !parseTargetOverrideDate(date) || !validMinutes(value)))) {
			throw new Error(`${location}: expected dates with valid daily limits`)
		}
	}
	return { groups: input, byProject, play_defaults: defaultPlayMinutes }
}

export function projectTrack(slug: string | undefined | null, rules?: ProjectRules): 'work' | 'play' | 'archived' {
	if (!slug || !rules) return 'play'
	if (!('byProject' in rules)) return rules.has(slug) ? 'work' : 'play'
	const group = rules.byProject.get(slug)
	return group?.archived ? 'archived' : group?.track ?? 'play'
}
