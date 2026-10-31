import type { MessageInfo, Part, QuestionRequest, PermissionRequest, Session, ToolPart } from "./types/backend"
import type { AwaitingInputSession, Operation, ToolOperation } from "./types/operations"

export interface AwaitingInputReason {
	pendingQuestionCallIds: string[]
	hasPendingPermission: boolean
}

export interface DismissedQuestionIdentity {
	requestId: string | null
	callId: string
	sessionId: string | null
}

export type SessionHistory = readonly { info: MessageInfo; parts: readonly Part[] }[]

function compareStrings(a: string, b: string): number {
	if (a < b) return -1
	if (a > b) return 1
	return 0
}

function compareAwaitingInputSessions(a: AwaitingInputSession, b: AwaitingInputSession): number {
	return (
		compareStrings(a.parentTitle ?? "", b.parentTitle ?? "") ||
		compareStrings(a.title, b.title) ||
		compareStrings(a.id, b.id)
	)
}

function reasonForSession(
	reasonsBySessionId: Map<string, AwaitingInputReason>,
	sessionId: string,
): AwaitingInputReason {
	const existing = reasonsBySessionId.get(sessionId)
	if (existing) return existing
	const created: AwaitingInputReason = { pendingQuestionCallIds: [], hasPendingPermission: false }
	reasonsBySessionId.set(sessionId, created)
	return created
}

export function computeAwaitingInputReasons(
	questions: QuestionRequest[],
	permissions: PermissionRequest[],
): Map<string, AwaitingInputReason> {
	const reasonsBySessionId = new Map<string, AwaitingInputReason>()
	for (const question of questions) {
		const reason = reasonForSession(reasonsBySessionId, question.sessionID)
		const callId = question.tool?.callID
		if (callId) reason.pendingQuestionCallIds.push(callId)
	}
	for (const permission of permissions) {
		reasonForSession(reasonsBySessionId, permission.sessionID).hasPendingPermission = true
	}
	return reasonsBySessionId
}

export function buildAwaitingInputSessions(
	reasonsBySessionId: ReadonlyMap<string, AwaitingInputReason>,
	sessionsById: Map<string, Session>,
): AwaitingInputSession[] {
	const awaitingSessions: AwaitingInputSession[] = []
	for (const [sessionId, reason] of reasonsBySessionId) {
		const session = sessionsById.get(sessionId)
		if (!session) continue
		if (session.time.archived) continue

		const parentId = session.parentID ?? null
		awaitingSessions.push({
			id: session.id,
			title: session.title.trim() || session.id.substring(0, 8),
			parentId,
			parentTitle: parentId ? (sessionsById.get(parentId)?.title ?? null) : null,
			pendingQuestionCallIds: [...reason.pendingQuestionCallIds],
			hasPendingPermission: reason.hasPendingPermission,
		})
	}
	awaitingSessions.sort(compareAwaitingInputSessions)
	return awaitingSessions
}

export function awaitingInputSignature(sessions: AwaitingInputSession[]): string {
	const sortedSessions = [...sessions].sort(compareAwaitingInputSessions)
	return sortedSessions
		.map((session) => {
			const questionCallIds = [...session.pendingQuestionCallIds].sort().join(",")
			return `${session.id}\u0000${session.title}\u0000${session.parentId}\u0000${session.parentTitle}\u0000${questionCallIds}\u0000${session.hasPendingPermission}`
		})
		.join("\n")
}

// The persisted dismissal record crosses a trust boundary (workspace state written by an earlier session), so every entry is validated before use.
export function readDismissedQuestionIdentities(value: unknown): DismissedQuestionIdentity[] {
	if (!Array.isArray(value)) return []
	const identities: DismissedQuestionIdentity[] = []
	for (const entry of value) {
		if (typeof entry !== "object" || entry === null) continue
		const record = entry as Record<string, unknown>
		if (typeof record.callId !== "string" || record.callId === "") continue
		identities.push({
			callId: record.callId,
			requestId: typeof record.requestId === "string" ? record.requestId : null,
			sessionId: typeof record.sessionId === "string" ? record.sessionId : null,
		})
	}
	return identities
}

// The webview records a dismissal by call id first and only later learns the backend request id, so an identity that is already stored keeps whatever its earlier record supplied and gains what the new record adds.
export function recordDismissedQuestionIdentity(
	dismissedIdentities: readonly DismissedQuestionIdentity[],
	identity: DismissedQuestionIdentity,
): DismissedQuestionIdentity[] {
	const existingIndex = dismissedIdentities.findIndex((candidate) => candidate.callId === identity.callId)
	if (existingIndex === -1) return [...dismissedIdentities, identity]
	const existing = dismissedIdentities[existingIndex]
	const merged: DismissedQuestionIdentity = {
		callId: existing.callId,
		requestId: identity.requestId ?? existing.requestId,
		sessionId: identity.sessionId ?? existing.sessionId,
	}
	if (merged.requestId === existing.requestId && merged.sessionId === existing.sessionId) return [...dismissedIdentities]
	const identities = [...dismissedIdentities]
	identities[existingIndex] = merged
	return identities
}

function isAwaitingInputQuestionPart(part: Part): part is ToolPart {
	if (part.type !== "tool" || part.tool !== "question") return false
	return part.state.status === "pending" || part.state.status === "running"
}

function awaitingInputQuestionCallIds(history: SessionHistory): Set<string> {
	const callIds = new Set<string>()
	for (const message of history) {
		for (const part of message.parts) {
			if (isAwaitingInputQuestionPart(part)) callIds.add(part.callID)
		}
	}
	return callIds
}

function isListedAsPendingQuestion(
	identity: DismissedQuestionIdentity,
	pendingRequestIds: ReadonlySet<string>,
	pendingCallIds: ReadonlySet<string>,
): boolean {
	if (identity.requestId !== null && pendingRequestIds.has(identity.requestId)) return true
	return pendingCallIds.has(identity.callId)
}

function pendingQuestionIds(questions: readonly QuestionRequest[]): {
	requestIds: Set<string>
	callIds: Set<string>
} {
	const requestIds = new Set<string>()
	const callIds = new Set<string>()
	for (const question of questions) {
		requestIds.add(question.id)
		const callId = question.tool?.callID
		if (callId) callIds.add(callId)
	}
	return { requestIds, callIds }
}

export function excludeDismissedQuestions(
	questions: readonly QuestionRequest[],
	dismissedIdentities: readonly DismissedQuestionIdentity[],
): QuestionRequest[] {
	const dismissedRequestIds = new Set<string>()
	const dismissedCallIds = new Set<string>()
	for (const identity of dismissedIdentities) {
		if (identity.requestId !== null) dismissedRequestIds.add(identity.requestId)
		dismissedCallIds.add(identity.callId)
	}

	return questions.filter((question) => {
		if (dismissedRequestIds.has(question.id)) return false
		const callId = question.tool?.callID
		return !callId || !dismissedCallIds.has(callId)
	})
}

// The backend drops a rejected question from the pending list immediately while the session history keeps reporting that tool call as running, so the history is what decides whether a dismissal is still needed. A session whose history the caller could not read is treated as unknown, which keeps the dismissal rather than losing it.
export function pruneDismissedQuestionIdentities(
	dismissedIdentities: readonly DismissedQuestionIdentity[],
	pendingQuestions: readonly QuestionRequest[],
	sessionHistories: ReadonlyMap<string, SessionHistory>,
): DismissedQuestionIdentity[] {
	const pending = pendingQuestionIds(pendingQuestions)
	const awaitingCallIdsBySessionId = new Map<string, ReadonlySet<string>>()
	for (const [sessionId, history] of sessionHistories) {
		awaitingCallIdsBySessionId.set(sessionId, awaitingInputQuestionCallIds(history))
	}

	return dismissedIdentities.filter((identity) => {
		if (isListedAsPendingQuestion(identity, pending.requestIds, pending.callIds)) return true
		if (identity.sessionId === null) return false
		const awaitingCallIds = awaitingCallIdsBySessionId.get(identity.sessionId)
		if (!awaitingCallIds) return true
		return awaitingCallIds.has(identity.callId)
	})
}

// Pruning has to read the session history of every dismissal the pending list no longer mentions, so this names the sessions worth reading and nothing more.
export function dismissedQuestionSessionIdsNeedingHistory(
	dismissedIdentities: readonly DismissedQuestionIdentity[],
	pendingQuestions: readonly QuestionRequest[],
): string[] {
	const pending = pendingQuestionIds(pendingQuestions)
	const sessionIds = new Set<string>()
	for (const identity of dismissedIdentities) {
		if (identity.sessionId === null) continue
		if (isListedAsPendingQuestion(identity, pending.requestIds, pending.callIds)) continue
		sessionIds.add(identity.sessionId)
	}
	return [...sessionIds]
}

export function dismissedQuestionCallIds(dismissedIdentities: readonly DismissedQuestionIdentity[]): Set<string> {
	return new Set(dismissedIdentities.map((identity) => identity.callId))
}

function isDismissedQuestionOperation(
	operation: Operation,
	dismissedCallIds: ReadonlySet<string>,
): operation is ToolOperation {
	if (operation.type !== "tool" || operation.tool !== "question") return false
	return dismissedCallIds.has(operation.callID)
}

// A dismissed question is still delivered from server history as running, so the resolved state the panel shows is carried by the operation itself.
export function stampDismissedQuestionState(
	operation: Operation,
	dismissedCallIds: ReadonlySet<string>,
): Operation {
	if (!isDismissedQuestionOperation(operation, dismissedCallIds)) return operation
	if (operation.dismissed && operation.state === "completed" && operation.status === "complete") return operation
	return { ...operation, dismissed: true, state: "completed", status: "complete" }
}

export function stampDismissedQuestionStates(
	operations: readonly Operation[],
	dismissedCallIds: ReadonlySet<string>,
): Operation[] {
	return operations.map((operation) => stampDismissedQuestionState(operation, dismissedCallIds))
}
