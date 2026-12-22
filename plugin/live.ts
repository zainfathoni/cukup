import type { ThreadState } from '@ampcode/plugin'
import type { LiveSignal } from '../service/types.ts'

type Turn = { message: string; start?: string; delivered: boolean; state: ThreadState; at: number }

export function liveTurns(read: (thread: string) => Promise<ThreadState>, send: (signals: LiveSignal[]) => Promise<void>,
	now: () => number, interval = 60_000) {
	const turns = new Map<string, Turn>()
	let timer: ReturnType<typeof setTimeout> | undefined
	let checking = false

	function schedule() {
		const running = [...turns.values()].some(turn => turn.delivered && turn.state === 'running')
		if (!running && timer) {
			clearTimeout(timer)
			timer = undefined
		} else if (running && !timer && !checking) {
			timer = setTimeout(tick, interval)
			timer.unref?.()
		}
	}

	async function tick() {
		timer = undefined
		checking = true
		const signals: LiveSignal[] = []
		const deadline = Promise.withResolvers<undefined>()
		const timeout = setTimeout(() => deadline.resolve(undefined), Math.min(interval, 5_000))
		await Promise.all([...turns].map(async ([thread, turn]) => {
			if (!turn.delivered || !turn.start || turn.state !== 'running') return
			const at = now()
			// A failed read is not a stop. Try again at the next normal interval.
			const state = await Promise.race([read(thread), deadline.promise]).catch(() => undefined)
			if (!state) return
			if (turns.get(thread) !== turn || turn.at > at || turn.state !== 'running') return
			turn.state = state
			turn.at = at
			if (state === 'running' || state === 'awaiting-approval') {
				signals.push({ start_id: turn.start, observed_ms: at, state })
			}
		}))
		clearTimeout(timeout)
		if (signals.length) await send(signals)
		checking = false
		schedule()
	}

	function transition(turn: Turn) {
		if (turn.delivered && turn.start && (turn.state === 'running' || turn.state === 'awaiting-approval')) {
			void send([{ start_id: turn.start, observed_ms: turn.at, state: turn.state }])
		}
		schedule()
	}

	return {
		begin(thread: string, message: string, state: ThreadState, at: number) {
			if (turns.get(thread)?.message !== message) turns.set(thread, { message, state, at, delivered: false })
		},
		recorded(thread: string, message: string, start: string) {
			const turn = turns.get(thread)
			if (turn?.message === message) turn.start = start
		},
		delivered(id: string) {
			for (const turn of turns.values()) {
				if (turn.start !== id || turn.delivered) continue
				turn.delivered = true
				// The start event itself confirms running. A recovered approval needs its own update.
				if (turn.state === 'awaiting-approval') transition(turn)
				else schedule()
			}
		},
		observe(thread: string, state: ThreadState, at: number) {
			const turn = turns.get(thread)
			if (!turn || state === turn.state || at < turn.at) return
			turn.state = state
			turn.at = at
			transition(turn)
		},
		end(thread: string, message: string) {
			if (turns.get(thread)?.message === message) turns.delete(thread)
			schedule()
		},
		dispose() { turns.clear(); schedule() },
	}
}
