import type { Interval } from '../aggregation.ts'
import { defaultGroupColor } from '../group-colors.ts'
import { policyOn, projectTrack, type ProjectGroups } from '../groups.ts'
import type { Track } from './report.ts'

/** Split each slice of wall time between groups, then between distinct projects within each group. */
export function allocateDays(intervals: readonly (Interval & { project: string })[], days: readonly Interval[],
	dates: string[], rules: ProjectGroups, track: Track) {
	const groups = rules.groups.filter(g => track === 'all' || g.track === track && (!g.archived || g.periods))
	const boundaries = intervals.flatMap(({ startMs, endMs, project }) => [
		{ time: startMs, project, delta: 1 }, { time: endMs, project, delta: -1 },
	]).sort((a, b) => a.time - b.time)
	const active = new Map<string, number>()
	let cursor = 0
	return days.map(({ startMs, endMs }, i) => {
		const rows = [...groups, undefined].map(group => ({
			name: group?.name, color: group ? group.color ?? defaultGroupColor(rules.groups.indexOf(group)) : undefined,
			policy: group && policyOn(group, dates[i]!), ms: 0, share: 0, projectOverlap: 0,
			sharedShare: 0,
			projects: Object.create(null) as Record<string, number>,
		}))
		let time = startMs
		while (time < endMs) {
			while (cursor < boundaries.length && boundaries[cursor]!.time <= time) {
				const { project, delta } = boundaries[cursor++]!
				const count = (active.get(project) ?? 0) + delta
				if (count) active.set(project, count)
				else active.delete(project)
			}
			const next = Math.min(endMs, boundaries[cursor]?.time ?? Infinity)
			const lanes = new Map<number, string[]>()
			// The all-groups chart marks overlap even if another track is hidden.
			const activeGroups = new Set([...active.keys()].map(project => rules.byProject.get(project)))
			for (const project of active.keys()) {
				if (track !== 'all' && projectTrack(project, rules) !== track) continue
				const group = rules.byProject.get(project)
				const index = group ? groups.indexOf(group) : groups.length
				if (!lanes.has(index)) lanes.set(index, [])
				lanes.get(index)!.push(project)
			}
			for (const [index, projects] of lanes) {
				const row = rows[index]!
				row.ms += next - time
				const shared = activeGroups.size > 1 ? next - time : 0
				row.sharedShare += shared / lanes.size
				row.share += (next - time) / lanes.size
				if (projects.length > 1) row.projectOverlap += next - time
				for (const project of projects) {
					// Keep even a fully overlapping project in the Activity drill-down.
					row.projects[project] = (row.projects[project] ?? 0) + (projects.length === 1 ? next - time : 0)
				}
			}
			time = next
		}
		return rows.filter(row => row.name !== undefined || row.ms > 0)
	})
}
