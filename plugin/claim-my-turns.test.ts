import { expect, test } from 'bun:test'
import { myTurns } from './claim-my-turns.ts'

const at = (ms: number) => new Date(ms).toISOString()
const prompt = (ms: number, user?: string) => ({ role: 'user', createdAt: at(ms),
	meta: { fromUserID: user, sentAt: ms }, content: [{ type: 'text' }] })
const reply = (ms: number, stopReason = 'end_turn') => ({ role: 'assistant', createdAt: at(ms),
	state: { type: 'complete', stopReason }, content: [] })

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
