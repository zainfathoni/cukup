import { isCanonicalProjectSlug } from './config.ts'
import type { CountingMode, IngestOutcome, LiveSignal, ThreadSession, WorkEvent } from './types.ts'

export const MAX_REQUEST_BYTES = 1_048_576

const EVENT_V1_FIELDS = new Set([
	'schema_version',
	'event_id',
	'source_instance_id',
	'source_sequence',
	'session_id',
	'kind',
	'occurred_at',
	'monotonic_duration_ms',
])
const EVENT_V2_FIELDS = new Set([...EVENT_V1_FIELDS, 'project_slug'])
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UUID_V5_OR_V7 =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[57][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UUID_V4_OR_V5 =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[45][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const UTC_MILLISECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const CIVIL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/

export function isThreadKey(value: unknown): value is string {
	return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
}

export function parseCountingMode(value: unknown): CountingMode | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 1) return undefined
	return value.mode === 'normal' || value.mode === 'no-grace' || value.mode === 'excluded'
		? value.mode : undefined
}

export function parseSignals(value: unknown): LiveSignal[] | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.signals) ||
		value.signals.length < 1 || value.signals.length > 100) return undefined
	const signals: LiveSignal[] = []
	for (const signal of value.signals) {
		if (!isRecord(signal) || Object.keys(signal).length !== 3 ||
			typeof signal.start_id !== 'string' || !UUID_V5_OR_V7.test(signal.start_id) ||
			typeof signal.observed_ms !== 'number' || !Number.isSafeInteger(signal.observed_ms) ||
			(signal.state !== 'running' && signal.state !== 'awaiting-approval')) return undefined
		signals.push({ start_id: signal.start_id, state: signal.state, observed_ms: signal.observed_ms })
	}
	return signals
}

export function parseThreadSessions(value: unknown): ThreadSession[] | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.sessions) ||
		value.sessions.length < 1 || value.sessions.length > 100) return undefined
	const sessions: ThreadSession[] = []
	for (const entry of value.sessions) {
		if (!isRecord(entry) || Object.keys(entry).length !== 3 ||
			typeof entry.source_instance_id !== 'string' || !UUID_V4.test(entry.source_instance_id) ||
			typeof entry.session_id !== 'string' || !UUID_V4_OR_V5.test(entry.session_id) ||
			!isThreadKey(entry.thread_key)) return undefined
		sessions.push({ source_instance_id: entry.source_instance_id, session_id: entry.session_id, thread_key: entry.thread_key })
	}
	return sessions
}

export type ParsedBatchEntry =
	| { index: number; eventId?: string; event: WorkEvent }
	| {
			index: number
			eventId?: string
			reason: 'invalid_event' | 'prohibited_field' | 'source_sequence_order'
	  }

export type BatchResult =
	| {
			event_id: string
			status: 'accepted' | 'duplicate' | 'conflict' | 'rejected'
	  }
	| {
			event_id: string
			status: 'resequence'
			/** Resend the event with this source_sequence or a higher one. */
			next_source_sequence: number
	  }

/** Request header with which a plugin opts in to `resequence` batch results. */
export const SEQUENCE_RECOVERY_HEADER = 'Cukup-Sequence-Recovery'

/**
 * Batch results with sequence recovery. When an event fails only because its source_sequence is
 * taken or below the source's latest, as after a plugin database is restored from an older copy,
 * the event is not stored. That event and every later event from the same source in the batch are
 * answered `resequence`, so the plugin can renumber them in order. Later events that are already
 * stored are answered `duplicate`.
 */
export function batchResults(
	entries: readonly ParsedBatchEntry[],
	ingest: (event: WorkEvent) => IngestOutcome,
	isStored: (event: WorkEvent) => boolean,
	sequenceRecovery: boolean,
): BatchResult[] {
	const resequenceFrom = new Map<string, number>()
	return entries.map((entry) => {
		if (!('event' in entry)) return { event_id: entry.eventId ?? '', status: 'rejected' }
		const eventId = entry.eventId ?? ''
		const halted = sequenceRecovery ? resequenceFrom.get(entry.event.sourceInstance) : undefined
		if (halted !== undefined) {
			return isStored(entry.event)
				? { event_id: eventId, status: 'duplicate' }
				: { event_id: eventId, status: 'resequence', next_source_sequence: halted }
		}
		const outcome = ingest(entry.event)
		if (sequenceRecovery && 'latestSourceSequence' in outcome) {
			const next = outcome.latestSourceSequence + 1
			resequenceFrom.set(entry.event.sourceInstance, next)
			return { event_id: eventId, status: 'resequence', next_source_sequence: next }
		}
		return batchResult(entry, outcome)
	})
}

export function parseExecutorProfile(value: unknown): string | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 1 || typeof value.hostname !== 'string') {
		return undefined
	}
	return value.hostname
}

export function parseTargetOverrideDate(value: string): string | undefined {
	const match = CIVIL_DATE.exec(value)
	if (!match) return undefined
	const year = Number(match[1])
	const month = Number(match[2])
	const day = Number(match[3])
	if (year < 1 || month < 1 || month > 12) return undefined
	const daysInMonth = [
		31,
		isLeapYear(year) ? 29 : 28,
		31,
		30,
		31,
		30,
		31,
		31,
		30,
		31,
		30,
		31,
	][month - 1]!
	return day >= 1 && day <= daysInMonth ? value : undefined
}

export function parseTargetOverride(value: unknown): { targetMinutes: 0 | 240 } | undefined {
	if (
		!isRecord(value) ||
		Object.keys(value).length !== 1 ||
		(value.target_minutes !== 0 && value.target_minutes !== 240)
	) {
		return undefined
	}
	return { targetMinutes: value.target_minutes }
}

export function parseBatch(value: unknown): ParsedBatchEntry[] | undefined {
	if (!isRecord(value) || Object.keys(value).length !== 1 || !Array.isArray(value.events)) {
		return undefined
	}
	const entries = value.events.map((event, index) => parseEvent(event, index))
	const highestSequence = new Map<string, number>()
	return entries.map((entry) => {
		if (!('event' in entry)) return entry
		const highest = highestSequence.get(entry.event.sourceInstance)
		if (highest !== undefined && entry.event.sourceSequence < highest) {
			return { index: entry.index, eventId: entry.eventId, reason: 'source_sequence_order' }
		}
		highestSequence.set(entry.event.sourceInstance, entry.event.sourceSequence)
		return entry
	})
}

export function batchResult(
	entry: Pick<ParsedBatchEntry, 'eventId'>,
	result: IngestOutcome,
): BatchResult {
	return {
		event_id: entry.eventId ?? '',
		status: result.outcome === 'conflicted' ? 'conflict' : result.outcome,
	}
}

function parseEvent(value: unknown, index: number): ParsedBatchEntry {
	if (!isRecord(value)) return { index, reason: 'invalid_event' }
	const eventId =
		typeof value.event_id === 'string' && UUID_V5_OR_V7.test(value.event_id)
			? value.event_id
			: undefined
	const eventFields = value.schema_version === 2 ? EVENT_V2_FIELDS : EVENT_V1_FIELDS
	if (Object.keys(value).some((key) => !eventFields.has(key))) {
		return { index, ...(eventId ? { eventId } : {}), reason: 'prohibited_field' }
	}
	if (
		(value.schema_version !== 1 && value.schema_version !== 2) ||
		typeof value.event_id !== 'string' ||
		!UUID_V5_OR_V7.test(value.event_id) ||
		typeof value.source_instance_id !== 'string' ||
		!UUID_V4.test(value.source_instance_id) ||
		!Number.isSafeInteger(value.source_sequence) ||
		(value.source_sequence as number) < 1 ||
		typeof value.session_id !== 'string' ||
		!UUID_V4_OR_V5.test(value.session_id) ||
		(value.kind !== 'agent.start' && value.kind !== 'agent.end') ||
		typeof value.occurred_at !== 'string' ||
		!UTC_MILLISECONDS.test(value.occurred_at) ||
		(value.monotonic_duration_ms !== undefined &&
			(typeof value.monotonic_duration_ms !== 'number' ||
				!Number.isSafeInteger(value.monotonic_duration_ms) ||
				value.monotonic_duration_ms < 0)) ||
		(value.schema_version === 2 &&
			value.project_slug !== undefined &&
			(typeof value.project_slug !== 'string' || !isCanonicalProjectSlug(value.project_slug)))
	) {
		return { index, ...(eventId ? { eventId } : {}), reason: 'invalid_event' }
	}

	const occurredAtMs = Date.parse(value.occurred_at)
	if (!Number.isFinite(occurredAtMs) || new Date(occurredAtMs).toISOString() !== value.occurred_at) {
		return { index, eventId, reason: 'invalid_event' }
	}
	const canonicalEventId = value.event_id.toLowerCase()
	const schemaVersion = value.schema_version as 1 | 2
	return {
		index,
		eventId: value.event_id,
		event: {
			schemaVersion,
			eventId: canonicalEventId,
			sourceInstance: value.source_instance_id.toLowerCase(),
			sourceSequence: value.source_sequence as number,
			sessionId: value.session_id.toLowerCase(),
			kind: value.kind,
			occurredAt: value.occurred_at,
			occurredAtMs,
			...(value.monotonic_duration_ms === undefined
				? {}
				: { monotonicDurationMs: value.monotonic_duration_ms as number }),
			...(schemaVersion === 2 && value.project_slug !== undefined
				? { projectSlug: value.project_slug as string }
				: {}),
		},
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isLeapYear(year: number): boolean {
	return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}
