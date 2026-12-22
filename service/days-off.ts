import { policyOn, scheduleOn, validMinutes, type ProjectGroup } from './groups.ts'
import { parseTargetOverrideDate } from './protocol.ts'

function target(policy: NonNullable<ReturnType<typeof policyOn>>) {
	const { limit, minutes, upper } = policy
	return `${limit} ${minutes}${upper === undefined ? '' : `–${upper}`} min`
}

function* expand(changes: unknown) {
	if (!Array.isArray(changes) || !changes.length) throw new Error('Supply at least one change.')
	const seen = new Set<string>()
	for (const change of changes) {
		if (!change || typeof change !== 'object' || Object.keys(change).some(k => !['date', 'end', 'action', 'minutes'].includes(k))) {
			throw new Error('Use only date, optional end, action and custom minutes.')
		}
		const { date, end = date, action, minutes } = change
		if (typeof date !== 'string' || !parseTargetOverrideDate(date) || typeof end !== 'string' || !parseTargetOverrideDate(end) || end < date) {
			throw new Error('Use real YYYY-MM-DD dates in Asia/Jakarta. The end cannot precede the start.')
		}
		if (!['full_day_off', 'half_day', 'custom', 'clear'].includes(action) ||
			(action === 'custom' ? !validMinutes(minutes) : minutes !== undefined)) {
			throw new Error(`${date}: supply 0 to 1440 whole minutes for custom only. Choose full_day_off, half_day, custom or clear.`)
		}
		// UTC midnight is a calendar counter, independent of the host time zone.
		for (let day = Date.parse(date); day <= Date.parse(end); day += 86_400_000) {
			const key = new Date(day).toISOString().slice(0, 10)
			if (seen.has(key)) throw new Error(`Overlapping changes on ${key}. Supply each date once.`)
			if (seen.size >= 366) throw new Error('Supply at most 366 calendar days per request.')
			seen.add(key)
			yield { date: key, action, minutes }
		}
	}
}

/** Edit only the disposable settings snapshot. The store saves it after all dates pass. */
export function planDaysOff(group: ProjectGroup, changes: unknown, today: string) {
	const lines = [`${group.name} (${group.track}) · Asia/Jakarta`]
	if (changes === undefined) {
		const dates = (group.periods ?? [group]).flatMap(schedule => Object.keys(schedule.dates ?? {})
			.filter(date => date >= today && scheduleOn(group, date) === schedule && policyOn(group, date)))
		for (const date of dates.sort()) lines.push(`${date}: ${target(policyOn(group, date, true)!)} → ${target(policyOn(group, date)!)}`)
		if (!dates.length) lines.push('No upcoming exceptions.')
		return { message: lines.join('\n'), changed: false }
	}
	let changed = false
	let past = false
	for (const { date, action, minutes } of expand(changes)) {
		const schedule = scheduleOn(group, date)
		const before = policyOn(group, date)
		const regular = policyOn(group, date, true)
		if (!schedule || !before || !regular) throw new Error(`${group.name}: no active schedule on ${date}.`)
		if (date < today) past = true
		const old = schedule.dates?.[date]
		let note = action
		if (action === 'clear') {
			if (old !== undefined) {
				delete schedule.dates![date]
				changed = true
			} else note = 'no exception to clear'
		} else if (regular.state === 'Rest day' && !old) {
			note = 'rest day, unchanged'
		} else {
			if (action === 'half_day' && regular.state === 'Rest day') {
				throw new Error(`${date}: the regular target is zero. Specify custom minutes for the ${old}-minute exception.`)
			}
			if (action === 'half_day' && (regular.minutes % 2 || (regular.upper !== undefined && regular.upper !== regular.minutes))) {
				throw new Error(`${date}: ${target(regular)} has no single whole-minute half. Specify custom minutes.`)
			}
			const next = action === 'full_day_off' ? 0 : action === 'half_day' ? regular.minutes / 2 : minutes
			if (old !== next) {
				if (old !== undefined) note += ', replaces existing exception'
				schedule.dates ??= {}
				schedule.dates[date] = next
				changed = true
			} else note = 'exception unchanged'
		}
		lines.push(`${date}: ${target(before)} → ${target(policyOn(group, date)!)} (${note})`)
	}
	if (past) lines.splice(1, 0, 'Warning: past dates can change historical comparisons.')
	lines.push('Recorded Working Time stays the same.')
	return { message: lines.join('\n'), changed }
}
