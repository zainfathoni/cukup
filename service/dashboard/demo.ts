import { randomBytes } from 'node:crypto'
import { filterLinks } from './filter-links.ts'
import type { ProjectGroups } from '../groups.ts'
import { createDemoStore, DEMO_DATE, DEMO_HISTORY_START, DEMO_NOW, demoGroups, demoInitialSelection } from './demo-data.ts'
import { availableDashboardLabels, buildDashboardReport, parseDashboardSelection } from './report-builder.ts'
import { renderDashboardDocument } from './render.ts'
import { navigationFromUrl, selectionFromUrl } from './navigation.ts'

export type DemoAssets = { css: string; javascript: string }
const MAX_BODY_BYTES = 32 * 1024
/** Crawlers that ignored robots.txt and requested every filter combination. */
const BLOCKED_CRAWLERS = /GPTBot/i
/**
 * The demo data and clock are frozen, so a GET response depends only on its URL until the next deploy.
 * A deploy invalidates the Netlify CDN cache, so a long TTL is safe. `durable` lets other edge nodes
 * reuse a stored response instead of invoking the function again.
 */
export const DEMO_CDN_CACHE = 'public, durable, s-maxage=31536000, stale-while-revalidate=86400'
export const DEMO_FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#26201a"/><circle cx="16" cy="16" r="9" fill="#ffd84d"/></svg>'
export const DEMO_ROBOTS_TAG = 'noindex, nofollow'
export const DEMO_ROBOTS_TXT = 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /app\nDisallow: /dashboard/\n'

/** A deliberately separate public surface: no backend/auth/DB imports or configuration. */
export function createDemoHandler(assets: DemoAssets, previewGroups?: () => ProjectGroups): (request: Request) => Promise<Response> {
	const store = createDemoStore()
	const labels = availableDashboardLabels(store)
	const groups = demoGroups(store)
	const links = filterLinks('fictional-demo')
	const reportFor = (selection: Parameters<typeof buildDashboardReport>[1]) => {
		const report = buildDashboardReport(store, selection, DEMO_NOW, previewGroups?.() ?? groups)
		links.attach(report, selection)
		return { ...report, read_only: !previewGroups }
	}

	return async (request) => {
		const url = new URL(request.url)
		// Keep previously shared fictional Atlas links working.
		if (url.searchParams.get('group') === 'Atlas') url.searchParams.set('group', '0')
		const path = url.pathname
		const nonce = randomBytes(18).toString('base64url')
		function response(body: string, status = 200, type = 'application/json; charset=utf-8', extra: Record<string, string> = {}): Response {
			return new Response(body, { status, headers: {
				'content-type': type,
				'cache-control': 'no-store',
				'content-security-policy': `default-src 'none'; script-src 'self' 'nonce-${nonce}'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`,
				'x-content-type-options': 'nosniff',
				'x-frame-options': 'DENY',
				'referrer-policy': 'no-referrer',
				'cross-origin-resource-policy': 'same-origin',
				'cross-origin-opener-policy': 'same-origin',
				'permissions-policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
				'x-robots-tag': DEMO_ROBOTS_TAG,
				// The local preview has editable groups, so only the public demo is cached.
				...(!previewGroups && request.method === 'GET' && status < 400 && { 'netlify-cdn-cache-control': DEMO_CDN_CACHE }),
				...extra,
			} })
		}
		const error = (message: string, status: number, extra = {}) => response(JSON.stringify({ error: message }), status, undefined, extra)
		const methodNotAllowed = (allow: string) => error('method_not_allowed', 405, { allow })
		if (BLOCKED_CRAWLERS.test(request.headers.get('user-agent') ?? '')) return error('crawler_blocked', 403)
		if (path === '/robots.txt') {
			if (request.method !== 'GET') return methodNotAllowed('GET')
			return response(DEMO_ROBOTS_TXT, 200, 'text/plain; charset=utf-8')
		}
		if (path === '/dashboard/report') {
			if (request.method !== 'POST') return methodNotAllowed('POST')
			if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
				return error('unsupported_media_type', 415)
			}
			if (Number(request.headers.get('content-length')) > MAX_BODY_BYTES) return error('payload_too_large', 413)
			// Bound the stream as well: Content-Length is neither required nor trusted.
			const reader = request.body?.getReader()
			if (!reader) return error('invalid_request', 400)
			const chunks: Uint8Array[] = []
			let bytes = 0
			try {
				while (true) {
					const { done, value } = await reader.read()
					if (done) break
					bytes += value.byteLength
					if (bytes > MAX_BODY_BYTES) {
						await reader.cancel()
						return error('payload_too_large', 413)
					}
					chunks.push(value)
				}
				const selection = parseDashboardSelection(JSON.parse(Buffer.concat(chunks).toString('utf8')), labels)
				if (!selection) return error('invalid_request', 400)
				return response(JSON.stringify(reportFor(selection)))
			} catch {
				return error('invalid_request', 400)
			} finally {
				reader.releaseLock()
			}
		}
		if (path === '/' || path === '/assets/dashboard.css' || path === '/assets/dashboard.js' || path === '/assets/favicon.svg') {
			if (request.method !== 'GET') return methodNotAllowed('GET')
			if (path === '/assets/dashboard.css') return response(assets.css, 200, 'text/css; charset=utf-8')
			if (path === '/assets/dashboard.js') return response(assets.javascript, 200, 'text/javascript; charset=utf-8')
			if (path === '/assets/favicon.svg') return response(DEMO_FAVICON, 200, 'image/svg+xml')
			return response('', 303, 'text/plain; charset=utf-8', { location: '/app' })
		}
		const navigation = navigationFromUrl(url)
		if (navigation) {
			if (request.method !== 'GET') return methodNotAllowed('GET')
			if (!links.resolve(url, labels)) return error('invalid_request', 400)
			const selection = parseDashboardSelection(selectionFromUrl(url, demoInitialSelection()), labels)
			if (!selection) return error('invalid_request', 400)
			const help = previewGroups
				? '<a href="/app/groups">Edit sample groups</a>. Changes last until the preview restarts.'
				: 'Controls change only this read-only report.'
			const document = renderDashboardDocument(reportFor(selection), selection, nonce, navigation)
				.replace(/<title>([^<]+) · Cukup<\/title>/, '<title>$1 · Cukup public demo — dummy data</title>')
				.replace(/<form class="session-actions"[^>]*>[\s\S]*?<\/form>/, '')
				.replace('<body>', `<body><aside class="demo-notice" aria-label="Public demo notice"><p><strong>Public demo · Dummy data only.</strong> All projects, executors, sessions, and time off are invented. No sign-in, live account, or production database is connected.</p><p>Frozen demo date: <time datetime="${DEMO_DATE}">${DEMO_DATE}</time>, 23:00 Asia/Jakarta. Explore 90 days of history (${DEMO_HISTORY_START}–${DEMO_DATE}). ${help}</p><a href="/app/history?track=work&amp;range=custom&amp;start=${DEMO_HISTORY_START}&amp;end=2026-08-16&amp;group=0&amp;step=week">See how Atlas counted overlapping projects</a></aside>`)
			return response(document, 200, 'text/html; charset=utf-8')
		}
		return error('not_found', 404)
	}
}
