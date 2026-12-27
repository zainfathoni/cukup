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
	expect(myTurns(thread, 'shared', 'me', 22)).toEqual([
		{ start: 3, end: 6, until: 9 }, { start: 18, end: 19, until: 22 },
	])
	expect(() => myTurns(thread, 'shared', 'other', 30)).toThrow()
	expect(() => myTurns(thread, 'wrong', 'me', 30)).toThrow()
})
