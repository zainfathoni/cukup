import { startDashboard } from './client.ts'
import { createDemoReports } from './demo-report.ts'
import { linksFrom } from './filter-links.ts'
import { renderDashboardContent } from './render.ts'

/** Replaced by build-demo.ts, so the browser needs no key and no hashing. */
declare const __DEMO_REFS__: Record<'project' | 'executor', Record<string, string>>

const root = document.querySelector<HTMLElement>('#dashboard-app')
if (root) {
	const demo = createDemoReports(linksFrom((kind, label) => __DEMO_REFS__[kind][label]!))
	const view = demo.open(new URL(location.href))
	if (view) {
		// The static page already shows the default report. Only a query needs another one.
		if (location.search) root.innerHTML = renderDashboardContent(view.report, view.selection, false, false, view.navigation)
		startDashboard(root, view, { load: async (selection) => demo.report(selection) })
	} else {
		root.innerHTML = '<main id="main-content"><h1>This demo link is not valid</h1><p>It has an unknown date, range, or filter. <a href="/app">Open the demo from the start</a>.</p></main>'
	}
	document.documentElement.classList.remove('demo-pending')
}
