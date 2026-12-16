import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseGroups } from '../groups.ts'
import { ServiceStore } from '../store.ts'
import { DashboardBackend } from './backend.ts'
import { createDemoStore } from './demo-data.ts'
import { createDemoHandler } from './demo.ts'
import { EXPLAINER_ROUTES, loadExplainerAssets } from './explainer.ts'
import { groupChange, renderGroupEditor } from './group-editor.ts'
import { SOCIAL_IMAGE_ROUTE, loadSocialImage } from './social-image.ts'

const bundle = await Bun.build({
	entrypoints: [fileURLToPath(new URL('./client.ts', import.meta.url))],
	minify: true,
	target: 'browser',
})
if (!bundle.success) throw new Error('Dashboard preview client build failed')

const javascript = await bundle.outputs[0]!.text()
const css = await Bun.file(new URL('./dashboard.css', import.meta.url)).text() + '\n' +
	await Bun.file(new URL('./demo.css', import.meta.url)).text()
const directory = mkdtempSync(join(tmpdir(), 'cukup-preview-'))
const store = new ServiceStore(join(directory, 'sample.sqlite'))
process.on('exit', () => {
	store.close()
	rmSync(directory, { recursive: true })
})
store.seedGroups(parseGroups([
	{ name: 'Studio', track: 'work', projects: ['paper-kite'], limit: 'hard', minutes: [300, 300, 300, 300, 300, 0, 0] },
	{ name: 'Garden', track: 'work', projects: ['lantern-garden'], limit: 'hard', minutes: [180, 180, 180, 180, 180, 0, 0] },
	{ name: 'Hobbies', track: 'play', projects: ['pixel-orchard', 'moon-melody'] },
]))
const demo = createDemoHandler({ css, javascript }, () => store.groupSettings()!)

// Only this local preview imports auth. The public demo bundle never does.
// Preserve the real signed-out surface, headers, CSP, and explainer assets.
const signedOut = new DashboardBackend({
	config: {
		hostname: 'localhost',
		callbackUrl: 'http://localhost/auth/github/callback',
		githubClientId: 'preview',
		githubClientSecret: 'preview',
		allowedGithubUserId: '0',
		sessionKeys: [Buffer.alloc(32, 1)],
	},
	store: createDemoStore(),
	assets: { css, javascript },
	explainer: await loadExplainerAssets(fileURLToPath(new URL('../../media/motion-explainer', import.meta.url))),
	socialImage: await loadSocialImage(fileURLToPath(new URL('../../media/og-image', import.meta.url))),
})
const explainerPaths: ReadonlySet<string> = new Set(Object.values(EXPLAINER_ROUTES))

Bun.serve({
	port: Number(process.env.PORT ?? 4173),
	async fetch(request) {
		const url = new URL(request.url)
		const { pathname } = url
		if (pathname === '/up') return new Response('ok')
		if (pathname === '/app/groups') {
			if (request.method !== 'GET' && request.method !== 'POST') return new Response(null, { status: 405 })
			const form = request.method === 'POST' ? new URLSearchParams(await request.text()) : undefined
			const change = form && groupChange(form, store.groupSettings()!, store.targetOverrides())
			const result = change ? store.saveGroup(change) : form && { status: 400, error: 'Enter each date once, followed by minutes.' }
			if (result?.status === 200) return new Response(null, { status: 303, headers: { location: `/app/groups?index=${change?.index ?? 'play-defaults'}&saved=1` } })
			const page = renderGroupEditor(store.groupSettings()!, url, form, result?.error)
			return new Response(page.replace('<main class="group-editor">', '<main class="group-editor"><p>Sample groups only. Changes last until the preview restarts. <a href="/app/activity">View activity</a></p>'), {
				status: result?.status ?? 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
			})
		}
		if (pathname === '/signed-out') {
			return signedOut.fetch(new Request(new URL('/', request.url), request), new URL('/', request.url))
		}
		if (explainerPaths.has(pathname) || pathname === SOCIAL_IMAGE_ROUTE) {
			return signedOut.fetch(request, new URL(request.url))
		}
		return demo(request)
	},
})
