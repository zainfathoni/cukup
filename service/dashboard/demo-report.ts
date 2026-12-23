import type { ProjectGroups } from '../groups.ts'
import { createDemoStore, DEMO_NOW, demoGroups, demoInitialSelection } from './demo-data.ts'
import type { linksFrom } from './filter-links.ts'
import { navigationFromUrl, selectionFromUrl, type DashboardNavigation } from './navigation.ts'
import { availableDashboardLabels, buildDashboardReport, parseDashboardSelection } from './report-builder.ts'
import type { DashboardReport, DashboardSelection } from './report.ts'

export type DemoView = { report: DashboardReport; selection: DashboardSelection; navigation: DashboardNavigation }

/** The whole demo, without a server. The static site runs this in the browser; the local preview runs it in Bun. */
export function createDemoReports(links: ReturnType<typeof linksFrom>, previewGroups?: () => ProjectGroups) {
	const store = createDemoStore()
	const labels = availableDashboardLabels(store)
	const groups = demoGroups(store)
	const parse = (value: unknown) => parseDashboardSelection(value, labels)
	const report = (selection: DashboardSelection): DashboardReport => {
		const report = buildDashboardReport(store, selection, DEMO_NOW, previewGroups?.() ?? groups)
		links.attach(report, selection)
		return { ...report, read_only: !previewGroups }
	}
	return {
		labels,
		parse,
		report,
		/** Returns undefined for an unknown page or an invalid selection, never default data. */
		open(address: URL): DemoView | undefined {
			const url = new URL(address)
			// Keep previously shared fictional Atlas links working.
			if (url.searchParams.get('group') === 'Atlas') url.searchParams.set('group', '0')
			const navigation = navigationFromUrl(url)
			if (!navigation || !links.resolve(url, labels)) return undefined
			const selection = parse(selectionFromUrl(url, demoInitialSelection()))
			return selection && { report: report(selection), selection, navigation }
		},
	}
}
