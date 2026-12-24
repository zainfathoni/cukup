import { createHash, randomBytes } from 'node:crypto'
import type { DashboardConfiguration } from '../config.ts'
import type { ProjectRules } from '../groups.ts'
import { ServiceStore } from '../store.ts'
import { parseActivityRequest } from '../live-activity.ts'
import { groupChange, renderGroupEditor } from './group-editor.ts'
import { DashboardAuth } from './auth.ts'
import { filterLinks } from './filter-links.ts'
import {
	buildDashboardReport,
	dashboardSnapshotReader,
	parseDashboardSelection,
	type DashboardReportStore,
} from './report-builder.ts'
import { EXPLAINER_ROUTES, parseByteRange, type ExplainerAssets } from './explainer.ts'
import { renderLandingPage } from './landing.ts'
import { SOCIAL_IMAGE_ROUTE } from './social-image.ts'
import { renderDashboardDocument } from './render.ts'
import type { DashboardSelection } from './report.ts'
import { navigationFromUrl, selectionFromUrl, type DashboardNavigation } from './navigation.ts'

const MAX_REPORT_REQUEST_BYTES = 32 * 1024
const initialSelection: DashboardSelection = {
	projects: [],
	executors: [],
	range: { preset: 30 },
}

export type DashboardAssets = { css: string; javascript: string }

/** Local, dependency-free mark. Inlined so no build step or remote asset is added. */
const FAVICON =
	'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
	'<rect width="32" height="32" rx="8" fill="#26201a"/>' +
	'<rect x="5" y="19" width="22" height="7" rx="3.5" fill="#fff4dd"/>' +
	'<rect x="5" y="19" width="14" height="7" rx="3.5" fill="#ff5c2b"/>' +
	'<circle cx="16" cy="11" r="4.5" fill="#ffd84d"/>' +
	'</svg>'

export class DashboardBackend {
	readonly #config: DashboardConfiguration
	readonly #store: DashboardReportStore & Partial<Pick<ServiceStore, 'groupSettings' | 'saveGroup'>>
	readonly #readSnapshot: ReturnType<typeof dashboardSnapshotReader>
	readonly #assets: Map<string, (request: Request) => Response>
	readonly #auth: DashboardAuth
	readonly #links: ReturnType<typeof filterLinks>
	readonly #now: () => number
	readonly #explainer: ExplainerAssets | undefined
	readonly #socialImage: Blob | undefined
	readonly #workProjects: ProjectRules | undefined
	readonly #pushEnvironments: ReadonlySet<string>

	constructor(options: {
		config: DashboardConfiguration
		store: DashboardReportStore
		assets: DashboardAssets
		/** The public explainer. Without it, the signed-out page shows no player. */
		explainer?: ExplainerAssets
		/** The link-preview image. Without it, the signed-out page names no image. */
		socialImage?: Blob
		githubFetch?: typeof globalThis.fetch
		now?: () => number
		workProjects?: ProjectRules
		pushEnvironments?: ReadonlySet<string>
	}) {
		this.#pushEnvironments = options.pushEnvironments ?? new Set()
		this.#config = options.config
		this.#links = filterLinks(options.config.sessionKeys[0]!)
		this.#store = options.store
		this.#readSnapshot = dashboardSnapshotReader(options.store)
		this.#assets = new Map([
			['/assets/dashboard.css', asset(options.assets.css, 'text/css; charset=utf-8')],
			['/assets/dashboard.js', asset(options.assets.javascript, 'text/javascript; charset=utf-8')],
			['/assets/favicon.svg', asset(FAVICON, 'image/svg+xml; charset=utf-8')],
		])
		this.#now = options.now ?? Date.now
		this.#explainer = options.explainer
		this.#socialImage = options.socialImage
		this.#workProjects = options.workProjects
		this.#auth = new DashboardAuth(options.config, {
			fetch: options.githubFetch,
			now: this.#now,
		})
	}

	async fetch(request: Request, url: URL): Promise<Response> {
		const serveAsset = this.#assets.get(url.pathname)
		if (serveAsset) return serveAsset(request)
		if (url.pathname === SOCIAL_IMAGE_ROUTE && this.#socialImage) {
			// Other sites embed this image in their link previews, so it alone allows cross-origin loads.
			return media(request, this.#socialImage, 'image/png', { 'cross-origin-resource-policy': 'cross-origin' })
		}
		const explainer = this.#explainer
		if (explainer) {
			if (url.pathname === EXPLAINER_ROUTES.video) return media(request, explainer.video, 'video/mp4')
			if (url.pathname === EXPLAINER_ROUTES.poster) return media(request, explainer.poster, 'image/png')
			if (url.pathname === EXPLAINER_ROUTES.captions) {
				return media(request, new Blob([explainer.captions]), 'text/vtt; charset=utf-8')
			}
			if (url.pathname === EXPLAINER_ROUTES.transcript) {
				return request.method === 'GET' ? html(explainer.transcriptHtml) : methodNotAllowed('GET')
			}
		}
		if (url.pathname === '/auth/github') {
			if (request.method !== 'GET') return methodNotAllowed('GET')
			const start = this.#auth.start()
			return redirect(start.location, [start.cookie])
		}
		if (url.pathname === '/auth/github/callback') {
			if (request.method !== 'GET') return methodNotAllowed('GET')
			const completion = await this.#auth.complete(
				url.searchParams,
				request.headers.get('cookie'),
			)
			if (!completion) {
				return html(
					renderMessagePage('Sign in failed', 'The account could not be authorized.'),
					401,
					[this.#auth.clearOAuthCookie()],
				)
			}
			return redirect('/app', [completion.sessionCookie, completion.clearedOAuthCookie])
		}
		if (url.pathname === '/logout') {
			if (request.method !== 'POST') return methodNotAllowed('POST')
			if (!isSameOriginBrowserRequest(request, this.#config.hostname)) {
				return json({ error: 'invalid_request' }, 400)
			}
			return redirect('/', [this.#auth.clearSessionCookie(), this.#auth.clearOAuthCookie()])
		}
		if (['/dashboard/report', '/mobile/report', '/mobile/live-activity'].includes(url.pathname)) {
			return this.#post(request, url.pathname)
		}
		if (url.pathname === '/mobile/connect') {
			if (request.method !== 'POST') return methodNotAllowed('POST')
			const code = /^Bearer ([A-Za-z0-9_-]{22})$/.exec(request.headers.get('authorization') ?? '')?.[1]
			const token = code && this.#store instanceof ServiceStore &&
				this.#store.connectPhone(this.#config.allowedGithubUserId, code, this.#now())
			return token ? json({ token }) : json({ error: 'unauthorized' }, 401)
		}
		if (['/app/phone', '/app/phone/code', '/app/phone/disconnect'].includes(url.pathname)) {
			if (!this.#auth.hasValidSession(request.headers.get('cookie'))) return redirect('/', [])
			if (!(this.#store instanceof ServiceStore)) return json({ error: 'not_found' }, 404)
			const owner = this.#config.allowedGithubUserId
			if (url.pathname === '/app/phone') {
				if (request.method !== 'GET') return methodNotAllowed('GET')
				return html(renderPhonePage(this.#store.phoneState(owner, this.#now())))
			}
			if (request.method !== 'POST') return methodNotAllowed('POST')
			if (!isOwnerForm(request, this.#config.hostname)) return json({ error: 'invalid_request' }, 400)
			if (url.pathname === '/app/phone/code') {
				const code = this.#store.issuePhoneCode(owner, this.#now())
				if (code) return html(renderPhonePage('pending', code))
			} else {
				this.#store.disconnectPhone(owner)
			}
			return redirect('/app/phone', [])
		}
		if (url.pathname === '/') {
			if (request.method !== 'GET') return methodNotAllowed('GET')
			if (!this.#auth.hasValidSession(request.headers.get('cookie'))) {
				// This page embeds media, so it may load same-origin media.
				const page = renderLandingPage({
					origin: `https://${this.#config.hostname}`,
					explainer: this.#explainer,
					socialImage: Boolean(this.#socialImage),
				})
				return html(page, 200, [], undefined, {
					'content-security-policy': contentSecurityPolicy(undefined, { media: Boolean(this.#explainer) }),
				})
			}
			return redirect('/app', [])
		}
		if (url.pathname === '/app/groups') {
			if (!this.#auth.hasValidSession(request.headers.get('cookie'))) return redirect('/', [])
			const settings = this.#store.groupSettings?.()
			if (!settings || !this.#store.saveGroup) return json({ error: 'not_found' }, 404)
			if (request.method === 'GET') return html(renderGroupEditor(settings, url))
			if (request.method !== 'POST') return methodNotAllowed('GET, POST')
			if (!isOwnerForm(request, this.#config.hostname)) return json({ error: 'invalid_request' }, 400)
			if (mediaType(request.headers.get('content-type')) !== 'application/x-www-form-urlencoded') return json({ error: 'unsupported_media_type' }, 415)
			const text = await request.text()
			if (Buffer.byteLength(text) > MAX_REPORT_REQUEST_BYTES) return json({ error: 'payload_too_large' }, 413)
			const form = new URLSearchParams(text)
			const change = groupChange(form, settings, this.#store.targetOverrides())
			if (!change) return html(renderGroupEditor(settings, url, form, 'Check the first day and enter each exception once, followed by minutes.'), 400)
			const result = this.#store.saveGroup(change, form.has('correctSchedule'))
			if (result.status !== 200) return html(renderGroupEditor(settings, url, form, result.error), result.status)
			return redirect(`/app/groups?index=${change.index ?? 'play-defaults'}&saved=1`, [])
		}
		const navigation = navigationFromUrl(url)
		if (navigation) {
			if (request.method !== 'GET') return methodNotAllowed('GET')
			if (!this.#auth.hasValidSession(request.headers.get('cookie'))) return redirect('/', [])
			return this.#renderReport(url, navigation)
		}
		return json({ error: 'not_found' }, 404)
	}

	async #post(request: Request, path: string): Promise<Response> {
		if (request.method !== 'POST') return methodNotAllowed('POST')
		const mobile = path.startsWith('/mobile/')
		let token: string | undefined
		if (mobile) {
			token = /^Bearer (cukup_phone_[A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization') ?? '')?.[1]
			if (!token || !(this.#store instanceof ServiceStore) || !this.#store.authenticatePhone(this.#config.allowedGithubUserId, token)) {
				return json({ error: 'unauthorized' }, 401)
			}
		} else if (!this.#auth.hasValidSession(request.headers.get('cookie'))) {
			return json({ error: 'unauthorized' }, 401)
		}
		if (!isSameOriginBrowserRequest(request, this.#config.hostname)) {
			return json({ error: 'invalid_request' }, 400)
		}
		if (mediaType(request.headers.get('content-type')) !== 'application/json') {
			return json({ error: 'unsupported_media_type' }, 415)
		}
		const body = await readJson(request)
		if (body.outcome === 'too_large') return json({ error: 'payload_too_large' }, 413)
		if (body.outcome === 'invalid') return json({ error: 'invalid_request' }, 400)
		if (path === '/mobile/live-activity' && token && this.#store instanceof ServiceStore) {
			const activity = parseActivityRequest(body.value)
			if (!activity) return json({ error: 'invalid_request' }, 400)
			if (activity.action === 'register' && !this.#pushEnvironments.has(activity.environment)) {
				return json({ error: 'push_unavailable' }, 503)
			}
			return this.#store.changeActivity(this.#config.allowedGithubUserId, token, activity, this.#now())
				? json({ ok: true }) : json({ error: 'unauthorized' }, 401)
		}
		return this.#renderReport(body.value, mobile ? 'mobile' : undefined)
	}

	#renderReport(input: unknown, navigation?: DashboardNavigation | 'mobile'): Response {
		let snapshot
		try {
			snapshot = this.#readSnapshot()
		} catch {
			return json({ error: 'report_unavailable' }, 503)
		}
		if (input instanceof URL) {
			const url = new URL(input)
			if (!this.#links.resolve(url, snapshot.labels)) return json({ error: 'invalid_request' }, 400)
			input = selectionFromUrl(url, initialSelection)
		}
		const selection = parseDashboardSelection(input, snapshot.labels)
		if (!selection) return json({ error: 'invalid_request' }, 400)
		const report = buildDashboardReport(this.#store, selection, this.#now(), this.#store.groupSettings?.() ?? this.#workProjects, snapshot)
		this.#links.attach(report, selection)
		if (navigation === 'mobile') return json({ ...report, today_projects: undefined, read_only: true })
		if (!navigation) return json(report)
		const nonce = randomBytes(18).toString('base64url')
		return html(renderDashboardDocument(report, selection, nonce, navigation), 200, [], nonce)
	}
}

function asset(body: string, contentType: string) {
	const etag = `W/"${createHash('sha256').update(body).digest('base64url')}"`
	const headers = { etag, 'cache-control': 'public, no-cache' }
	return (request: Request) => {
		if (request.method !== 'GET') return methodNotAllowed('GET')
		const matches = request.headers.get('if-none-match')?.split(',').some((tag) =>
			tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag.slice(2),
		)
		return response(matches ? null : body, matches ? 304 : 200, contentType, [], undefined, headers)
	}
}

function isOwnerForm(request: Request, hostname: string): boolean {
	return isSameOriginBrowserRequest(request, hostname) &&
		(request.headers.has('origin') || request.headers.has('sec-fetch-site'))
}

function isSameOriginBrowserRequest(request: Request, hostname: string): boolean {
	const origin = request.headers.get('origin')
	// A same-origin form navigation from a `Referrer-Policy: no-referrer` document
	// serializes its origin opaquely as the literal `null`. That is an absent origin,
	// not an explicitly cross-origin one, so it is decided by Sec-Fetch-Site below.
	// A genuine cross-site post carries `Sec-Fetch-Site: cross-site`, and framing is
	// already refused by `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
	if (origin !== null && origin !== 'null' && origin !== `https://${hostname}`) return false
	const fetchSite = request.headers.get('sec-fetch-site')
	if (origin === 'null' && fetchSite !== 'same-origin') return false
	return fetchSite === null || fetchSite === 'same-origin'
}

async function readJson(
	request: Request,
): Promise<
	| { outcome: 'valid'; value: unknown }
	| { outcome: 'invalid' }
	| { outcome: 'too_large' }
> {
	const contentLength = Number(request.headers.get('content-length'))
	if (Number.isFinite(contentLength) && contentLength > MAX_REPORT_REQUEST_BYTES) {
		return { outcome: 'too_large' }
	}
	const text = await request.text()
	if (Buffer.byteLength(text) > MAX_REPORT_REQUEST_BYTES) return { outcome: 'too_large' }
	try {
		return { outcome: 'valid', value: JSON.parse(text) }
	} catch {
		return { outcome: 'invalid' }
	}
}

function mediaType(value: string | null): string | undefined {
	return value?.split(';', 1)[0]?.trim().toLowerCase()
}

function renderPhonePage(state: ReturnType<ServiceStore['phoneState']>, code?: string): string {
	const action = (path: string, label: string) =>
		`<form method="post" action="/app/phone/${path}"><button type="submit">${label}</button></form>`
	let content: string
	if (state === 'connected') {
		content = `<p>One phone has read-only access to your dashboard.</p>
			<p>If the app did not finish connecting, disconnect the phone here. Then get a new code and try again.</p>
			${action('disconnect', 'Disconnect phone')}`
	} else if (state === 'pending') {
		content = code
			? `<p>Paste this code into Cukup on your phone within five minutes. Use it only once.</p><p><code>${code}</code></p><p><a href="/app/phone">Check connection</a></p>`
			: `<p>A code is pending. A new code cancels the previous one.</p>${action('code', 'Get new code')}`
		content += action('disconnect', 'Cancel access')
	} else {
		content = `<p>Connect one phone to read your dashboard. It cannot send events or change settings.</p>${action('code', 'Get connection code')}`
	}
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>Phone access · Cukup</title><link rel="stylesheet" href="/assets/dashboard.css"></head><body><main class="centered"><section class="phone-access"><p class="eyebrow">Cukup</p><h1>Phone access</h1>${content}<p><a href="/app">Back to dashboard</a></p></section></main></body></html>`
}

function renderMessagePage(title: string, message: string): string {
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${title}</title><link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/dashboard.css"></head><body><main class="centered"><section><p class="eyebrow">Cukup</p><h1>${title}</h1><p class="guidance">${message}</p><p><a class="button" href="/">Return to sign in</a></p></section></main></body></html>`
}

function redirect(location: string, cookies: readonly string[]): Response {
	return response('', 303, 'text/plain; charset=utf-8', cookies, undefined, { location })
}

function html(
	body: string,
	status = 200,
	cookies: readonly string[] = [],
	nonce?: string,
	extraHeaders: Record<string, string> = {},
): Response {
	return response(body, status, 'text/html; charset=utf-8', cookies, nonce, extraHeaders)
}

/**
 * A public, fixed media file with byte-range support, so browsers can seek.
 * Media may be cached briefly; it changes only with a new service image.
 */
function media(
	request: Request,
	file: Blob,
	contentType: string,
	extraHeaders: Record<string, string> = {},
): Response {
	if (request.method !== 'GET' && request.method !== 'HEAD') return methodNotAllowed('GET, HEAD')
	const size = file.size
	const common = {
		'accept-ranges': 'bytes',
		'cache-control': 'public, max-age=3600',
		// Direct video navigation creates a media document that loads its own URL.
		'content-security-policy': contentSecurityPolicy(undefined, { media: contentType === 'video/mp4' }),
		...extraHeaders,
	}
	const range = parseByteRange(request.headers.get('range'), size)
	if (range === 'unsatisfiable') {
		return response('', 416, contentType, [], undefined, { ...common, 'content-range': `bytes */${size}` })
	}
	const head = request.method === 'HEAD'
	if (!range) {
		return response(head ? '' : file, 200, contentType, [], undefined, { ...common, 'content-length': String(size) })
	}
	const length = range.end - range.start + 1
	return response(head ? '' : file.slice(range.start, range.end + 1), 206, contentType, [], undefined, {
		...common,
		'content-length': String(length),
		'content-range': `bytes ${range.start}-${range.end}/${size}`,
	})
}

function json(body: unknown, status = 200): Response {
	return response(JSON.stringify(body), status, 'application/json; charset=utf-8')
}

function methodNotAllowed(allow: string): Response {
	return response(
		JSON.stringify({ error: 'method_not_allowed' }),
		405,
		'application/json; charset=utf-8',
		[],
		undefined,
		{ allow },
	)
}

function response(
	body: BodyInit | null,
	status: number,
	contentType: string,
	cookies: readonly string[] = [],
	nonce?: string,
	extraHeaders: Record<string, string> = {},
): Response {
	const headers = new Headers({
		'cache-control': 'no-store',
		'content-security-policy': contentSecurityPolicy(nonce),
		'content-type': contentType,
		'cross-origin-opener-policy': 'same-origin',
		'cross-origin-resource-policy': 'same-origin',
		'permissions-policy': 'camera=(), geolocation=(), microphone=(), payment=(), usb=()',
		'referrer-policy': 'no-referrer',
		'x-content-type-options': 'nosniff',
		'x-frame-options': 'DENY',
		...extraHeaders,
	})
	for (const cookie of cookies) headers.append('set-cookie', cookie)
	return new Response(body, { status, headers })
}

function contentSecurityPolicy(nonce?: string, options: { media?: boolean } = {}): string {
	const scripts = nonce ? `'self' 'nonce-${nonce}'` : "'self'"
	return [
		"default-src 'none'",
		`script-src ${scripts}`,
		"style-src 'self'",
		"connect-src 'self'",
		"img-src 'self'",
		...(options.media ? ["media-src 'self'"] : []),
		"base-uri 'none'",
		"form-action 'self'",
		"frame-ancestors 'none'",
		"object-src 'none'",
	].join('; ')
}
