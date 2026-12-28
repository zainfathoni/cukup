export type EventKind = 'agent.start' | 'agent.end'

export type LiveSignal = {
	start_id: string
	observed_ms: number
	state: 'running' | 'awaiting-approval'
}
export const LIVE_TTL_MS = 150_000
export const LIVE_EXPIRY_MS = 15 * 60_000
export const LIVE_HISTORY_MS = 86_400_000

export type CountingMode = 'normal' | 'no-grace' | 'excluded'

export type ThreadSession = {
	source_instance_id: string
	session_id: string
	thread_key: string
}

type WorkEventFields = {
	eventId: string
	sourceInstance: string
	sourceSequence: number
	sessionId: string
	kind: EventKind
	occurredAt: string
	occurredAtMs: number
	monotonicDurationMs?: number
}

export type WorkEvent = WorkEventFields & {
	schemaVersion: 1 | 2
	projectSlug?: string
}

export type StoredWorkEvent = WorkEvent & {
	receivedAt: string
	receivedAtMs: number
	countingMode?: CountingMode
	graceUntilMs?: number
}

// The space prevents a collision with a machine hostname.
export const CLAIMED_TURNS_LABEL = 'Claimed turns'
export type ExecutorLabel = string | 'amp-orb' | 'unassigned-executor'

export type AttributedStoredWorkEvent = StoredWorkEvent & {
	executorLabel: ExecutorLabel
	threadKey?: string
}

export type OrbPrincipal = { kind: 'oidc'; contributor?: { namespace: string; alias: string } }

export type Principal =
	| { kind: 'bearer'; tokenId: string; contributor?: never }
	| { kind: 'runner'; machine: string; contributor: { namespace: string; alias: string } }
	| OrbPrincipal

export type IngestOutcome =
	| { outcome: 'accepted'; receivedAt: string }
	| { outcome: 'duplicate'; receivedAt: string }
	| { outcome: 'conflicted'; reason: 'event_id_conflict' }
	| {
			outcome: 'conflicted'
			reason: 'source_sequence_conflict'
			latestSourceSequence: number
	  }
	| {
			outcome: 'rejected'
			reason: 'source_sequence_order'
			latestSourceSequence: number
	  }
	| {
			outcome: 'rejected'
			reason:
				| 'clock_skew'
				| 'executor_profile_required'
				| 'session_attribution_mismatch'
				| 'source_not_authorized'
	  }

export type ExecutorBindingOutcome =
	| { outcome: 'bound'; executorLabel: string }
	| { outcome: 'conflict' }

export type WorkStatus = 'UNDER' | 'COMPLETE' | 'OVER'

export type SummaryPeriod = {
	status: WorkStatus
	worked_minutes: number
	target_minutes: number
	difference_minutes: number
}

export type WorkSummary = {
	schema_version: 1
	as_of: string
	daily: SummaryPeriod
	weekly: SummaryPeriod
}

export type TargetOverride = {
	date: string
	targetMinutes: 0 | 240
	createdAt: string
	updatedAt: string
}
