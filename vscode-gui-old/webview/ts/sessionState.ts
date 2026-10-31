export type FaviconState = "awaiting-input" | "other-session-awaiting-input" | "running" | "ready"

export interface FaviconInputs {
	currentSessionAwaitingInput: boolean
	otherSessionAwaitingInput: boolean
	currentSessionRunning: boolean
}

export interface AwaitingQuestionOperation {
	type: string
	tool?: string
	state?: string
	status?: string
	dismissed?: boolean
}

export interface AwaitingSessionIdentity {
	id: string
	pendingQuestionCallIds: readonly string[]
	hasPendingPermission: boolean
}

export function isAwaitingQuestionOperation(operation: AwaitingQuestionOperation): boolean {
	if (operation.type !== "tool" || operation.tool !== "question") return false
	if (operation.dismissed) return false
	if (operation.state !== "running") return false
	return operation.status !== "complete" && operation.status !== "error"
}

export function isAwaitingSessionFullyDismissed(
	session: AwaitingSessionIdentity,
	dismissedQuestionCallIds: ReadonlySet<string>,
): boolean {
	if (session.hasPendingPermission) return false
	if (session.pendingQuestionCallIds.length === 0) return false
	return session.pendingQuestionCallIds.every((callId) => dismissedQuestionCallIds.has(callId))
}

export function excludeDismissedAwaitingSessions<TSession extends AwaitingSessionIdentity>(
	sessions: readonly TSession[],
	dismissedQuestionCallIds: ReadonlySet<string>,
): TSession[] {
	return sessions.filter((session) => !isAwaitingSessionFullyDismissed(session, dismissedQuestionCallIds))
}

export function selectFaviconState(inputs: FaviconInputs): FaviconState {
	if (inputs.currentSessionAwaitingInput) return "awaiting-input"
	if (inputs.otherSessionAwaitingInput) return "other-session-awaiting-input"
	if (inputs.currentSessionRunning) return "running"
	return "ready"
}
