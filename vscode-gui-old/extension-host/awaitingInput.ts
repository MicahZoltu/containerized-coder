import type { QuestionRequest, PermissionRequest, Session } from "./types/backend"
import type { AwaitingInputSession } from "./types/operations"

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

export function computeAwaitingInputSessionIds(
	questions: QuestionRequest[],
	permissions: PermissionRequest[],
): Set<string> {
	const sessionIds = new Set<string>()
	for (const question of questions) {
		sessionIds.add(question.sessionID)
	}
	for (const permission of permissions) {
		sessionIds.add(permission.sessionID)
	}
	return sessionIds
}

export function buildAwaitingInputSessions(
	sessionIds: Iterable<string>,
	sessionsById: Map<string, Session>,
): AwaitingInputSession[] {
	const awaitingSessions: AwaitingInputSession[] = []
	for (const sessionId of sessionIds) {
		const session = sessionsById.get(sessionId)
		if (!session) continue
		if (session.time.archived) continue

		const parentId = session.parentID ?? null
		awaitingSessions.push({
			id: session.id,
			title: session.title.trim() || session.id.substring(0, 8),
			parentId,
			parentTitle: parentId ? (sessionsById.get(parentId)?.title ?? null) : null,
		})
	}
	awaitingSessions.sort(compareAwaitingInputSessions)
	return awaitingSessions
}

export function awaitingInputSignature(sessions: AwaitingInputSession[]): string {
	const sortedSessions = [...sessions].sort(compareAwaitingInputSessions)
	return sortedSessions
		.map((session) => `${session.id}\u0000${session.title}\u0000${session.parentId}\u0000${session.parentTitle}`)
		.join("\n")
}
