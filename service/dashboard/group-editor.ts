import { defaultGroupColor, groupColors } from '../group-colors.ts'
import type { ProjectGroups } from '../groups.ts'
import { escapeHtml } from './render.ts'

const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

export function groupChange(form: URLSearchParams, settings: ProjectGroups, overrides: ReadonlyMap<string, number>) {
	const revision = Number(form.get('revision'))
	if (form.get('index') === 'play-defaults') {
		return { revision, play_defaults: { soft: Number(form.get('soft')), upper: Number(form.get('upper')) } }
	}
	const limit = form.get('limit')
	const dates: Record<string, number> = Object.create(null)
	if (limit) {
		for (const line of (form.get('dates') ?? '').split('\n')) {
			if (!line.trim()) continue
			const [date, minutes, extra] = line.trim().split(/\s+/)
			if (!date || !minutes || extra || date in dates || !/^\d+$/.test(minutes)) return undefined
			dates[date] = Number(minutes)
		}
	}
	const index = Number(form.get('index') || NaN)
	const previous = settings.groups[index]
	const start = form.get('start')
	const end = form.get('end') || undefined
	const minutes = days.map(day => Number(form.get(day) || NaN))
	const periods = [...(previous?.periods ?? [])]
	if (start) {
		const position = Number(form.get('period') ?? periods.length)
		if (!Number.isInteger(position) || position < 0 || position > periods.length) return undefined
		const last = periods.at(-1)
		if (position === periods.length && last && !last.end && start > last.start && Number.isFinite(Date.parse(start))) {
			periods[position - 1] = { ...last, end: new Date(Date.parse(start) - 86400000).toISOString().slice(0, 10) }
		}
		const upper = limit === 'range' ? days.map(d => Number(form.get(`upper-${d}`) || NaN)) : undefined
		const exceptions = form.has('import') ? { ...Object.fromEntries(overrides), ...dates } : dates
		periods[position] = { start, end, limit: limit as typeof periods[number]['limit'], minutes, upper, dates: exceptions }
	} else if (end || periods.length || limit === 'minimum' || limit === 'range' || form.has('import')) return undefined
	return {
		index, revision,
		group: {
			name: form.get('name')?.trim(), track: form.get('track'),
			...(!start && { archived: previous?.archived ?? false }),
			...(form.has('color') && { color: form.get('color') }),
			projects: form.get('projects')?.split(/[,\s]+/).filter(Boolean),
			...(start ? { periods } : limit !== '' && { limit, minutes, dates }),
		},
	}
}

export function renderGroupEditor(settings: ProjectGroups & { revision: number }, url: URL, draft?: URLSearchParams, error?: string) {
	const { groups, revision } = settings
	const selected = draft?.get('index') ?? url.searchParams.get('index')
	const play = selected === 'play-defaults'
	const requested = Number(selected ?? groups.findIndex(g => !g.archived))
	const index = groups[requested] ? requested : groups.length
	const group = groups[index]
	const field = (key: string, fallback = '') => escapeHtml(draft?.get(key) ?? fallback)
	const track = field('track', group?.track)
	const color = field('color', group?.color ?? defaultGroupColor(index))
	const periods = group?.periods ?? []
	const position = Number(draft?.get('period') ?? url.searchParams.get('period') ?? Math.max(0, periods.length - 1))
	const period = periods[position]
	const schedule = period ?? periods.at(-1) ?? group
	const limit = field('limit', schedule?.limit)
	const archived = draft ? draft.has('archived') : group?.archived
	const links = [...groups, undefined].map((g, i) => `<a href="/app/groups?index=${i}"${!play && index === i ? ' aria-current="page"' : ''}>${g ? escapeHtml(g.name) + (g.archived ? ' · Archived' : '') : '+ New group'}</a>`).join('')
	const custom = groups.some(g => !g.archived && g.track === 'play' && g.limit)
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Project groups · Cukup</title><link rel="stylesheet" href="/assets/dashboard.css"></head>
	<body><main class="group-editor"><a href="/app">← Overview</a><h1>Project groups</h1>
	<nav class="app-navigation" aria-label="Groups">${links}<a href="/app/groups?index=play-defaults"${play ? ' aria-current="page"' : ''}>Play defaults</a></nav>
	<section><h2 id="edit-title">${play ? 'Daily Play limits' : group ? `Edit ${escapeHtml(group.name)}` : 'New group'}</h2>
	${error ? `<p role="alert" class="panel-notice unavailable">${escapeHtml(error)} <a href="/app/groups?index=${play ? 'play-defaults' : index}">Reload settings</a></p>` : url.searchParams.has('saved') ? `<p role="status" class="panel-notice">${play ? 'Play defaults' : 'Group'} saved.</p>` : ''}
	<form method="post" action="/app/groups" aria-labelledby="edit-title">
	<input type="hidden" name="revision" value="${field('revision', String(revision))}"><input type="hidden" name="index" value="${play ? 'play-defaults' : index}">
	${play ? `<p class="guidance">${custom ? 'Active Play group limits override these defaults. Cukup will use them again when no active Play group has a limit.' : 'Play and All use these defaults every day, including weekends. Weekly limits are seven times the daily limits.'}</p>
	<div class="group-fields">${(['soft', 'upper'] as const).map(key => `<label for="${key}">${key === 'soft' ? 'Soft' : 'Upper'} limit (minutes, required)<input type="number" id="${key}" name="${key}" min="1" max="1440" required value="${field(key, String(settings.play_defaults[key]))}"></label>`).join('')}</div>
	<p class="guidance">Use the same value for both limits to remove the tolerance period. Cukup keeps counting after the upper limit.</p>
	<button class="button" type="submit">Save Play defaults</button>` : `
	<div class="group-fields"><label>Name<input name="name" required maxlength="80" value="${field('name', group?.name)}"></label>
	<label>Track<select name="track" required><option value="">Choose a track</option><option value="work"${track === 'work' ? ' selected' : ''}>Work</option><option value="play"${track === 'play' ? ' selected' : ''}>Play</option></select></label></div>
	<fieldset class="group-colors"><legend>Group color</legend>
	${groupColors.map(choice => `<label class="color-${choice}"><input type="radio" name="color" value="${choice}" required${choice === color ? ' checked' : ''}><span class="group-dot" aria-hidden="true"></span>${choice}</label>`).join('')}
	</fieldset>
	<label>Project slugs, separated by commas<input name="projects" value="${field('projects', group?.projects.join(', '))}"></label>
	<p class="guidance">Each project can belong to only one group, including archived groups. Changes apply to all dates. Unlisted projects count as Play.</p>
	<h3>Commitment dates</h3>
	${periods.length ? `<nav class="app-navigation">${[...periods, undefined].map((p,i) => `<a href="/app/groups?index=${index}&period=${i}"${position === i ? ' aria-current="page"' : ''}>${p ? `${p.start} to ${p.end ?? 'present'}` : '+ New period'}</a>`).join('')}</nav>` : ''}
	<input type="hidden" name="period" value="${position}">
	<div class="group-fields"><label>First day<input type="date" name="start" ${periods.length || !group ? 'required' : ''} value="${field('start', period?.start)}"></label><label>Last day (inclusive)<input type="date" name="end" value="${field('end', period?.end)}"></label></div>
	<p class="guidance">Leave the last day blank for ongoing work. A new period ends the previous open schedule the day before it starts. Edit an existing period only to correct its history.</p>
	<label>Daily policy<select name="limit"><option value="">No limit (undated only)</option><option value="minimum"${limit === 'minimum' ? ' selected' : ''}>Minimum target</option><option value="range"${limit === 'range' ? ' selected' : ''}>Target range</option><option value="hard"${limit === 'hard' ? ' selected' : ''}>Hard · firm warning</option><option value="soft"${limit === 'soft' ? ' selected' : ''}>Soft · gentle reminder</option></select></label>
	<p class="guidance">Enter minutes for all seven days. Use 0 for a rest day.</p>
	<div class="group-fields">${days.map((day, i) => `<label>${day}<input type="number" min="0" max="1440" name="${day}" value="${field(day, schedule?.minutes?.[i]?.toString())}"></label>`).join('')}</div>
	<details${limit === 'range' ? ' open' : ''}><summary>Maximum minutes for a target range</summary><div class="group-fields">${days.map((day, i) => `<label>${day}<input type="number" min="0" max="1440" name="upper-${day}" value="${field(`upper-${day}`, (period ?? periods.at(-1))?.upper?.[i]?.toString())}"></label>`).join('')}</div></details>
	<label>Exceptions in Jakarta time, one date and minute count per line<textarea name="dates" rows="2" placeholder="YYYY-MM-DD 0">${field('dates', Object.entries(schedule?.dates ?? {}).map(pair => pair.join(' ')).join('\n'))}</textarea></label>
	${!periods.length && group?.track === 'work' ? '<label><input type="checkbox" name="import"> Copy the original Work days off and half-days into this period. Entered exceptions take priority.</label>' : ''}
	${archived && !periods.length ? '<input type="hidden" name="archived"><p class="guidance">This group is archived. Set both dates to include it in past comparisons.</p>' : ''}
	${period || group?.dates || periods.length ? '<label><input type="checkbox" name="correctSchedule"> I intend to correct this existing schedule or its exceptions. This changes past comparisons.</label>' : ''}
	<button class="button" type="submit">Save group</button>`}</form></section></main><script type="module" src="/assets/dashboard.js"></script></body></html>`
}
