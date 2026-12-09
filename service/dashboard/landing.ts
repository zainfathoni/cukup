import { EXPLAINER_ROUTES, type ExplainerAssets } from './explainer.ts'
import { SOCIAL_IMAGE_ALT, SOCIAL_IMAGE_HEIGHT, SOCIAL_IMAGE_ROUTE, SOCIAL_IMAGE_WIDTH } from './social-image.ts'

/**
 * The signed-out page at the dashboard host. It explains why Cukup exists
 * before it offers the restricted owner sign-in.
 *
 * It uses no script, no inline style, and no remote asset, so it works under
 * the dashboard's nonce-free CSP. Its illustration is fixed synthetic data.
 * The optional explainer video repeats the page's argument; the page does not
 * depend on it.
 */
export function renderLandingPage(options: {
	/** The public origin, for example `https://cukup.dev`. Link previews need absolute URLs. */
	origin: string
	explainer?: Pick<ExplainerAssets, 'durationLabel'>
	/** Whether the link-preview image is served. Without it, the page names no image. */
	socialImage?: boolean
}): string {
	const video = options.explainer ? explainerSection(options.explainer.durationLabel) : ''
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><meta name="description" content="${DESCRIPTION}"><title>${TITLE}</title>${shareMetadata(options.origin, Boolean(options.socialImage))}<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/dashboard.css"></head><body class="landing"><a class="skip-link" href="#content">Skip to content</a>${header}<main id="content" tabindex="-1">${hero}${video}${concern}${response}${why}${workingTime}${status}</main>${footer(Boolean(options.explainer))}</body></html>`
}

const TITLE = 'Cukup · Decide what is enough'
const DESCRIPTION =
	'Cukup means “enough” in Indonesian. AI can produce more work, but people still choose, review, and take responsibility. Cukup is a small prompt to pause and consider what is enough.'

/**
 * Canonical, Open Graph, and Twitter/X metadata, in the initial HTML so link
 * previews work without script. Open Graph and Twitter/X share one title and
 * description. Every URL is absolute and built from the configured origin,
 * never from a request header. None of it depends on who is signed in.
 */
function shareMetadata(origin: string, socialImage: boolean): string {
	const page = `${origin}/`
	const tags = [
		`<link rel="canonical" href="${page}">`,
		'<meta property="og:type" content="website">',
		'<meta property="og:site_name" content="Cukup">',
		`<meta property="og:title" content="${TITLE}">`,
		`<meta property="og:description" content="${DESCRIPTION}">`,
		`<meta property="og:url" content="${page}">`,
		`<meta name="twitter:card" content="${socialImage ? 'summary_large_image' : 'summary'}">`,
		`<meta name="twitter:title" content="${TITLE}">`,
		`<meta name="twitter:description" content="${DESCRIPTION}">`,
	]
	if (socialImage) {
		const image = `${origin}${SOCIAL_IMAGE_ROUTE}`
		tags.push(
			`<meta property="og:image" content="${image}">`,
			'<meta property="og:image:type" content="image/png">',
			`<meta property="og:image:width" content="${SOCIAL_IMAGE_WIDTH}">`,
			`<meta property="og:image:height" content="${SOCIAL_IMAGE_HEIGHT}">`,
			`<meta property="og:image:alt" content="${SOCIAL_IMAGE_ALT}">`,
			`<meta name="twitter:image" content="${image}">`,
			`<meta name="twitter:image:alt" content="${SOCIAL_IMAGE_ALT}">`,
		)
	}
	return tags.join('')
}

const header = `<header class="landing-top"><p class="landing-brand"><span class="landing-brand-name">Cukup</span> <span class="wordmark-tag">enough</span></p><nav aria-label="Page"><ul><li><a href="#why">Why Cukup</a></li><li><a href="#working-time">Working Time</a></li><li><a href="#status">Status</a></li><li><a class="landing-owner-link" href="/auth/github">Owner sign-in</a></li></ul></nav></header>`

const hero = `<section class="landing-hero" aria-labelledby="landing-title"><p class="eyebrow">Cukup · Indonesian for “enough”</p><h1 id="landing-title">AI can do more.<br>You still decide what is enough.</h1><p class="landing-lead">AI can produce more work than ever. People still choose what matters, review the results, and own the consequences. Our attention has limits. Cukup is a small, honest prompt to pause before we take on more.</p><p class="landing-actions"><a class="button" href="#concern">Read why</a> <a class="landing-secondary" href="#status">See what is available now</a></p></section>`

const concern = `<section id="concern" aria-labelledby="concern-title"><p class="eyebrow">The concern</p><h2 id="concern-title">Why can AI-assisted work still feel exhausting?</h2><div class="landing-prose"><p>An agent can write code in minutes. Each result still asks something of a person. Is this the right problem? Is the change correct? Is it safe to ship? Who answers for it later?</p><p>Those questions do not go away when output gets faster. They arrive faster. More work to generate can also mean more work to read, check, and decide.</p><p>Human attention and energy have limits. When we reach them, it is easy to believe the answer is to push harder. Often it is not.</p></div></section>`

const response = `<section id="response" aria-labelledby="response-title"><p class="eyebrow">A human response</p><h2 id="response-title">What helps when there is always more?</h2><div class="landing-prose"><p>Delegate on purpose. Give an agent the work it does well, and keep the judgment that must stay yours: what matters, what is good enough, and what to refuse.</p><p>Care for your limits, too. Self-compassion is a plain idea with three parts:</p></div><ul class="landing-cards"><li><h3>Notice</h3><p>See what is happening now, without judging it. “I am tired, and there is a lot to review.” This is mindfulness.</p></li><li><h3>Remember others</h3><p>Struggle is not a private failure. Many people feel this pressure. This is common humanity.</p></li><li><h3>Be kind</h3><p>Talk to yourself as you would talk to a friend. Rest is not a reward you must earn. This is self-kindness.</p></li></ul><p class="landing-note">This is not therapy, and it does not promise a result. It is a way to meet a hard day honestly.</p></section>`

const why = `<section id="why" aria-labelledby="why-title"><p class="eyebrow">Why Cukup exists</p><h2 id="why-title">Tools that help us do more need a partner that helps us pause.</h2><div class="landing-prose"><p><strong>Cukup</strong> (say “CHOO-koop”) means “enough” in Indonesian. The name is the point.</p><p>Cukup shows an estimate of Working Time next to a daily or weekly target. When that number passes the target, it is a chance to ask: is this enough for today? Cukup does not answer for you. Only you know what enough means in your life.</p><p>Cukup is one practical prompt, not a solution to review overload. It does not make choices, rank your work, or tell you how to feel.</p></div></section>`

const timelineRows = [
	{ label: 'Turn 1', turn: 'turn-1' },
	{ label: 'Turn 2', turn: 'turn-2' },
	{ label: 'Turn 3', turn: 'turn-3' },
]
	.map(
		(row) =>
			`<div class="landing-row"><span class="landing-row-label">${row.label}</span><span class="landing-track"><span class="landing-bar landing-turn ${row.turn}"></span><span class="landing-bar landing-grace ${row.turn}-grace"></span></span></div>`,
	)
	.join('')

const illustration = `<figure class="landing-figure"><div class="landing-timeline" aria-hidden="true">${timelineRows}<div class="landing-row landing-row-total"><span class="landing-row-label">Working Time</span><span class="landing-track"><span class="landing-bar landing-union union-1"></span><span class="landing-bar landing-union union-2"></span></span></div><div class="landing-row landing-axis"><span class="landing-row-label"></span><span class="landing-track"><span class="landing-tick landing-tick-0">09:00</span><span class="landing-tick landing-tick-1">10:00</span><span class="landing-tick landing-tick-2">11:00</span><span class="landing-tick landing-tick-3">12:00</span></span></div></div><p class="landing-legend" aria-hidden="true"><span class="landing-legend-item"><span class="landing-swatch landing-turn"></span>Agent turn</span> <span class="landing-legend-item"><span class="landing-swatch landing-grace"></span>15 minutes after the turn</span> <span class="landing-legend-item"><span class="landing-swatch landing-union"></span>Working Time</span></p><figcaption><strong>Synthetic example, not real activity.</strong> Turns run from 09:10 to 09:40, 09:32 to 09:50, and 10:40 to 10:52. With fifteen-minute grace after each normal turn, Working Time covers 09:10 to 10:05 and 10:40 to 11:07: 82 minutes. The overlap between turns and their grace periods counts once.</figcaption></figure>`

const workingTime = `<section id="working-time" aria-labelledby="working-time-title"><p class="eyebrow">What Cukup shows</p><h2 id="working-time-title">What is Working Time, and what can it not tell you?</h2><div class="landing-prose"><p>Today, Cukup reads turns in <a href="https://ampcode.com/">Amp</a>, an AI coding agent. A turn starts when the agent begins to work on a message. It ends when the agent finishes. By default, Cukup counts each completed turn plus fifteen minutes of grace after it, including automatic turns. This rule also applies to past turns. Overlapping turns and grace periods across sessions and machines count once. Time is never counted ahead of now. If a counted turn never reports an end, Cukup counts only its first 15 minutes.</p><h3>Choose how a thread counts</h3><p>Use <strong>Normal</strong> for turns plus 15-minute grace, <strong>No grace</strong> for turns only, or <strong>Excluded</strong> for no counted time. A scheduled routine can use either exception. Cukup does not guess from a title or schedule.</p><p>Ask the agent to change a thread setting, or open the Amp command palette and choose <strong>cukup: Thread counting</strong>. Each change needs your approval. The setting applies to the whole thread, including manual turns and linked history. Original turn records stay unchanged. Historical sessions need their original plugin state to sync the thread link.</p></div>${illustration}<div class="landing-split"><div><h3>What Working Time cannot tell you</h3><ul><li>It is an estimate from agent turns. It is not measured attention.</li><li>It says nothing about the quality or value of the work.</li><li>It is not a productivity score, a burnout signal, or a measure of your worth.</li><li>A turn can start from an automatic continuation, not a person.</li><li>Reading, planning, and thinking away from Amp are not seen.</li><li>Missing data does not mean zero work.</li></ul></div><div><h3>What is recorded</h3><ul><li>Turn start and end times.</li><li>Generated identifiers for each turn and installation.</li><li>Event identifiers and sequence numbers, used to drop duplicates.</li><li>A normalized label from the Amp project name, if Amp provides one.</li><li>The registered name of the machine.</li><li>A hashed thread key, its counting setting, and links to stored turns.</li></ul><h3>What is not recorded</h3><ul><li>Prompts, agent replies, or source code.</li><li>File paths, Git remotes, or repository contents.</li><li>Thread titles or raw thread IDs in the service.</li></ul><p class="landing-note">The service accepts only the defined event and counting fields. An Amp project name can match a repository name.</p></div></div></section>`

const status = `<section id="status" aria-labelledby="status-title"><p class="eyebrow">Status</p><h2 id="status-title">What is available now?</h2><dl class="landing-status"><div><dt>This website</dt><dd>A personal dashboard for one owner. There is no public signup and no waitlist.</dd></div><div><dt>Supported tools</dt><dd>Amp only. Other AI agents are not supported.</dd></div><div>
<dt>Open source</dt><dd>Cukup is open source. <a href="https://github.com/zainfathoni/cukup">View the source on GitHub</a>.</dd>
</div></dl><div class="landing-prose"><h3>Why open source?</h3><p>A tool that estimates your time should be open to inspection. You should be able to read its rules, change them to fit your life, and host your own copy with your own data. Open source makes that possible. It does not make a dashboard enough on its own.</p><h3>What can you do now?</h3><ul><li>Ask yourself one question before you start the next task: is this enough for today?</li><li>Before you delegate, decide which judgment stays with you.</li><li>When the work gets heavy, notice it, remember that you are not alone, and be kind to yourself.</li></ul></div><aside class="landing-owner" aria-labelledby="owner-title"><h3 id="owner-title">Owner sign-in</h3><p>Only the owner's GitHub account can open this dashboard. Other accounts are refused. Signing in does not create an account.</p><p><a class="button" href="/auth/github">Sign in with GitHub</a></p></aside></section>`

function footer(hasVideo: boolean): string {
	const syntheticDataNote = hasVideo
		? 'The illustration and the video on this page use synthetic data.'
		: 'The illustration on this page uses synthetic data.'
	return `<footer class="page-footer landing-footer"><p>Cukup · Indonesian for “enough”. The dashboard never shows prompts or source code. ${syntheticDataNote}</p>
<p>Launched at IDSW 2026 · <a href="https://www.zainfathoni.com/human-attention-is-all-you-need.html">View the talk slides</a></p></footer>`
}

/**
 * No autoplay, loop, or muted start: the visitor chooses to play. Captions are
 * available but off by default, because the video already shows every line.
 */
function explainerSection(durationLabel: string): string {
	return `<section id="explainer" aria-labelledby="explainer-title"><p class="eyebrow">Watch · ${durationLabel}</p><h2 id="explainer-title">Prefer to watch?</h2><div class="landing-prose"><p>A short narrated video explains why Cukup exists. Every spoken line is also on screen. The data is synthetic, and the illustrations show ideas, not Cukup features.</p><p class="landing-note">The video uses the earlier ten-minute grace rule. See the <a href="#working-time">current counting rules and thread settings</a> below.</p></div><figure class="landing-video"><video controls playsinline preload="metadata" width="1920" height="1080" poster="${EXPLAINER_ROUTES.poster}" aria-describedby="explainer-caption"><source src="${EXPLAINER_ROUTES.video}" type="video/mp4"><track kind="captions" srclang="en" label="English" src="${EXPLAINER_ROUTES.captions}"><p>Your browser cannot play this video. <a href="${EXPLAINER_ROUTES.transcript}">Read the transcript</a>.</p></video><figcaption id="explainer-caption">Cukup: enough · ${durationLabel} · narrated, with English captions. <a href="${EXPLAINER_ROUTES.transcript}">Read the transcript</a>.</figcaption></figure></section>`
}
