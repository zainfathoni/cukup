import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { myTurns } from './claim-my-turns.ts'

const at = (ms: number) => new Date(ms).toISOString()
const prompt = (ms: number, user?: string) => ({ role: 'user', createdAt: at(ms),
	meta: { fromUserID: user, sentAt: ms }, content: [{ type: 'text' }] })
const reply = (ms: number, stopReason = 'end_turn') => ({ role: 'assistant', createdAt: at(ms),
	state: { type: 'complete', stopReason }, content: [] })

test('preview exports and counts only the requested saved account, even when another is active', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'cukup-claim-'))
	const id = 'T-00000000-0000-0000-0000-000000000001'
	const accounts = [
		{ active: true, email: 'first@example.test', userID: 'first' },
		{ active: false, email: 'second@example.test', userID: 'second' },
	]
	const thread = { id, creatorUserID: 'other', messages: [prompt(1, 'first'), reply(2), prompt(4, 'second'), reply(9)] }
	const received: unknown[] = []
	const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
		// The client clock is ahead. Grace must stop at the service snapshot.
		if (new URL(request.url).pathname === '/v1/time') return Response.json({ server_time: at(12) })
		const { claim } = await request.json()
		if (claim.turns.at(-1).until > 12) return Response.json({ error: 'invalid_request' }, { status: 400 })
		received.push(claim.turns)
		return Response.json({ revision: 'a'.repeat(64), turns: claim.turns, project: claim.project,
			configured: true, track: 'work', mode: 'normal', projectDelta: 0, workDelta: 0, playDelta: 0, delta: 0, previous: 0 })
	} })
	try {
		writeFileSync(join(dir, 'token'), 'x'.repeat(40), { mode: 0o600 })
		writeFileSync(join(dir, 'amp'), `#!/bin/sh
case "$*" in
  'account list --json') echo '${JSON.stringify({ accounts })}' ;;
  '--runner-account-email second@example.test threads export ${id}') echo '${JSON.stringify(thread)}' ;;
  *) exit 1 ;;
esac\n`, { mode: 0o700 })
		const child = Bun.spawn([process.execPath, join(import.meta.dir, 'claim-my-turns.ts'), 'preview', id, 'studio', 'second@example.test'], {
			env: { PATH: dir, CUKUP_SERVICE_URL: server.url.origin, CUKUP_TOKEN_FILE: join(dir, 'token') },
		})
		expect(await child.exited).toBe(0)
		expect(received).toEqual([[{ start: 4, end: 9, until: 12 }]])
	} finally {
		server.stop(true)
		rmSync(dir, { recursive: true, force: true })
	}
})

test('only direct completed turns qualify, with grace bounded by the next prompt and snapshot', () => {
	const thread = { id: 'shared', creatorUserID: 'other', messages: [
		prompt(1, 'other'), reply(2), prompt(3, 'me'), reply(4, 'tool_use'),
		{ role: 'user', createdAt: at(5), content: [{ type: 'tool_result' }] }, reply(6),
		prompt(9, 'other'), reply(10), prompt(11), reply(12),
		{ ...prompt(13, 'me'), meta: { fromUserID: 'me', sentAt: 13, fromExecutorThreadID: 'relay' } }, reply(14),
		prompt(15, 'me'), prompt(16, 'other'), reply(17), prompt(18, 'me'), reply(19), prompt(25, 'me'),
	] }
	expect(myTurns(thread, 'shared', 'me', 22)).toEqual({ skipped: 2, turns: [
		{ start: 3, end: 6, until: 9 }, { start: 18, end: 19, until: 22 },
	] })
	expect(() => myTurns(thread, 'shared', 'other', 30)).toThrow()
	expect(() => myTurns(thread, 'wrong', 'me', 30)).toThrow()
})

test('follow-ups keep the original start, and cancelled or truncated turns do not hide later work', () => {
	const thread = { id: 'shared', creatorUserID: 'other', messages: [
		prompt(1, 'me'), { ...reply(2), state: { type: 'cancelled', stopReason: '' } },
		prompt(3, 'me'), reply(4, 'tool_use'), prompt(5, 'me'), { role: 'info', createdAt: at(6), content: [] }, reply(7),
		prompt(8, 'me'), reply(9, 'max_tokens'), prompt(10, 'me'), reply(11),
		prompt(12, 'other'), prompt(13, 'me'), reply(14),
	] }
	expect(myTurns(thread, 'shared', 'me', 20)).toEqual({ skipped: 3, turns: [
		{ start: 3, end: 7, until: 8 }, { start: 10, end: 11, until: 12 },
	] })
})

test('only a completed result for an outstanding tool in this exchange extends the follow-up window', () => {
	const minute = 60_000
	const call = (time: number, id: string) => ({ ...reply(time, 'tool_use'), content: [{ type: 'tool_use', id }] })
	const result = (time: number, toolUseID?: string, status = 'done') => ({ role: 'user', createdAt: at(time),
		content: [{ type: 'tool_result', toolUseID, run: { status } }] })
	const cancelled = { ...reply(3), state: { type: 'cancelled', stopReason: 'tool_use' } }
	for (const { results, start } of [
		{ results: [result(10 * minute, 'current')], start: 4 },
		{ results: [result(10 * minute, 'old')], start: 20 * minute },
		{ results: [result(10 * minute)], start: 20 * minute },
		{ results: [result(10 * minute, 'current', 'cancelled')], start: 20 * minute },
		{ results: [result(10 * minute, 'current', 'error')], start: 20 * minute },
		{ results: [result(minute, 'current', 'error'), result(10 * minute, 'current')], start: 20 * minute },
		{ results: [result(minute, 'current'), result(10 * minute, 'current')], start: 20 * minute },
	]) {
		const messages = [prompt(1, 'me'), call(2, 'old'), cancelled, prompt(4, 'me'), call(5, 'current'),
			...results, prompt(20 * minute, 'me'), reply(21 * minute)]
		expect(myTurns({ id: 'shared', creatorUserID: 'other', messages }, 'shared', 'me', 21 * minute)).toEqual({
			skipped: start === 4 ? 1 : 2, turns: [{ start, end: 21 * minute, until: 21 * minute }],
		})
	}
})

test('a cancelled or interrupted exchange cannot extend a later claim', () => {
	const tool = reply(2, 'tool_use')
	const cancelled = { ...tool, state: { type: 'cancelled', stopReason: 'tool_use' } }
	const limit = 2 + 15 * 60_000
	const later = 8 * 60 * 60_000
	for (const { between, next, start } of [
		{ between: [cancelled], next: 3, start: 3 },
		{ between: [cancelled, { role: 'user', createdAt: at(3), content: [{ type: 'tool_result' }] }], next: 4, start: 4 },
		{ between: [tool], next: limit, start: 1 },
		{ between: [tool, { role: 'info', createdAt: at(limit), content: [] }], next: limit + 1, start: limit + 1 },
		{ between: [tool, { role: 'user', createdAt: at(later - 1), content: [{ type: 'tool_result' }] }], next: later, start: later },
		{ between: [], next: later, start: later },
	]) {
		const messages = [prompt(1, 'me'), ...between, prompt(next, 'me'), reply(next + 1)]
		expect(myTurns({ id: 'shared', creatorUserID: 'other', messages }, 'shared', 'me', next + 2)).toEqual({
			skipped: start === 1 ? 0 : 1, turns: [{ start, end: next + 1, until: next + 2 }],
		})
	}
})
