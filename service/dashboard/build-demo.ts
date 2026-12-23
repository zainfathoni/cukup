import { fileURLToPath } from 'node:url'
import type { BunPlugin } from 'bun'
import { createDemoReports } from './demo-report.ts'
import { DEMO_FAVICON, demoHeaders, demoLinks, renderDemoPage } from './demo.ts'
import { dashboardPages } from './navigation.ts'

export const DEMO_HOSTNAME = 'demo.cukup.dev'

/**
 * Shared modules import Node functions that the demo never calls. The browser has none of them.
 * A new Node import fails the build here. Check that the demo can run without it before you add it.
 */
const withoutNode: BunPlugin = {
	name: 'without-node',
	setup(build) {
		build.onResolve({ filter: /^node:/ }, ({ path }) => ({ path, namespace: 'without-node' }))
		build.onLoad({ filter: /.*/, namespace: 'without-node' }, () => ({
			loader: 'js',
			contents: `const unavailable = () => { throw new Error('Not available in the browser') }
export { ${['createHmac', 'dirname', 'isDeepStrictEqual', 'join', 'readFileSync'].map((name) => `unavailable as ${name}`).join(', ')} }`,
		}))
	},
}

/** Every public file, by path. No server code: Cloudflare serves these files as they are. */
export async function buildDemoFiles(): Promise<Record<string, string>> {
	const demo = createDemoReports(demoLinks)
	const refs = (kind: 'project' | 'executor') => Object.fromEntries(demo.labels[`${kind}s`].map((label) => [label, demoLinks.reference(kind, label)]))
	const client = await Bun.build({
		entrypoints: [fileURLToPath(new URL('./demo-client.ts', import.meta.url))],
		target: 'browser',
		minify: true,
		plugins: [withoutNode],
		define: { __DEMO_REFS__: JSON.stringify({ project: refs('project'), executor: refs('executor') }) },
	})
	if (!client.success) throw new AggregateError(client.logs, 'Demo client build failed')
	const styles = await Promise.all(['dashboard.css', 'demo.css'].map((name) => Bun.file(new URL(name, import.meta.url)).text()))
	const pages = Object.values(dashboardPages).map(({ path }) =>
		[`${path.slice(1)}.html`, renderDemoPage(demo.open(new URL(path, `https://${DEMO_HOSTNAME}`))!)] as const)
	return {
		...Object.fromEntries(pages),
		'404.html': '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not found · Cukup public demo</title><link rel="stylesheet" href="/assets/dashboard.css"></head><body><main><h1>Page not found</h1><p><a href="/app">Open the demo</a></p></main></body></html>',
		'assets/dashboard.css': styles.join('\n'),
		'assets/dashboard.js': await client.outputs[0]!.text(),
		'assets/demo-pending.js': "if (location.search) document.documentElement.classList.add('demo-pending')\n",
		'assets/favicon.svg': DEMO_FAVICON,
		'robots.txt': 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /app\n',
		_headers: `/*\n${Object.entries(demoHeaders()).map(([name, value]) => `  ${name}: ${value}\n`).join('')}`,
		_redirects: '/ /app 303\n',
	}
}

/** Assets only, with no `main` script, so no request can use the Workers request allowance. */
const wrangler = {
	name: 'cukup-demo',
	compatibility_date: '2026-12-17',
	workers_dev: false,
	preview_urls: false,
	routes: [{ pattern: DEMO_HOSTNAME, custom_domain: true }],
	assets: { directory: 'public', html_handling: 'auto-trailing-slash', not_found_handling: '404-page' },
}

if (import.meta.main) {
	const output = new URL('../../dist/demo/', import.meta.url)
	await Bun.$`rm -rf ${fileURLToPath(output)}`
	await Bun.write(new URL('wrangler.json', output), JSON.stringify(wrangler, null, '\t') + '\n')
	for (const [path, content] of Object.entries(await buildDemoFiles())) {
		await Bun.write(new URL(`public/${path}`, output), content)
		console.log(`dist/demo/public/${path} (${Buffer.byteLength(content)} bytes)`)
	}
}
