import { createHmac } from 'node:crypto'
import type { DashboardLabels } from './report-builder.ts'
import type { DashboardReport, DashboardSelection } from './report.ts'

/** Stable across label additions. The browser receives references, never the key. */
export function filterLinks(key: Uint8Array | string) {
	const linkKey = createHmac('sha256', key).update('cukup/dashboard/filter-links/v1').digest()
	const reference = (kind: 'project' | 'executor', label: string) => createHmac('sha256', linkKey)
		.update(`${kind}:${label}`).digest('base64url').slice(0, 22)
	return linksFrom(reference)
}

/** Browser-safe. The static demo passes references that its build computed. */
export function linksFrom(reference: (kind: 'project' | 'executor', label: string) => string) {
	return {
		reference,
		resolve(url: URL, labels: DashboardLabels) {
			for (const kind of ['project', 'executor'] as const) {
				const param = `${kind}_ref`
				if (!url.searchParams.has(param)) continue
				if (url.searchParams.has(kind)) return false
				const lookup = new Map(labels[`${kind}s`].map(label => [reference(kind, label), label]))
				for (const id of url.searchParams.getAll(param)) {
					const label = lookup.get(id)
					if (!label) return false
					url.searchParams.append(kind, label)
				}
			}
			return true
		},
		attach(report: DashboardReport, selection: DashboardSelection) {
			const projects = new Set([...report.available_projects, ...selection.projects])
			if (report.trend.state !== 'unavailable') {
				for (const day of report.trend.data.days) {
					for (const row of day.allocation ?? []) {
						for (const label of Object.keys(row.projects)) projects.add(label)
					}
				}
			}
			const executors = new Set([...report.available_executors, ...selection.executors])
			report.filter_refs = {
				project: Object.fromEntries([...projects].map(label => [label, reference('project', label)])),
				executor: Object.fromEntries([...executors].map(label => [label, reference('executor', label)])),
			}
		},
	}
}
