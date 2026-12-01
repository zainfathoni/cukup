import { Database } from 'bun:sqlite'
import { chmodSync } from 'node:fs'
import { SERVICE_TIMEZONE } from './config.ts'
import type { ServiceLogger } from './logger.ts'

type Change = 'activity' | 'day_off'
const day = new Intl.DateTimeFormat('sv-SE', { timeZone: SERVICE_TIMEZONE, dateStyle: 'short' })
const activityIntervalMs = 2 * 60 * 60_000
const clock = {
	now: Date.now,
	setTimeout: (run: () => void, ms: number) => setTimeout(run, ms),
	clearTimeout: (timer: ReturnType<typeof setTimeout> | undefined) => clearTimeout(timer),
}

export class SideviewWebhook {
	readonly #budget: Database
	readonly #url: URL
	readonly #authorization: string
	readonly #logger: ServiceLogger
	readonly #clock: typeof clock
	readonly #request: typeof fetch
	readonly #shutdown = new AbortController()
	#timer: ReturnType<typeof setTimeout> | undefined
	#pending: Change | undefined

	constructor(options: {
		setting: string
		databasePath: string
		logger: ServiceLogger
		clock?: typeof clock
		fetch?: typeof fetch
	}) {
		const [url, secret, extra] = options.setting.split('|')
		const endpoint = URL.parse(url ?? '')
		if (!endpoint || endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.hash ||
			!secret || !/^[a-f0-9]{64}$/.test(secret) || extra !== undefined) {
			throw new Error('Invalid CUKUP_SIDEVIEW_WEBHOOK configuration')
		}
		this.#url = endpoint
		this.#authorization = `Bearer ${secret}`
		this.#logger = options.logger
		this.#clock = options.clock ?? clock
		this.#request = options.fetch ?? fetch
		// Separate from the service schema so an older release can still open its database.
		const path = `${options.databasePath}.sideview-budget`
		this.#budget = new Database(path, { create: true, strict: true })
		try {
			chmodSync(path, 0o600)
			this.#budget.exec(`PRAGMA busy_timeout = 1000;
				CREATE TABLE IF NOT EXISTS daily_budget (
					day TEXT PRIMARY KEY, total INTEGER NOT NULL, activity INTEGER NOT NULL,
					last_attempt_ms INTEGER NOT NULL
				) STRICT;`)
		} catch (error) {
			this.#budget.close()
			throw error
		}
	}

	notify(change: Change): void {
		if (this.#shutdown.signal.aborted || this.#pending === 'day_off' || this.#pending === change) return
		// A priority signal also refreshes the activity totals that were waiting.
		this.#schedule(change, change === 'day_off' ? 1_000 : 10 * 60_000)
	}

	close(): void {
		this.#shutdown.abort()
		this.#clock.clearTimeout(this.#timer)
		this.#budget.close()
	}

	#schedule(change: Change, delay: number): void {
		this.#clock.clearTimeout(this.#timer)
		this.#pending = change
		this.#timer = this.#clock.setTimeout(() => {
			this.#pending = undefined
			void this.#send(change).catch(() => {
				if (!this.#shutdown.signal.aborted) this.#logger.error('sideview_webhook_failed', { change })
			})
		}, delay)
	}

	async #send(change: Change): Promise<void> {
		const now = this.#clock.now()
		const today = day.format(now)
		const reserve = this.#budget.transaction(() => {
			const used = this.#budget.query<{ total: number; activity: number; last_attempt_ms: number }, [string]>(
				'SELECT total, activity, last_attempt_ms FROM daily_budget WHERE day = ?',
			).get(today)
			if (used && (used.total >= 8 || (change === 'activity' && used.activity >= 6))) return null
			const delay = change === 'activity' && used ? used.last_attempt_ms + activityIntervalMs - now : 0
			if (delay > 0) return delay
			this.#budget.query(`INSERT INTO daily_budget VALUES (?, 1, ?, ?)
				ON CONFLICT (day) DO UPDATE SET total = total + 1,
				activity = activity + excluded.activity, last_attempt_ms = excluded.last_attempt_ms`,
			).run(today, Number(change === 'activity'), now)
			return 0
		})
		const delay = reserve.immediate()
		if (delay === null) return
		if (delay > 0) {
			this.#schedule(change, delay)
			return
		}

		// Charge each attempt before making it. A failed response may still have queued a wake.
		const response = await this.#request(this.#url, {
			method: 'POST',
			headers: {
				authorization: this.#authorization,
				'content-type': 'application/json',
				'idempotency-key': crypto.randomUUID(),
			},
			body: '{"type":"summary.changed"}',
			redirect: 'error',
			signal: AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(5_000)]),
		})
		await response.body?.cancel()
		if (!response.ok) throw new Error('Sideview webhook rejected the signal')
		this.#logger.info('sideview_webhook_accepted', { change })
	}
}
