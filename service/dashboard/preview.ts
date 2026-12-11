import { fileURLToPath } from 'node:url'
import { DashboardBackend } from './backend.ts'
import { createDemoStore } from './demo-data.ts'
import { createDemoHandler } from './demo.ts'
import { EXPLAINER_ROUTES, loadExplainerAssets } from './explainer.ts'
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
const demo = createDemoHandler({ css, javascript })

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
		const pathname = new URL(request.url).pathname
		if (pathname === '/up') return new Response('ok')
		if (pathname === '/signed-out') {
			return signedOut.fetch(new Request(new URL('/', request.url), request), new URL('/', request.url))
		}
		if (explainerPaths.has(pathname) || pathname === SOCIAL_IMAGE_ROUTE) {
			return signedOut.fetch(request, new URL(request.url))
		}
		return demo(request)
	},
})
