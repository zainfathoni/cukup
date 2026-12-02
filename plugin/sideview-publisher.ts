import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { CUKUP_OIDC_AUDIENCE } from './auth.ts'
import { CukupServiceClient, isDailyActivity, isWorkweek } from './protocol.ts'

const exec = promisify(execFile)
const tracks = ['work', 'play', 'all'] as const
const jakartaDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta', dateStyle: 'short' })
const marker = /^const snapshot = ([^\r\n]+)$/gm
const timelineMarker = /^const timeline = ([^\r\n]+)$/gm
const workweekMarker = /^const workweek = ([^\r\n]+)$/gm
const sideview = 'sideviews/cukup-preview/sideview.html'

type PublishStage = 'checkout' | 'identity' | 'summary' | 'snapshot' | 'commit' | 'verify' | 'push' | 'cancelled'

export class SideviewPublishError extends Error {
	constructor(readonly stage: PublishStage) {
		super(`Cukup Sideview: ${stage}`)
	}
}

export function publishProductionSideview(signal: AbortSignal) {
	return publishSideviewSnapshot({
		remote: 'https://ampcode.com/git/@zainfathoni/-/plugins',
		serviceURL: 'https://api.cukup.dev',
		async getToken(signal) {
			const { stdout } = await exec('amp', ['orb', 'id-token', '--audience', CUKUP_OIDC_AUDIENCE], {
				signal, killSignal: 'SIGKILL',
			})
			return stdout.trim()
		},
	}, signal)
}

type PublishOptions = {
	remote: string
	serviceURL: string
	getToken: (signal: AbortSignal) => Promise<string>
	checkoutRoot?: string
}

export async function publishSideviewSnapshot(options: PublishOptions, signal: AbortSignal) {
	const attempt = () => publishFromFreshCheckout(options, signal)
	const first = await attempt()
	// A daily reconciliation push may win the race. Re-clone and re-read service data once;
	// never rebase or replay a stale snapshot. Persistent failure falls back to reconciliation.
	if (first !== 'raced') return first
	const second = await attempt()
	if (second === 'raced') throw new SideviewPublishError('push')
	return second
}

async function publishFromFreshCheckout(
	{ remote, serviceURL, getToken, checkoutRoot = tmpdir() }: PublishOptions,
	signal: AbortSignal,
): Promise<'published' | 'unchanged' | 'raced'> {
	let stage: PublishStage = 'checkout'
	let checkout: string | undefined
	const reads = new AbortController()
	try {
		signal.throwIfAborted()
		const cwd = checkout = await mkdtemp(join(await realpath(checkoutRoot), 'cukup-sideview-'))
		const git = (...args: string[]) => {
			signal.throwIfAborted()
			return exec('git', ['-c', 'http.followRedirects=false', ...args], {
				cwd, signal, killSignal: 'SIGKILL', env: { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0' },
			})
		}
		await git('clone', '--quiet', '--branch', 'main', '--single-branch', '--', remote, '.')
		const base = (await git('rev-parse', 'HEAD')).stdout.trim()

		stage = 'snapshot'
		const file = join(cwd, sideview)
		if (await realpath(file) !== file) throw new Error('Expected a regular Sideview path')
		const before = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file, { signal }))
		if ((await git('cat-file', 'blob', `${base}:${sideview}`)).stdout !== before) {
			throw new Error('Unexpected checkout transformation')
		}
		const matches = [...before.matchAll(marker)]
		const timelines = [...before.matchAll(timelineMarker)]
		const workweeks = [...before.matchAll(workweekMarker)]
		if (matches.length !== 1 || timelines.length > 1 || workweeks.length > 1) throw new Error('Unexpected snapshot markers')

		stage = 'identity'
		const token = await getToken(signal)
		if (!token || /\s/.test(token)) throw new Error('Invalid identity token')
		stage = 'summary'
		const client = new CukupServiceClient(serviceURL, (url, init) => fetch(url, {
			...init,
			redirect: 'error',
			signal: AbortSignal.any([signal, reads.signal, ...(init.signal ? [init.signal] : [])]),
		}))
		const summaries = await Promise.all(tracks.map((track) =>
			client.fetchTrackSummary(token, track, timelines.length === 1 || (track === 'work' && workweeks.length === 1))))
		const times = summaries.map(({ as_of }) => Date.parse(as_of))
		const earliest = Math.min(...times)
		const day = jakartaDay.format(earliest)
		if (Math.max(...times) - earliest > 60_000 || times.some((time) => jakartaDay.format(time) !== day)) {
			throw new Error('Inconsistent summary period')
		}
		const readings = summaries.map(({ daily, weekly }) => [daily, weekly].map((period) => [
			period.worked_minutes, period.target_minutes,
			'upper_limit_minutes' in period ? period.upper_limit_minutes : null, period.status,
		]))

		stage = 'snapshot'
		const [, json] = matches[0]!
		const previous: unknown = JSON.parse(json!)
		if (!Array.isArray(previous) || previous.length !== 2) throw new Error('Invalid snapshot')
		const [previousTime, previousReadings] = previous
		let after = before
		let replaceReadings = true
		if (previousTime !== null || previousReadings !== null) {
			const timestamp = typeof previousTime === 'string' ? Date.parse(previousTime) : NaN
			if (!Number.isFinite(timestamp) || !Array.isArray(previousReadings)) throw new Error('Invalid snapshot')
			if (timestamp >= earliest) return 'unchanged'
			replaceReadings = jakartaDay.format(timestamp) !== day || JSON.stringify(previousReadings) !== JSON.stringify(readings)
		}
		if (replaceReadings) {
			after = after.replace(marker, `const snapshot = ${JSON.stringify([new Date(earliest).toISOString(), readings])}`)
		}
		if (timelines[0]) {
			const activity = summaries.map(({ daily_activity }) => daily_activity)
			// A separate marker lets the legacy totals-only reconciliation leave this data intact.
			const previous: unknown = JSON.parse(timelines[0][1]!)
			if (previous !== null && (!Array.isArray(previous) || previous.length !== 2 ||
				typeof previous[0] !== 'string' || !Number.isFinite(Date.parse(previous[0])) ||
				!Array.isArray(previous[1]) || previous[1].length !== tracks.length ||
				!previous[1].every(isDailyActivity))) throw new Error('Invalid timeline snapshot')
			if (previous === null || (Date.parse(previous[0]) < earliest &&
				(jakartaDay.format(Date.parse(previous[0])) !== day || JSON.stringify(previous[1]) !== JSON.stringify(activity)))) {
				after = after.replace(timelineMarker, `const timeline = ${JSON.stringify([new Date(earliest).toISOString(), activity])}`)
			}
		}
		const workweek = summaries[0]!.workweek
		if (workweeks[0] && workweek !== undefined) {
			const previous: unknown = JSON.parse(workweeks[0][1]!)
			if (previous !== null && (!Array.isArray(previous) || previous.length !== 2 ||
				typeof previous[0] !== 'string' || !Number.isFinite(Date.parse(previous[0])) || !isWorkweek(previous[1]))) {
				throw new Error('Invalid working week snapshot')
			}
			if (previous === null || (Date.parse(previous[0]) < earliest &&
				(jakartaDay.format(Date.parse(previous[0])) !== day || previous[1] !== workweek))) {
				after = after.replace(workweekMarker, `const workweek = ${JSON.stringify([new Date(earliest).toISOString(), workweek])}`)
			}
		}
		if (after === before) return 'unchanged'
		await writeFile(file, after, { signal })

		stage = 'commit'
		await git('add', '--', sideview)
		await git('commit', '-S', '-m', 'Refresh Cukup Sideview snapshot')
		stage = 'verify'
		const commit = (await git('rev-parse', 'HEAD')).stdout.trim()
		await git('verify-commit', commit)
		if ((await git('rev-list', '--parents', '-n', '1', commit)).stdout.trim() !== `${commit} ${base}` ||
			(await git('diff', '--name-only', '--no-renames', base, commit)).stdout.trim() !== sideview ||
			(await git('show', `${commit}:${sideview}`)).stdout !== after ||
			(await git('diff', '--summary', '--no-renames', base, commit)).stdout !== '') {
			throw new Error('Commit does not match expected snapshot-only change')
		}

		stage = 'push'
		try {
			await git('push', '--porcelain', '--', remote, `${commit}:refs/heads/main`)
		} catch (error) {
			if (!signal.aborted && typeof error === 'object' && error !== null && 'stdout' in error &&
				typeof error.stdout === 'string' && /\[rejected\] \((fetch first|non-fast-forward)\)$/m.test(error.stdout)) {
				return 'raced'
			}
			throw error
		}
		return 'published'
	} catch {
		throw new SideviewPublishError(signal.aborted ? 'cancelled' : stage)
	} finally {
		reads.abort()
		if (checkout) await rm(checkout, { force: true, recursive: true })
	}
}
