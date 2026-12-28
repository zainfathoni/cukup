import { Database } from 'bun:sqlite'
import type { ActivityRequest, Subscription } from './live-activity.ts'
import { createHash, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { jakartaDate, parseGroups, validPlayDefaults, type ProjectGroups, type ProjectRules } from './groups.ts'
import { planDaysOff } from './days-off.ts'
import { claimEvents, claimPreview, type Claim } from './claims.ts'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { generateBearerToken, hashBearerToken, type IssuedToken } from './auth.ts'
import { MAX_CLOCK_SKEW_MS, defaultServiceDatabasePath } from './config.ts'
import { LIVE_HISTORY_MS, LIVE_TTL_MS, type LiveSignal } from './types.ts'
import type {
	AttributedStoredWorkEvent,
	CountingMode,
	ExecutorBindingOutcome,
	IngestOutcome,
	Principal,
	StoredWorkEvent,
	TargetOverride,
	ThreadSession,
	WorkEvent,
} from './types.ts'

const DATABASE_VERSION = 4

const EXECUTOR_LABEL_CHECK = `
	CHECK (
		executor_label IS NULL OR (
			length(executor_label) BETWEEN 1 AND 253 AND
			executor_label = lower(executor_label) AND
			executor_label NOT GLOB '*[^a-z0-9.-]*' AND
			executor_label NOT GLOB '.*' AND executor_label NOT GLOB '*.' AND
			executor_label NOT GLOB '-*' AND executor_label NOT GLOB '*-' AND
			executor_label NOT GLOB '*..*' AND
			executor_label NOT GLOB '*.-*' AND executor_label NOT GLOB '*-.*' AND
			executor_label NOT IN ('amp-orb', 'unassigned-executor')
		)
	)`

const EVENTS_V2_TABLE = `
	CREATE TABLE events (
		event_id TEXT PRIMARY KEY,
		schema_version INTEGER NOT NULL CHECK (schema_version IN (1, 2)),
		project_slug TEXT,
		source_instance TEXT NOT NULL REFERENCES source_owners(source_instance),
		source_sequence INTEGER NOT NULL CHECK (source_sequence >= 1),
		session_id TEXT NOT NULL,
		kind TEXT NOT NULL CHECK (kind IN ('agent.start', 'agent.end')),
		occurred_at TEXT NOT NULL,
		occurred_at_ms INTEGER NOT NULL,
		monotonic_duration_ms INTEGER CHECK (monotonic_duration_ms IS NULL OR monotonic_duration_ms >= 0),
		received_at TEXT NOT NULL,
		received_at_ms INTEGER NOT NULL,
		CHECK (
			(schema_version = 1 AND project_slug IS NULL) OR
			(schema_version = 2 AND (
				project_slug IS NULL OR (
					length(project_slug) BETWEEN 1 AND 64 AND
					project_slug = lower(project_slug) AND
					project_slug NOT GLOB '*[^a-z0-9-]*' AND
					project_slug NOT GLOB '-*' AND project_slug NOT GLOB '*-' AND
					project_slug NOT GLOB '*--*'
				)
			))
		),
		UNIQUE (source_instance, source_sequence)
	) STRICT`

const TARGET_OVERRIDES_V4_TABLE = `
	CREATE TABLE target_overrides (
		date TEXT PRIMARY KEY CHECK (
			length(date) = 10 AND
			date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
		),
		target_minutes INTEGER NOT NULL CHECK (target_minutes IN (0, 240)),
		created_at TEXT NOT NULL,
		updated_at TEXT NOT NULL
	) STRICT`

type EventRow = {
	schemaVersion: 1 | 2
	projectSlug: string | null
	eventId: string
	sourceInstance: string
	sourceSequence: number
	sessionId: string
	kind: 'agent.start' | 'agent.end'
	occurredAt: string
	occurredAtMs: number
	monotonicDurationMs: number | null
	receivedAt: string
	receivedAtMs: number
}

type AttributedEventRow = EventRow & { executorLabel: string; threadKey: string | null }
type SourceOwnerRow = { ownerKind: 'bearer' | 'oidc'; ownerId: string | null }

function scopedId(namespace: string, id: string) {
	return createHash('sha256').update(`${namespace}:${id}`).digest('hex')
}

export class ServiceStore {
	readonly #database: Database
	readonly liveHistorySince = Date.now()
	readonly #signals = new Map<string, LiveSignal>()

	liveSignal(startId: string) {
		return this.#signals.get(startId)
	}

	observe(principal: Principal, signals: LiveSignal[], now: number) {
		for (const [id, signal] of this.#signals) {
			if (now - signal.observed_ms >= LIVE_HISTORY_MS) this.#signals.delete(id)
		}
		for (const signal of signals) {
			const { contributor } = principal
			const id = contributor ? scopedId(contributor.namespace, signal.start_id) : signal.start_id
			if (now - signal.observed_ms >= LIVE_TTL_MS || signal.observed_ms > now + 10_000 ||
				(this.#signals.get(id)?.observed_ms ?? 0) >= signal.observed_ms) continue
			const start = this.#eventById(id)
			if (start?.kind !== 'agent.start' || (contributor && start.projectSlug !== contributor.alias)) continue
			const owner = this.#database.query<SourceOwnerRow, [string]>(
				'SELECT owner_kind AS ownerKind, owner_id AS ownerId FROM source_owners WHERE source_instance = ?',
			).get(start.sourceInstance)
			if (owner && principalOwns(owner, principal)) {
				this.#signals.set(id, { ...signal, start_id: id, observed_ms: Math.min(now, signal.observed_ms) })
			}
		}
	}

	constructor(path = defaultServiceDatabasePath(), private readonly runnerAliases: ReadonlyMap<string, string> = new Map()) {
		const directory = dirname(path)
		mkdirSync(directory, { recursive: true, mode: 0o700 })
		chmodSync(directory, 0o700)
		this.#database = new Database(path, { create: true, strict: true })
		chmodSync(path, 0o600)
		this.#database.exec('PRAGMA busy_timeout = 5000')
		this.#database.exec('PRAGMA foreign_keys = ON')
		this.#database.exec('PRAGMA journal_mode = WAL')
		try {
			this.#migrate()
			this.#migrateThreadCounting()
			this.#database.exec(`CREATE TABLE IF NOT EXISTS turn_claims (
				thread_key TEXT PRIMARY KEY, body TEXT NOT NULL, received_ms INTEGER NOT NULL
			) STRICT`)
			// An older service must never find a runner token in the owner credential table.
			this.#database.exec(`CREATE TABLE IF NOT EXISTS runner_credentials (
				token_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
				machine TEXT NOT NULL, created_at TEXT NOT NULL, revoked_at TEXT
			) STRICT;
			CREATE UNIQUE INDEX IF NOT EXISTS active_runner ON runner_credentials(binding, machine) WHERE revoked_at IS NULL;
			CREATE TABLE IF NOT EXISTS runner_sources (
				source_instance TEXT PRIMARY KEY REFERENCES source_owners(source_instance), machine TEXT NOT NULL
			) STRICT;`)
			this.#database.exec(`CREATE TABLE IF NOT EXISTS project_groups (
				singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL, body TEXT NOT NULL
			)`)
			this.#database.exec(`CREATE TABLE IF NOT EXISTS play_defaults (
				singleton INTEGER PRIMARY KEY CHECK (singleton = 1), soft INTEGER NOT NULL, upper INTEGER NOT NULL
			)`)
			this.#database.exec(`CREATE TABLE IF NOT EXISTS dashboard_phone (
				singleton INTEGER PRIMARY KEY CHECK (singleton = 1), owner TEXT NOT NULL,
				credential_hash TEXT NOT NULL, code_expires_ms INTEGER
			);
			CREATE UNIQUE INDEX IF NOT EXISTS phone_identity ON dashboard_phone(credential_hash);
			CREATE TABLE IF NOT EXISTS live_activities (
				phone TEXT NOT NULL REFERENCES dashboard_phone(credential_hash) ON DELETE CASCADE,
				activity_id TEXT NOT NULL, token TEXT, track TEXT, environment TEXT,
				expires_ms INTEGER NOT NULL, ended INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY(phone, activity_id)
			) STRICT;
			CREATE TRIGGER IF NOT EXISTS replace_phone BEFORE UPDATE OF credential_hash ON dashboard_phone
			BEGIN DELETE FROM live_activities WHERE phone = OLD.credential_hash; END;`)
		} catch (error) {
			this.#database.close()
			throw error
		}
	}

	phoneState(owner: string, nowMs: number): 'connected' | 'pending' | 'disconnected' {
		const row = this.#database.query<{ code_expires_ms: number | null }, [string]>(
			'SELECT code_expires_ms FROM dashboard_phone WHERE owner = ?',
		).get(owner)
		if (!row) return 'disconnected'
		if (row.code_expires_ms === null) return 'connected'
		return row.code_expires_ms > nowMs ? 'pending' : 'disconnected'
	}

	issuePhoneCode(owner: string, nowMs: number): string | undefined {
		const code = randomBytes(16).toString('base64url')
		const result = this.#database.query(`INSERT INTO dashboard_phone VALUES (1, ?, ?, ?)
			ON CONFLICT(singleton) DO UPDATE SET owner = excluded.owner,
			credential_hash = excluded.credential_hash, code_expires_ms = excluded.code_expires_ms
			WHERE owner != excluded.owner OR code_expires_ms IS NOT NULL`)
			.run(owner, hashBearerToken(code), nowMs + 5 * 60_000)
		return result.changes ? code : undefined
	}

	connectPhone(owner: string, code: string, nowMs: number): string | undefined {
		const token = `cukup_phone_${randomBytes(32).toString('base64url')}`
		// Consume the code and activate the token in one write, even across service processes.
		const result = this.#database.query(`UPDATE dashboard_phone SET credential_hash = ?, code_expires_ms = NULL
			WHERE owner = ? AND credential_hash = ? AND code_expires_ms > ?`)
			.run(hashBearerToken(token), owner, hashBearerToken(code), nowMs)
		return result.changes ? token : undefined
	}

	authenticatePhone(owner: string, token: string): boolean {
		return Boolean(this.#database.query(`SELECT 1 FROM dashboard_phone
			WHERE owner = ? AND credential_hash = ? AND code_expires_ms IS NULL`).get(owner, hashBearerToken(token)))
	}

	disconnectPhone(owner: string): void {
		this.#database.query('DELETE FROM dashboard_phone WHERE owner = ?').run(owner)
	}

	changeActivity(owner: string, bearer: string, request: ActivityRequest, now: number): boolean {
		// Check the pairing in the write. The phone can disconnect while the body arrives.
		const registration = request.action === 'register' ? request : undefined
		const result = this.#database.query(`INSERT INTO live_activities
			SELECT credential_hash, ?, ?, ?, ?, ?, ? FROM dashboard_phone
			WHERE owner = ? AND credential_hash = ? AND code_expires_ms IS NULL
			ON CONFLICT(phone, activity_id) DO UPDATE SET
				token = CASE WHEN excluded.ended THEN NULL WHEN live_activities.ended THEN live_activities.token ELSE excluded.token END,
				track = CASE WHEN live_activities.ended THEN live_activities.track ELSE excluded.track END,
				environment = CASE WHEN live_activities.ended THEN live_activities.environment ELSE excluded.environment END,
				ended = MAX(live_activities.ended, excluded.ended)`)
			.run(request.activity_id, registration?.token ?? null, registration?.track ?? null,
				registration?.environment ?? null, now + 8 * 60 * 60_000, registration ? 0 : 1, owner, hashBearerToken(bearer))
		return result.changes === 1
	}

	activities(owner: string, now: number): Subscription[] {
		this.#database.query('DELETE FROM live_activities WHERE expires_ms <= ?').run(now)
		return this.#database.query<Subscription, [string]>(`SELECT a.* FROM live_activities a
			JOIN dashboard_phone p ON a.phone = p.credential_hash WHERE p.owner = ? AND a.token IS NOT NULL`).all(owner)
	}

	finishActivity(activity: Subscription, outcome: 'ending' | 'ended' | 'invalid'): void {
		this.#database.query(`UPDATE live_activities SET ended = MAX(ended, ?), token = ?
			WHERE phone = ? AND activity_id = ? AND token = ?`)
			.run(outcome === 'invalid' ? 0 : 1, outcome === 'ending' ? activity.token : null,
				activity.phone, activity.activity_id, activity.token)
	}

	issueRunner(binding: string, machine: string, replace?: string): IssuedToken {
		const issued = generateBearerToken(binding)
		const at = new Date().toISOString()
		this.#database.transaction(() => {
			if (replace && !this.#database.query(`UPDATE runner_credentials SET revoked_at = ?
				WHERE token_id = ? AND binding = ? AND machine = ? AND revoked_at IS NULL`)
				.run(at, replace, binding, machine).changes) throw new Error('Active runner credential not found')
			this.#database.query(`INSERT INTO runner_credentials (token_id, token_hash, binding, machine, created_at)
				VALUES (?, ?, ?, ?, ?)`).run(issued.tokenId, issued.tokenHash, binding, machine, at)
		}).immediate()
		return issued
	}

	revokeRunner(tokenId: string): boolean {
		return this.#database.query('UPDATE runner_credentials SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL')
			.run(new Date().toISOString(), tokenId).changes === 1
	}

	listRunners() {
		return this.#database.query<{ binding: string; token_id: string; machine: string; created_at: string; revoked_at: string | null }, []>(
			'SELECT binding, token_id, machine, created_at, revoked_at FROM runner_credentials ORDER BY created_at',
		).all().map(row => ({ ...row, alias: this.runnerAliases.get(row.binding) ?? null }))
	}

	authenticateRunner(token: string): Principal | undefined {
		const row = this.#database.query<{ binding: string; machine: string }, [string]>(
			'SELECT binding, machine FROM runner_credentials WHERE token_hash = ? AND revoked_at IS NULL',
		).get(hashBearerToken(token))
		if (!row) return undefined
		const alias = this.runnerAliases.get(row.binding)
		if (!alias) return undefined
		return { kind: 'runner', machine: row.machine, contributor: { alias, namespace: `runner:${row.binding}:${row.machine}` } }
	}

	issueBearer(nowMs = Date.now(), issued = generateBearerToken()): IssuedToken {
		this.#database
			.query(
				`INSERT INTO auth_tokens (token_id, token_hash, created_at)
				 VALUES (?, ?, ?)`,
			)
			.run(issued.tokenId, issued.tokenHash, new Date(nowMs).toISOString())
		return issued
	}

	rotateBearer(tokenId: string, nowMs = Date.now(), issued = generateBearerToken()): IssuedToken {
		const rotate = this.#database.transaction(() => {
			const current = this.#database
				.query<{ tokenId: string; executorLabel: string | null }, [string]>(
					`SELECT token_id AS tokenId, executor_label AS executorLabel FROM auth_tokens
					 WHERE token_id = ? AND revoked_at IS NULL`,
				)
				.get(tokenId)
			if (!current) throw new Error('Active bearer credential not found')
			const at = new Date(nowMs).toISOString()
			this.#database
				.query(
					`UPDATE auth_tokens SET revoked_at = ?
					 WHERE token_id = ? AND revoked_at IS NULL`,
				)
				.run(at, tokenId)
			this.#database
				.query(
					`INSERT INTO auth_tokens (token_id, token_hash, created_at, executor_label)
					 VALUES (?, ?, ?, ?)`,
				)
				.run(issued.tokenId, issued.tokenHash, at, current.executorLabel)
			this.#database
				.query(`UPDATE auth_tokens SET replaced_by = ? WHERE token_id = ?`)
				.run(issued.tokenId, tokenId)
			this.#database
				.query(`UPDATE source_owners SET owner_id = ? WHERE owner_kind = 'bearer' AND owner_id = ?`)
				.run(issued.tokenId, tokenId)
		})
		rotate.immediate()
		return issued
	}

	revokeBearer(tokenId: string, nowMs = Date.now()): boolean {
		const result = this.#database
			.query(
				`UPDATE auth_tokens SET revoked_at = ?
				 WHERE token_id = ? AND revoked_at IS NULL`,
			)
			.run(new Date(nowMs).toISOString(), tokenId)
		return result.changes === 1
	}

	authenticateBearer(token: string): Principal | undefined {
		const row = this.#database
			.query<{ tokenId: string }, [string]>(
				`SELECT token_id AS tokenId FROM auth_tokens
				 WHERE token_hash = ? AND revoked_at IS NULL`,
			)
			.get(hashBearerToken(token))
		return row ? { kind: 'bearer', tokenId: row.tokenId } : undefined
	}

	bindExecutorLabel(tokenId: string, executorLabel: string): ExecutorBindingOutcome {
		const bind = this.#database.transaction((): ExecutorBindingOutcome => {
			const current = this.#database
				.query<{ executorLabel: string | null }, [string]>(
					`SELECT executor_label AS executorLabel FROM auth_tokens
					 WHERE token_id = ? AND revoked_at IS NULL`,
				)
				.get(tokenId)
			if (!current) return { outcome: 'conflict' }
			if (current.executorLabel === executorLabel) {
				return { outcome: 'bound', executorLabel }
			}
			if (current.executorLabel !== null) return { outcome: 'conflict' }
			const claimed = this.#database
				.query<{ value: number }, [string, string]>(
					`SELECT 1 AS value FROM auth_tokens
					 WHERE executor_label = ? AND revoked_at IS NULL AND token_id <> ?`,
				)
				.get(executorLabel, tokenId)
			if (claimed) return { outcome: 'conflict' }
			this.#database
				.query(
					`UPDATE auth_tokens SET executor_label = ?
					 WHERE token_id = ? AND revoked_at IS NULL AND executor_label IS NULL`,
				)
				.run(executorLabel, tokenId)
			return { outcome: 'bound', executorLabel }
		})
		return bind.immediate()
	}

	listBearerMetadata(): Array<{
		tokenId: string
		createdAt: string
		revokedAt: string | null
		replacedBy: string | null
		executorLabel: string | null
	}> {
		return this.#database
			.query<
				{
					tokenId: string
					createdAt: string
					revokedAt: string | null
					replacedBy: string | null
					executorLabel: string | null
				},
				[]
			>(
				`SELECT token_id AS tokenId, created_at AS createdAt,
				        revoked_at AS revokedAt, replaced_by AS replacedBy,
				        executor_label AS executorLabel
				 FROM auth_tokens ORDER BY created_at, token_id`,
			)
			.all()
	}

	putTargetOverride(
		date: string,
		targetMinutes: TargetOverride['targetMinutes'],
		nowMs = Date.now(),
	): TargetOverride {
		const at = new Date(nowMs).toISOString()
		this.#database
			.query(
				`INSERT INTO target_overrides (
					date, target_minutes, created_at, updated_at
				) VALUES (?, ?, ?, ?)
				ON CONFLICT (date) DO UPDATE SET
					target_minutes = excluded.target_minutes,
					updated_at = excluded.updated_at
				WHERE target_overrides.target_minutes <> excluded.target_minutes`,
			)
			.run(date, targetMinutes, at, at)
		return this.#database
			.query<
				TargetOverride,
				[string]
			>(
				`SELECT date, target_minutes AS targetMinutes,
				        created_at AS createdAt, updated_at AS updatedAt
				 FROM target_overrides WHERE date = ?`,
			)
			.get(date)!
	}

	clearTargetOverride(date: string): boolean {
		return this.#database.query('DELETE FROM target_overrides WHERE date = ?').run(date).changes === 1
	}

	targetOverrides(): ReadonlyMap<string, number> {
		return new Map(
			this.#database
				.query<{ date: string; targetMinutes: number }, []>(
					`SELECT date, target_minutes AS targetMinutes
					 FROM target_overrides ORDER BY date`,
				)
				.all()
				.map((row) => [row.date, row.targetMinutes]),
		)
	}

	ingest(principal: Principal, received: WorkEvent, receivedAtMs: number): IngestOutcome {
		const event = scopedEvent(principal, received)
		if (!event) return { outcome: 'rejected', reason: 'source_not_authorized' }
		const ingest = this.#database.transaction((): IngestOutcome => {
			const owner = this.#database
				.query<SourceOwnerRow, [string]>(
					`SELECT owner_kind AS ownerKind, owner_id AS ownerId
					 FROM source_owners WHERE source_instance = ?`,
				)
				.get(event.sourceInstance)
			if (owner && !principalOwns(owner, principal)) {
				return { outcome: 'rejected', reason: 'source_not_authorized' }
			}

			const byId = this.#eventById(event.eventId)
			if (byId) {
				return immutableEventEquals(byId, event)
					? { outcome: 'duplicate', receivedAt: byId.receivedAt }
					: { outcome: 'conflicted', reason: 'event_id_conflict' }
			}
			const bySequence = this.#eventBySequence(event.sourceInstance, event.sourceSequence)
			if (bySequence) {
				return immutableEventEquals(bySequence, event)
					? { outcome: 'duplicate', receivedAt: bySequence.receivedAt }
					: {
							outcome: 'conflicted',
							reason: 'source_sequence_conflict',
							latestSourceSequence: this.#latestSequence(event.sourceInstance) ?? event.sourceSequence,
						}
			}
			if (event.schemaVersion === 2 && principal.kind === 'bearer') {
				const profile = this.#database
					.query<{ executorLabel: string | null }, [string]>(
						`SELECT executor_label AS executorLabel FROM auth_tokens
						 WHERE token_id = ? AND revoked_at IS NULL`,
					)
					.get(principal.tokenId)
				if (!profile?.executorLabel) {
					return { outcome: 'rejected', reason: 'executor_profile_required' }
				}
			}
			if (event.kind === 'agent.end') {
				const start = this.#database
					.query<Pick<EventRow, 'schemaVersion' | 'projectSlug'>, [string, string]>(
						`SELECT schema_version AS schemaVersion, project_slug AS projectSlug
						 FROM events
						 WHERE source_instance = ? AND session_id = ? AND kind = 'agent.start'
						 ORDER BY source_sequence LIMIT 1`,
					)
					.get(event.sourceInstance, event.sessionId)
				if (
					start &&
					(start.schemaVersion !== event.schemaVersion ||
						start.projectSlug !== (event.projectSlug ?? null))
				) {
					return { outcome: 'rejected', reason: 'session_attribution_mismatch' }
				}
			}
			const latestSequence = this.#latestSequence(event.sourceInstance)
			if (latestSequence !== undefined && event.sourceSequence < latestSequence) {
				return {
					outcome: 'rejected',
					reason: 'source_sequence_order',
					latestSourceSequence: latestSequence,
				}
			}

			// Old evidence is valid after an offline period. The plugin samples /v1/time
			// before upload to surface clocks that are behind; the service independently
			// prevents future-dated evidence from inflating current work.
			if (event.occurredAtMs - receivedAtMs > MAX_CLOCK_SKEW_MS) {
				return { outcome: 'rejected', reason: 'clock_skew' }
			}

			if (!owner) {
				this.#database
					.query(
						`INSERT INTO source_owners (source_instance, owner_kind, owner_id)
						 VALUES (?, ?, ?)`,
					)
					.run(
						event.sourceInstance,
						principal.kind === 'runner' ? 'oidc' : principal.kind,
						principal.kind === 'bearer' ? principal.tokenId : null,
					)
				if (principal.kind === 'runner') {
					this.#database.query('INSERT INTO runner_sources VALUES (?, ?)').run(event.sourceInstance, principal.machine)
				}
			}

			const receivedAt = new Date(receivedAtMs).toISOString()
			this.#database
				.query(
					`INSERT INTO events (
						event_id, schema_version, project_slug, source_instance, source_sequence,
						session_id, kind, occurred_at, occurred_at_ms,
						monotonic_duration_ms, received_at, received_at_ms
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					event.eventId,
					event.schemaVersion,
					event.projectSlug ?? null,
					event.sourceInstance,
					event.sourceSequence,
					event.sessionId,
					event.kind,
					event.occurredAt,
					event.occurredAtMs,
					event.monotonicDurationMs ?? null,
					receivedAt,
					receivedAtMs,
				)
			return { outcome: 'accepted', receivedAt }
		})
		return ingest.immediate()
	}

	seedGroups(rules: ProjectGroups): void {
		this.#database.query('INSERT OR IGNORE INTO project_groups VALUES (1, 1, ?)').run(JSON.stringify(rules.groups))
	}

	groupSettings() {
		const row = this.#database.query<{ revision: number; body: string; soft: number | null; upper: number | null }, []>(
			'SELECT revision, body, soft, upper FROM project_groups LEFT JOIN play_defaults USING (singleton) WHERE singleton = 1',
		).get()
		if (!row) return undefined
		const settings = parseGroups(JSON.parse(row.body), undefined, 'load')
		if (row.soft !== null && row.upper !== null) settings.play_defaults = { soft: row.soft, upper: row.upper }
		return { revision: row.revision, ...settings }
	}

	groupDaysOff(input: unknown, apply: boolean, now: number) {
		const current = this.groupSettings()
		if (!current) return { status: 404, error: 'groups_not_enabled' }
		if (!input || typeof input !== 'object' || !('group' in input) ||
			Object.keys(input).some(k => k !== 'group' && k !== 'changes' && !(apply && k === 'revision')) ||
			(apply && (!('changes' in input) || !('revision' in input) || !Number.isSafeInteger(input.revision)))) {
			return { status: 400, error: 'Supply a group and changes. Include the preview revision when saving.' }
		}
		const conflict = { status: 409, error: 'Groups changed. Preview the days off again before saving.' }
		if (apply && 'revision' in input && input.revision !== current.revision) return conflict
		const group = current.groups.find(g => g.name === input.group)
		if (!group) return { status: 400, error: 'Use the exact group name from work_hours_groups.' }
		let plan
		try {
			plan = planDaysOff(group, 'changes' in input ? input.changes : undefined, jakartaDate.format(now))
		} catch (error) {
			return { status: 400, error: (error as Error).message }
		}
		if (!apply || !plan.changed) return { status: 200, revision: current.revision, ...plan }
		if (!this.#database.query('UPDATE project_groups SET body = ?, revision = revision + 1 WHERE revision = ?')
			.run(JSON.stringify(current.groups), current.revision).changes) return conflict
		return { status: 200, revision: current.revision + 1, ...plan }
	}

	saveGroup(change: unknown, correctSchedule = false) {
		const current = this.groupSettings()
		if (!current || !change || typeof change !== 'object' || !('revision' in change)) {
			return { error: 'Invalid group change.', status: 400 } as const
		}
		const next: unknown[] = [...current.groups]
		let defaults = current.play_defaults
		if ('play_defaults' in change) {
			if ('group' in change || 'index' in change || !validPlayDefaults(change.play_defaults)) {
				return { error: 'Use 1 to 1440 whole minutes. The upper limit must be at least the soft limit.', status: 400 } as const
			}
			defaults = change.play_defaults
		} else {
			if (!('index' in change) || !('group' in change) || typeof change.index !== 'number' ||
				!Number.isInteger(change.index) || change.index < 0 || change.index > current.groups.length) {
				return { error: 'Invalid group change.', status: 400 } as const
			}
			const original = current.groups[change.index]
			const previous = original?.periods
			next[change.index] = change.group
			try {
				const updated = parseGroups(next, undefined, current.groups).groups[change.index]!
				const periods = updated.periods
				if (previous && (!periods || periods.length < previous.length)) {
					return { error: 'Keep all dated schedules. Reload this group before editing.', status: 400 } as const
				}
				if (!correctSchedule && previous?.some(old => !periods?.some(p =>
					isDeepStrictEqual({ ...old, end: old.end ?? p.end, dates: { ...old.dates }, upper: old.upper },
						{ ...p, end: p.end, dates: { ...p.dates }, upper: p.upper })))) {
					return { error: 'Keep existing periods and exceptions. To correct a schedule, confirm the change in the group editor.', status: 400 } as const
				}
				if (!correctSchedule && original) {
					for (const old of previous ?? [original]) {
						for (const [date, minutes] of Object.entries(old.dates ?? {})) {
							if ('start' in old && (date < old.start || (old.end && date > old.end))) continue
							const replacement = periods ? periods.find(p => p.start <= date && (!p.end || date <= p.end)) : updated
							if (replacement?.dates?.[date] !== minutes) {
								return { error: `Keep the exception on ${date} in the schedule that covers it, or confirm a correction in the editor.`, status: 400 } as const
							}
						}
					}
				}
			} catch (error) {
				return { error: (error as Error).message, status: 400 } as const
			}
		}
		const save = this.#database.transaction(() => {
			if (!this.#database.query('UPDATE project_groups SET body = ?, revision = revision + 1 WHERE revision = ?')
				.run(JSON.stringify(next), current.revision).changes) return false
			if ('play_defaults' in change) this.#database.query('INSERT OR REPLACE INTO play_defaults VALUES (1, ?, ?)').run(defaults.soft, defaults.upper)
			return true
		})
		if (change.revision !== current.revision || !save.immediate()) {
			return { error: 'Groups changed. Reload the latest settings before you edit.', status: 409 } as const
		}
		return { status: 200, revision: current.revision + 1 } as const
	}

	countingMode(threadKey: string): CountingMode {
		return this.#database.query<{ mode: CountingMode }, [string]>(
			'SELECT mode FROM thread_counting WHERE thread_key = ?',
		).get(threadKey)?.mode ?? 'normal'
	}

	setCountingMode(threadKey: string, mode: CountingMode): void {
		this.#database.query(`INSERT INTO thread_counting (thread_key, mode) VALUES (?, ?)
			ON CONFLICT (thread_key) DO UPDATE SET mode = excluded.mode`).run(threadKey, mode)
	}

	/**
	 * Links sessions to thread keys, or returns undefined if any link conflicts. A session whose
	 * start this service does not have is skipped: after a database restore, a plugin can hold
	 * sessions whose start it already delivered and deleted, and failing the batch would block
	 * that plugin's sync on every retry.
	 */
	linkThreadSessions(
		principal: Principal,
		sessions: readonly ThreadSession[],
	): { linked: number; skipped: number } | undefined {
		const link = this.#database.transaction(() => {
			const linkable: ThreadSession[] = []
			for (const session of sessions) {
				const owner = this.#database.query<SourceOwnerRow, [string]>(
					`SELECT owner_kind AS ownerKind, owner_id AS ownerId FROM source_owners WHERE source_instance = ?`,
				).get(session.source_instance_id)
				if (owner && !principalOwns(owner, principal)) return undefined
				const existing = this.#database.query<{ threadKey: string }, [string, string]>(
					'SELECT thread_key AS threadKey FROM session_threads WHERE source_instance = ? AND session_id = ?',
				).get(session.source_instance_id, session.session_id)
				if (existing && existing.threadKey !== session.thread_key) return undefined
				const start = this.#database.query<{ found: number }, [string, string]>(
					`SELECT 1 AS found FROM events WHERE source_instance = ? AND session_id = ? AND kind = 'agent.start' LIMIT 1`,
				).get(session.source_instance_id, session.session_id)
				if (owner && start) linkable.push(session)
			}
			// Validate the whole batch before writing; a retry cannot reassign accepted links.
			const proposed = new Map<string, string>()
			for (const session of sessions) {
				const key = `${session.source_instance_id}\0${session.session_id}`
				if (proposed.has(key) && proposed.get(key) !== session.thread_key) return undefined
				proposed.set(key, session.thread_key)
			}
			for (const session of linkable) {
				this.#database.query(`INSERT OR IGNORE INTO session_threads (source_instance, session_id, thread_key)
					VALUES (?, ?, ?)`).run(session.source_instance_id, session.session_id, session.thread_key)
			}
			return { linked: sessions.length, skipped: sessions.length - linkable.length }
		})
		return link.immediate()
	}

	#withCountingModes<T extends StoredWorkEvent>(events: T[]): T[] {
		const modes = new Map(this.#database.query<{
			source: string; session: string; mode: CountingMode
		}, []>(`SELECT s.source_instance AS source, s.session_id AS session, t.mode
			FROM session_threads s JOIN thread_counting t ON t.thread_key = s.thread_key
			WHERE t.mode != 'normal'`).all().map((row) => [`${row.source}\0${row.session}`, row.mode]))
		return events.map((event) => {
			const mode = modes.get(`${event.sourceInstance}\0${event.sessionId}`)
			return mode ? { ...event, countingMode: mode } : event
		})
	}

	claimTurns(key: string, next: Claim | null, now: number, revision?: string, workProjects?: ProjectRules) {
		const change = this.#database.transaction(() => {
			const row = this.#database.query<{ body: string }, [string]>(
				'SELECT body FROM turn_claims WHERE thread_key = ?',
			).get(key)
			const current: Claim | null = row ? JSON.parse(row.body) : null
			// Do not silently replace another account or drop history after compaction.
			if (current && next && (current.account !== next.account || current.project !== next.project ||
				current.turns.some(({ start, end }, i) => next.turns[i]?.start !== start || next.turns[i]?.end !== end))) return
			const preview = claimPreview(key, current, next, this.countingMode(key), this.events(), now,
				this.groupSettings() ?? workProjects)
			if (revision === undefined) return preview
			if (revision !== preview.revision) return
			if (!next) this.#database.query('DELETE FROM turn_claims WHERE thread_key = ?').run(key)
			else if (!isDeepStrictEqual(current, next)) {
				this.#database.query(`INSERT INTO turn_claims VALUES (?, ?, ?)
					ON CONFLICT(thread_key) DO UPDATE SET body = excluded.body, received_ms = excluded.received_ms`)
					.run(key, JSON.stringify(next), now)
			}
			return preview
		})
		return revision === undefined ? change.deferred() : change.immediate()
	}

	#claimedEvents() {
		return this.#database.query<{ thread_key: string; body: string; received_ms: number; mode: CountingMode }, []>(
			`SELECT thread_key, body, received_ms, COALESCE(mode, 'normal') AS mode
			 FROM turn_claims LEFT JOIN thread_counting USING (thread_key)`,
		).all().flatMap(row => claimEvents(row.thread_key, JSON.parse(row.body), row.mode, row.received_ms))
	}

	events(): StoredWorkEvent[] {
		return this.#withCountingModes(this.#database
			.query<EventRow, []>(
				`SELECT schema_version AS schemaVersion, project_slug AS projectSlug,
				        event_id AS eventId,
				        source_instance AS sourceInstance, source_sequence AS sourceSequence,
				        session_id AS sessionId, kind, occurred_at AS occurredAt,
				        occurred_at_ms AS occurredAtMs,
				        monotonic_duration_ms AS monotonicDurationMs,
				        received_at AS receivedAt, received_at_ms AS receivedAtMs
				 FROM events ORDER BY source_instance, source_sequence`,
			)
			.all()
			.map(storedEvent)).concat(this.#claimedEvents())
	}

	dashboardRevision(): string {
		// SQLite counts writes on this connection and external commits separately.
		const local = this.#database.query<{ writes: number }, []>('SELECT total_changes() AS writes').get()!
		const external = this.#database.query<{ data_version: number }, []>('PRAGMA data_version').get()!
		return `${local.writes}:${external.data_version}`
	}

	attributedEvents(): AttributedStoredWorkEvent[] {
		return this.#withCountingModes(this.#database
			.query<AttributedEventRow, []>(
				`SELECT e.schema_version AS schemaVersion, e.project_slug AS projectSlug,
				        e.event_id AS eventId, e.source_instance AS sourceInstance,
				        e.source_sequence AS sourceSequence, e.session_id AS sessionId,
				        e.kind, e.occurred_at AS occurredAt,
				        e.occurred_at_ms AS occurredAtMs,
				        e.monotonic_duration_ms AS monotonicDurationMs,
				        e.received_at AS receivedAt, e.received_at_ms AS receivedAtMs, s.thread_key AS threadKey,
				        CASE source_owners.owner_kind
				          WHEN 'oidc' THEN COALESCE(runner_sources.machine, 'amp-orb')
				          ELSE COALESCE(auth_tokens.executor_label, 'unassigned-executor')
				        END AS executorLabel
				 FROM events e
				 JOIN source_owners ON source_owners.source_instance = e.source_instance
				 LEFT JOIN session_threads s ON s.source_instance = e.source_instance AND s.session_id = e.session_id
				 LEFT JOIN runner_sources ON runner_sources.source_instance = e.source_instance
				 LEFT JOIN auth_tokens ON auth_tokens.token_id = source_owners.owner_id
				 ORDER BY e.source_instance, e.source_sequence`,
			)
			.all()
			.map((row) => ({ ...storedEvent(row), executorLabel: row.executorLabel, ...(row.threadKey && { threadKey: row.threadKey }) })))
			.concat(this.#claimedEvents())
	}

	integrityCheck(): string {
		return this.#database.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()!
			.integrity_check
	}

	close(): void {
		this.#database.close()
	}

	#migrate(): void {
		const startupVersion = this.#database
			.query<{ user_version: number }, []>('PRAGMA user_version')
			.get()!.user_version
		if (startupVersion > DATABASE_VERSION) {
			throw new Error(
				`Database schema version ${startupVersion} is newer than supported version ${DATABASE_VERSION}`,
			)
		}
		if (startupVersion === DATABASE_VERSION) return

		const migrate = this.#database.transaction(() => {
			const version = this.#database
				.query<{ user_version: number }, []>('PRAGMA user_version')
				.get()!.user_version
			if (version > DATABASE_VERSION) {
				throw new Error(
					`Database schema version ${version} is newer than supported version ${DATABASE_VERSION}`,
				)
			}
			if (version === DATABASE_VERSION) return
			if (version === 0) {
				const tableCount = this.#database
					.query<{ value: number }, []>(
						`SELECT COUNT(*) AS value FROM sqlite_schema
						 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
					)
					.get()!.value
				if (tableCount !== 0) throw new Error('Unversioned service database is not empty')
				this.#database.exec(`
					CREATE TABLE auth_tokens (
						token_id TEXT PRIMARY KEY,
						token_hash TEXT NOT NULL UNIQUE,
						created_at TEXT NOT NULL,
						revoked_at TEXT,
						replaced_by TEXT REFERENCES auth_tokens(token_id),
						executor_label TEXT ${EXECUTOR_LABEL_CHECK}
					) STRICT;

					CREATE TABLE source_owners (
						source_instance TEXT PRIMARY KEY,
						owner_kind TEXT NOT NULL CHECK (owner_kind IN ('bearer', 'oidc')),
						owner_id TEXT REFERENCES auth_tokens(token_id),
						CHECK (
							(owner_kind = 'bearer' AND owner_id IS NOT NULL) OR
							(owner_kind = 'oidc' AND owner_id IS NULL)
						)
					) STRICT;

					${EVENTS_V2_TABLE};
				`)
			} else if (version === 1) {
				this.#database.exec(`
					ALTER TABLE auth_tokens ADD COLUMN executor_label TEXT ${EXECUTOR_LABEL_CHECK};
					ALTER TABLE events RENAME TO events_v1;
					${EVENTS_V2_TABLE};
					INSERT INTO events (
						event_id, schema_version, project_slug, source_instance, source_sequence,
						session_id, kind, occurred_at, occurred_at_ms,
						monotonic_duration_ms, received_at, received_at_ms
					)
					SELECT event_id, schema_version, NULL, source_instance, source_sequence,
					       session_id, kind, occurred_at, occurred_at_ms,
					       monotonic_duration_ms, received_at, received_at_ms
					FROM events_v1;
					DROP TABLE events_v1;
				`)
			}

			if (version === 3) {
				this.#database.exec(`
					ALTER TABLE target_overrides RENAME TO target_overrides_v3;
					${TARGET_OVERRIDES_V4_TABLE};
					INSERT INTO target_overrides (date, target_minutes, created_at, updated_at)
					SELECT date, target_minutes, created_at, updated_at FROM target_overrides_v3;
					DROP TABLE target_overrides_v3;
				`)
			} else {
				this.#database.exec(`${TARGET_OVERRIDES_V4_TABLE};`)
			}

			this.#database.exec(`
				CREATE UNIQUE INDEX IF NOT EXISTS auth_tokens_active_executor_label
					ON auth_tokens(executor_label)
					WHERE revoked_at IS NULL AND executor_label IS NOT NULL;
				CREATE INDEX IF NOT EXISTS source_owners_bearer_owner
					ON source_owners(owner_id) WHERE owner_kind = 'bearer';
				CREATE INDEX IF NOT EXISTS events_occurred_at_ms ON events(occurred_at_ms);
				CREATE INDEX IF NOT EXISTS events_project_slug_occurred_at_ms
					ON events(project_slug, occurred_at_ms) WHERE project_slug IS NOT NULL;
				PRAGMA user_version = ${DATABASE_VERSION};
			`)
		})
		migrate.immediate()
	}

	#migrateThreadCounting(): void {
		// Additive extension: the previous release can still open schema 4 on rollback.
		// Version this extension separately; never lower the event database version.
		const migrate = this.#database.transaction(() => {
			this.#database.exec(`CREATE TABLE IF NOT EXISTS thread_counting_schema (
				singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL
			) STRICT`)
			const current = this.#database.query<{ version: number }, []>(
				'SELECT version FROM thread_counting_schema WHERE singleton = 1',
			).get()
			if (current && current.version !== 1) throw new Error('Unsupported thread counting schema version')
			if (current) return
			this.#database.exec(`
				CREATE TABLE thread_counting (
					thread_key TEXT PRIMARY KEY CHECK (length(thread_key) = 64 AND thread_key NOT GLOB '*[^a-f0-9]*'),
					mode TEXT NOT NULL CHECK (mode IN ('normal', 'no-grace', 'excluded'))
				) STRICT;
				CREATE TABLE session_threads (
					source_instance TEXT NOT NULL REFERENCES source_owners(source_instance),
					session_id TEXT NOT NULL,
					thread_key TEXT NOT NULL CHECK (length(thread_key) = 64 AND thread_key NOT GLOB '*[^a-f0-9]*'),
					PRIMARY KEY (source_instance, session_id)
				) STRICT;
				CREATE INDEX session_threads_thread_key ON session_threads(thread_key);
				INSERT INTO thread_counting_schema VALUES (1, 1);
			`)
		})
		migrate.immediate()
	}

	/** Whether this exact event, as this principal sent it, is already stored. Stores nothing. */
	isStored(principal: Principal, received: WorkEvent): boolean {
		const event = scopedEvent(principal, received)
		if (!event) return false
		const row = this.#eventById(event.eventId)
		return row !== null && immutableEventEquals(row, event)
	}

	#latestSequence(sourceInstance: string): number | undefined {
		return (
			this.#database
				.query<{ value: number | null }, [string]>(
					'SELECT MAX(source_sequence) AS value FROM events WHERE source_instance = ?',
				)
				.get(sourceInstance)?.value ?? undefined
		)
	}

	#eventById(eventId: string): EventRow | null {
		return this.#database
			.query<EventRow, [string]>(
				`SELECT schema_version AS schemaVersion, project_slug AS projectSlug,
				        event_id AS eventId,
				        source_instance AS sourceInstance, source_sequence AS sourceSequence,
				        session_id AS sessionId, kind, occurred_at AS occurredAt,
				        occurred_at_ms AS occurredAtMs,
				        monotonic_duration_ms AS monotonicDurationMs,
				        received_at AS receivedAt, received_at_ms AS receivedAtMs
				 FROM events WHERE event_id = ?`,
			)
			.get(eventId)
	}

	#eventBySequence(sourceInstance: string, sourceSequence: number): EventRow | null {
		return this.#database
			.query<EventRow, [string, number]>(
				`SELECT schema_version AS schemaVersion, project_slug AS projectSlug,
				        event_id AS eventId,
				        source_instance AS sourceInstance, source_sequence AS sourceSequence,
				        session_id AS sessionId, kind, occurred_at AS occurredAt,
				        occurred_at_ms AS occurredAtMs,
				        monotonic_duration_ms AS monotonicDurationMs,
				        received_at AS receivedAt, received_at_ms AS receivedAtMs
				 FROM events WHERE source_instance = ? AND source_sequence = ?`,
			)
			.get(sourceInstance, sourceSequence)
	}
}

/**
 * The event as the service stores it for this principal, or undefined if the principal may not
 * send it. A contributor's random IDs are scoped separately so stored events do not share an
 * account identifier.
 */
function scopedEvent(principal: Principal, event: WorkEvent): WorkEvent | undefined {
	if (!principal.contributor) return event
	const { alias, namespace } = principal.contributor
	if (event.schemaVersion !== 2 || event.projectSlug !== alias) return undefined
	return { ...event, sourceInstance: scopedId(namespace, event.sourceInstance), eventId: scopedId(namespace, event.eventId) }
}

function principalOwns(owner: SourceOwnerRow, principal: Principal): boolean {
	if (principal.kind === 'bearer') {
		return owner.ownerKind === 'bearer' && owner.ownerId === principal.tokenId
	}
	return owner.ownerKind === 'oidc'
}

function immutableEventEquals(row: EventRow, event: WorkEvent): boolean {
	return (
		row.schemaVersion === event.schemaVersion &&
		row.projectSlug === (event.projectSlug ?? null) &&
		row.eventId === event.eventId &&
		row.sourceInstance === event.sourceInstance &&
		row.sourceSequence === event.sourceSequence &&
		row.sessionId === event.sessionId &&
		row.kind === event.kind &&
		row.occurredAt === event.occurredAt &&
		row.occurredAtMs === event.occurredAtMs &&
		row.monotonicDurationMs === (event.monotonicDurationMs ?? null)
	)
}

function storedEvent(row: EventRow): StoredWorkEvent {
	return {
		schemaVersion: row.schemaVersion,
		...(row.projectSlug === null ? {} : { projectSlug: row.projectSlug }),
		eventId: row.eventId,
		sourceInstance: row.sourceInstance,
		sourceSequence: row.sourceSequence,
		sessionId: row.sessionId,
		kind: row.kind,
		occurredAt: row.occurredAt,
		occurredAtMs: row.occurredAtMs,
		...(row.monotonicDurationMs === null
			? {}
			: { monotonicDurationMs: row.monotonicDurationMs }),
		receivedAt: row.receivedAt,
		receivedAtMs: row.receivedAtMs,
	}
}
