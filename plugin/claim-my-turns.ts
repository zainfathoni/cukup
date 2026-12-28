import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { IDLE_GRACE_MS, SERVICE_TIMEZONE } from '../service/config.ts'
import type { Claim, ClaimedTurn, claimPreview } from '../service/claims.ts'
import { createFileTokenProvider } from './auth.ts'
import { isProjectSlug } from './project.ts'
import { CukupServiceClient, validateServiceURL, REQUEST_TIMEOUT_MS } from './protocol.ts'
import { countingThreadId, threadCountingKey } from './store.ts'

type AmpExport = {
	id: string; creatorUserID: string
	messages: Array<{
		role: string; createdAt: string
		meta?: { fromUserID?: string; fromExecutorThreadID?: string; fromRequesterUserID?: string;
			fromToolUseID?: string; threadSend?: unknown; sentAt?: number }
		content: Array<{ type: string; hidden?: boolean; id?: string; toolUseID?: string; run?: { status?: string } }>
		state?: { type: string; stopReason?: string }
	}>
}

export function myTurns(thread: AmpExport, id: string, user: string, cutoff: number) {
	if (thread.id !== id || !user || !thread.creatorUserID || thread.creatorUserID === user) {
		throw new Error('Select a shared thread that another account owns.')
	}
	const turns: ClaimedTurn[] = []
	let skipped = 0
	let pending = 0
	let idle = true
	let start: number | undefined
	let followUpUntil = 0
	const outstanding = new Set<string>()
	let last = 0
	for (const { role, createdAt, meta, content, state } of thread.messages) {
		const time = Date.parse(createdAt)
		if (!Number.isFinite(time) || time < last) throw new Error('Cannot verify the message order.')
		last = time
		if (role === 'info') continue
		if (role === 'user' && !meta?.fromUserID && !meta?.sentAt && content.length &&
			content.every(part => part.type === 'tool_result')) {
			// Consume every result in a batch, even after the first match.
			for (const { toolUseID, run } of content) {
				if (toolUseID && outstanding.delete(toolUseID) && run?.status === 'done' && time <= followUpUntil) {
					followUpUntil = time + IDLE_GRACE_MS
				}
			}
			continue
		}
		if (role === 'assistant' && (state?.type === 'complete' || state?.type === 'cancelled')) {
			if (state.type === 'complete' && state.stopReason === 'tool_use') {
				if (start !== undefined && time <= followUpUntil) {
					followUpUntil = time + IDLE_GRACE_MS
					for (const part of content) {
						if (part.type === 'tool_use' && typeof part.id === 'string' && part.id) outstanding.add(part.id)
					}
				}
				idle = false
				continue
			}
			if (state.type === 'complete' && state.stopReason === 'end_turn' && start !== undefined && time > start && time <= cutoff) {
				turns.push({ start, end: time, until: Math.min(cutoff, time + IDLE_GRACE_MS) })
				skipped -= pending
			}
			idle = true
			start = undefined
		} else {
			const previous = turns.at(-1)
			if (previous) previous.until = Math.min(previous.until, time)
			const direct = role === 'user' && meta?.fromUserID === user && !meta.fromExecutorThreadID &&
				!meta.fromRequesterUserID && !meta.fromToolUseID && !meta.threadSend
			if (direct) skipped++
			// Keep the first prompt only while every follow-up has the same verified author.
			if (direct && meta.sentAt === time && content.some(part => part.type === 'text' && !part.hidden) &&
				(idle || start !== undefined)) {
				if (idle || time > followUpUntil) {
					outstanding.clear()
					start = time
					pending = 0
				}
				followUpUntil = time + IDLE_GRACE_MS
				pending++
			} else start = undefined
			idle = false
		}
	}
	return { turns, skipped }
}

function ampJSON(...args: string[]) {
	const result = Bun.spawnSync(['amp', ...args], { stdout: 'pipe', stderr: 'ignore', timeout: 60_000 })
	if (result.success) {
		try { return JSON.parse(result.stdout.toString()) } catch { /* Do not print export fragments. */ }
	}
	throw new Error('Cannot read Amp data. Check the saved account and thread access.')
}

async function main([action, input, project, email, ...extra]: string[]) {
	if (!input || extra.length || (action === 'undo' ? project !== undefined :
		!['preview', 'backfill'].includes(action) || !project || !isProjectSlug(project))) {
		throw new Error('Usage: bun run claim-my-turns preview|backfill <thread> <project-slug> [account-email], or undo <thread>')
	}
	const id = countingThreadId(input, '')
	const key = threadCountingKey(id)
	const url = new URL('/v1/turn-claims', validateServiceURL(process.env.CUKUP_SERVICE_URL ?? ''))
	const token = await createFileTokenProvider(process.env.CUKUP_TOKEN_FILE || join(homedir(), '.config', 'cukup', 'token')).getToken()
	let claim: Claim | null = null
	if (action !== 'undo') {
		const accounts: { active: boolean; email: string; userID: string }[] = ampJSON('account', 'list', '--json').accounts
		const matches = accounts.filter(a => email ? a.email === email : a.active)
		if (matches.length !== 1 || !matches[0].userID || !matches[0].email) throw new Error('Select one saved Amp account.')
		const account = matches[0]
		const { serverTimeMs: cutoff } = await new CukupServiceClient(url.origin).sampleTime(token).catch(() => {
			throw new Error('Cannot verify the Cukup service time. Check service access and try again.')
		})
		const thread = ampJSON('--runner-account-email', account.email, 'threads', 'export', id)
		const { turns, skipped } = myTurns(thread, id, account.userID, cutoff)
		console.log(`Direct prompts skipped: ${skipped}.`)
		if (!turns.length) throw new Error('No unambiguous completed turns from this account. Nothing changed.')
		claim = { project, turns, account: createHash('sha256').update(`${key}\0${account.userID}`).digest('hex') }
	}
	async function send(revision?: string) {
		const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: JSON.stringify({ key, claim, revision }) })
		if (response.status === 409) throw new Error('Claim conflict. Check the account, project and history. Preview again.')
		if (!response.ok) throw new Error(`Claim request failed (${response.status}). Check service access and version.`)
		return await response.json() as ReturnType<typeof claimPreview>
	}
	const preview = await send()
	if (!/^[a-f0-9]{64}$/.test(preview.revision) || ![preview.projectDelta, preview.workDelta, preview.playDelta, preview.delta].every(Number.isSafeInteger)) {
		throw new Error('Invalid claim preview. Check the service version.')
	}
	if (!preview.turns.length) return console.log('No claim to undo.')
	const clock = new Intl.DateTimeFormat('sv-SE', { timeZone: SERVICE_TIMEZONE, dateStyle: 'short', timeStyle: 'medium' })
	console.log(`${id} • ${preview.project} (${preview.track}) • ${preview.mode} • ${SERVICE_TIMEZONE}`)
	if (!preview.configured) console.warn('Unlisted project. Check the spelling. Cukup counts it as Play.')
	console.log(`Previously claimed: ${preview.previous}. Turns to ${action === 'undo' ? 'remove' : 'backfill'}: ${preview.turns.length}.`)
	for (const { start, end, until } of preview.turns) {
		const grace = preview.mode === 'normal' ? until - end : 0
		console.log(`${clock.format(start)} to ${clock.format(end)}: ${(end - start) / 1000}s + ${grace / 1000}s grace`)
	}
	console.log(`Net change after overlap: ${preview.project} ${preview.projectDelta / 1000}s • Work ${preview.workDelta / 1000}s • Play ${preview.playDelta / 1000}s • All ${preview.delta / 1000}s`)
	if (action === 'preview') return
	if (!process.stdin.isTTY || prompt(`Type ${action} to confirm`) !== action) return console.log('Nothing changed.')
	await send(preview.revision)
	console.log(action === 'undo' ? 'Removed this thread’s claim.' : 'Saved this thread’s claim.')
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
	console.error(error instanceof Error && error.name === 'Error' ? error.message : 'Cannot confirm the claim. Check the preview again.')
	process.exitCode = 1
})
