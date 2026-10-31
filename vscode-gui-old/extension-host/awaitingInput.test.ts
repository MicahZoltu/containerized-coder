import { test, describe } from "node:test"
import assert from "node:assert"
import { computeAwaitingInputReasons, buildAwaitingInputSessions, awaitingInputSignature, excludeDismissedQuestions, dismissedQuestionSessionIdsNeedingHistory, pruneDismissedQuestionIdentities, readDismissedQuestionIdentities, recordDismissedQuestionIdentity, stampDismissedQuestionState } from "./awaitingInput"
import type { DismissedQuestionIdentity, SessionHistory } from "./awaitingInput"
import type { Part, QuestionRequest, PermissionRequest, Session, ToolPart } from "./types/backend"
import type { ToolOperation } from "./types/operations"

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
	return {
		id,
		title: `Title ${id}`,
		time: { created: 1, updated: 1 },
		...overrides,
	}
}

function makeQuestion(sessionID: string, callID?: string): QuestionRequest {
	const question: QuestionRequest = { id: `question-${sessionID}`, sessionID, questions: [] }
	if (callID) question.tool = { messageID: `message-${sessionID}`, callID }
	return question
}

function makeQuestionToolPart(sessionID: string, callID: string, status: "pending" | "running" | "completed"): ToolPart {
	return {
		id: `part-${callID}`,
		sessionID,
		messageID: `message-${sessionID}`,
		type: "tool",
		callID,
		tool: "question",
		state: status === "completed"
			? { status: "completed", input: {}, output: "", title: "", metadata: {}, time: { start: 1, end: 2 } }
			: status === "pending"
				? { status: "pending", input: {}, raw: "" }
				: { status: "running", input: {}, time: { start: 1 } },
	}
}

function makeSessionHistory(sessionID: string, parts: Part[]): SessionHistory {
	return [{
		info: {
			id: `message-${sessionID}`,
			sessionID,
			role: "user",
			time: { created: 1 },
			agent: "build",
			model: { providerID: "provider", modelID: "model" },
		},
		parts,
	}]
}

function makePermission(sessionID: string): PermissionRequest {
	return {
		id: `permission-${sessionID}`,
		sessionID,
		permission: "read",
		patterns: [],
		metadata: {},
		always: [],
	}
}

describe("computeAwaitingInputReasons", () => {
	test("collects the pending question call ids and permission flag per session", () => {
		const reasons = computeAwaitingInputReasons(
			[makeQuestion("session-1", "call-1"), makeQuestion("session-2", "call-2"), makeQuestion("session-1", "call-3")],
			[makePermission("session-2"), makePermission("session-3")],
		)

		assert.deepStrictEqual(reasons.get("session-1"), {
			pendingQuestionCallIds: ["call-1", "call-3"],
			hasPendingPermission: false,
		})
		assert.deepStrictEqual(reasons.get("session-2"), {
			pendingQuestionCallIds: ["call-2"],
			hasPendingPermission: true,
		})
		assert.deepStrictEqual(reasons.get("session-3"), {
			pendingQuestionCallIds: [],
			hasPendingPermission: true,
		})
	})

	test("returns an empty map when both inputs are empty", () => {
		assert.deepStrictEqual([...computeAwaitingInputReasons([], [])], [])
	})

	test("dedupes a session id repeated across multiple permission entries", () => {
		const reasons = computeAwaitingInputReasons([], [makePermission("session-1"), makePermission("session-1")])

		assert.deepStrictEqual([...reasons.keys()], ["session-1"])
		assert.strictEqual(reasons.get("session-1")?.hasPendingPermission, true)
	})

	test("omits a question that carries no tool call id", () => {
		const reasons = computeAwaitingInputReasons([makeQuestion("session-1")], [])

		assert.deepStrictEqual(reasons.get("session-1")?.pendingQuestionCallIds, [])
	})
})

describe("buildAwaitingInputSessions", () => {
	test("resolves parent title and falls back to the id prefix for empty titles", () => {
		const sessionsById = new Map<string, Session>([
			["parent-session", makeSession("parent-session", { title: "Parent Session" })],
			["child-session", makeSession("child-session", { title: "", parentID: "parent-session" })],
			["orphan-session", makeSession("orphan-session", { title: "" })],
		])
		const reasons = computeAwaitingInputReasons(
			[makeQuestion("child-session", "call-child"), makeQuestion("orphan-session", "call-orphan")],
			[],
		)

		const awaitingSessions = buildAwaitingInputSessions(reasons, sessionsById)

		assert.deepStrictEqual(awaitingSessions, [
			{
				id: "orphan-session",
				title: "orphan-s",
				parentId: null,
				parentTitle: null,
				pendingQuestionCallIds: ["call-orphan"],
				hasPendingPermission: false,
			},
			{
				id: "child-session",
				title: "child-se",
				parentId: "parent-session",
				parentTitle: "Parent Session",
				pendingQuestionCallIds: ["call-child"],
				hasPendingPermission: false,
			},
		])
	})

	test("skips archived sessions and ids with no matching session", () => {
		const sessionsById = new Map<string, Session>([
			["active-session", makeSession("active-session")],
			["archived-session", makeSession("archived-session", { time: { created: 1, updated: 1, archived: 2 } })],
		])
		const reasons = computeAwaitingInputReasons(
			[
				makeQuestion("active-session", "call-active"),
				makeQuestion("archived-session", "call-archived"),
				makeQuestion("missing-session", "call-missing"),
			],
			[],
		)

		const awaitingSessions = buildAwaitingInputSessions(reasons, sessionsById)

		assert.strictEqual(awaitingSessions.length, 1)
		assert.strictEqual(awaitingSessions[0].id, "active-session")
	})

	test("keeps a parentId with a null parentTitle when the parent is absent", () => {
		const sessionsById = new Map<string, Session>([
			["child-session", makeSession("child-session", { parentID: "missing-parent" })],
		])
		const reasons = computeAwaitingInputReasons([makeQuestion("child-session", "call-child")], [])

		const awaitingSessions = buildAwaitingInputSessions(reasons, sessionsById)

		assert.deepStrictEqual(awaitingSessions, [
			{
				id: "child-session",
				title: "Title child-session",
				parentId: "missing-parent",
				parentTitle: null,
				pendingQuestionCallIds: ["call-child"],
				hasPendingPermission: false,
			},
		])
	})

	test("returns an empty array when there are no sessions", () => {
		assert.deepStrictEqual(buildAwaitingInputSessions(new Map(), new Map()), [])
	})

	test("orders deterministically by parent title, then title, then id", () => {
		const sessionsById = new Map<string, Session>([
			["session-a", makeSession("session-a", { title: "Beta" })],
			["session-b", makeSession("session-b", { title: "Alpha" })],
			["session-c", makeSession("session-c", { title: "Alpha" })],
			["parent-session", makeSession("parent-session", { title: "A Parent" })],
			["session-d", makeSession("session-d", { title: "Beta", parentID: "parent-session" })],
		])
		const reasons = computeAwaitingInputReasons(
			[
				makeQuestion("session-a", "call-a"),
				makeQuestion("session-b", "call-b"),
				makeQuestion("session-c", "call-c"),
				makeQuestion("session-d", "call-d"),
			],
			[],
		)

		const forward = buildAwaitingInputSessions(reasons, sessionsById)
		const reversed = buildAwaitingInputSessions(new Map([...reasons].reverse()), sessionsById)

		assert.deepStrictEqual(forward, reversed)
		assert.deepStrictEqual(
			forward.map((session) => session.id),
			["session-b", "session-c", "session-a", "session-d"],
		)
	})
})

describe("awaitingInputSignature", () => {
	test("is empty for an empty list", () => {
		assert.strictEqual(awaitingInputSignature([]), "")
	})

	test("is non-empty for a non-empty list so the non-empty to empty transition is detectable", () => {
		const sessionsById = new Map<string, Session>([["session-a", makeSession("session-a")]])
		const reasons = computeAwaitingInputReasons([makeQuestion("session-a", "call-a")], [])
		const sessions = buildAwaitingInputSessions(reasons, sessionsById)

		assert.notStrictEqual(awaitingInputSignature(sessions), "")
	})

	test("is order-independent for the same set and changes with membership or details", () => {
		const sessionsById = new Map<string, Session>([
			["session-a", makeSession("session-a", { title: "Alpha" })],
			["session-b", makeSession("session-b", { title: "Beta" })],
		])
		const bothReasons = computeAwaitingInputReasons(
			[makeQuestion("session-a", "call-a"), makeQuestion("session-b", "call-b")],
			[],
		)

		const both = buildAwaitingInputSessions(bothReasons, sessionsById)
		const reversed = [...both].reverse()

		assert.strictEqual(awaitingInputSignature(both), awaitingInputSignature(reversed))

		const singleReasons = computeAwaitingInputReasons([makeQuestion("session-a", "call-a")], [])
		const single = buildAwaitingInputSessions(singleReasons, sessionsById)
		assert.notStrictEqual(awaitingInputSignature(both), awaitingInputSignature(single))

		const renamedById = new Map<string, Session>([
			["session-a", makeSession("session-a", { title: "Alpha Renamed" })],
			["session-b", makeSession("session-b", { title: "Beta" })],
		])
		const renamed = buildAwaitingInputSessions(bothReasons, renamedById)
		assert.notStrictEqual(awaitingInputSignature(both), awaitingInputSignature(renamed))
	})

	test("changes when a session reports a different pending question", () => {
		const sessionsById = new Map<string, Session>([["session-a", makeSession("session-a")]])

		const first = buildAwaitingInputSessions(
			computeAwaitingInputReasons([makeQuestion("session-a", "call-first")], []),
			sessionsById,
		)
		const second = buildAwaitingInputSessions(
			computeAwaitingInputReasons([makeQuestion("session-a", "call-second")], []),
			sessionsById,
		)
		const permissionFollowUp = buildAwaitingInputSessions(
			computeAwaitingInputReasons([makeQuestion("session-a", "call-first")], [makePermission("session-a")]),
			sessionsById,
		)

		assert.notStrictEqual(awaitingInputSignature(first), awaitingInputSignature(second))
		assert.notStrictEqual(awaitingInputSignature(first), awaitingInputSignature(permissionFollowUp))
	})
})

function makeToolQuestionOperation(callID: string): ToolOperation {
	return {
		id: `operation-${callID}`,
		timestamp: 1,
		expanded: true,
		status: "running",
		sessionId: "session-1",
		messageId: "message-1",
		partId: "part-1",
		type: "tool",
		title: "question",
		tool: "question",
		callID,
		state: "running",
	}
}

describe("excludeDismissedQuestions", () => {
	test("filters out the question the user dismissed", () => {
		const dismissedQuestionIdentities: DismissedQuestionIdentity[] = [
			{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" },
		]

		const visibleQuestions = excludeDismissedQuestions(
			[makeQuestion("session-1", "call-1"), makeQuestion("session-2", "call-2")],
			dismissedQuestionIdentities,
		)

		assert.deepStrictEqual(visibleQuestions.map((question) => question.id), ["question-session-2"])
	})

	test("filters out a re-derived question by its tool call id", () => {
		const visibleQuestions = excludeDismissedQuestions(
			[{ ...makeQuestion("session-1", "call-1"), id: "different-request-id" }],
			[{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" }],
		)

		assert.deepStrictEqual(visibleQuestions, [])
	})

	test("keeps an identity whose request id is not resolved yet filtering by its call id", () => {
		const visibleQuestions = excludeDismissedQuestions(
			[makeQuestion("session-1", "call-1")],
			[{ requestId: null, callId: "call-1", sessionId: "session-1" }],
		)

		assert.deepStrictEqual(visibleQuestions, [])
	})
})

describe("recordDismissedQuestionIdentity", () => {
	test("adds an identity recorded before its request id is known", () => {
		const identities = recordDismissedQuestionIdentity([], { requestId: null, callId: "call-1", sessionId: "session-1" })

		assert.deepStrictEqual(identities, [{ requestId: null, callId: "call-1", sessionId: "session-1" }])
	})

	test("merges the request id into the identity that shares its call id", () => {
		const identities = recordDismissedQuestionIdentity(
			[{ requestId: null, callId: "call-1", sessionId: "session-1" }],
			{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" },
		)

		assert.deepStrictEqual(identities, [{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" }])
	})

	test("keeps the request id and session id a later record does not repeat", () => {
		const identities = recordDismissedQuestionIdentity(
			[{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" }],
			{ requestId: null, callId: "call-1", sessionId: null },
		)

		assert.deepStrictEqual(identities, [{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" }])
	})

	test("keeps a dismissal for another call id alongside the existing one", () => {
		const identities = recordDismissedQuestionIdentity(
			[{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" }],
			{ requestId: null, callId: "call-2", sessionId: "session-2" },
		)

		assert.deepStrictEqual(identities.map((identity) => identity.callId), ["call-1", "call-2"])
	})
})

describe("pruneDismissedQuestionIdentities", () => {
	test("keeps a dismissal the pending list dropped while history still reports the call running", () => {
		const dismissedQuestionIdentities: DismissedQuestionIdentity[] = [
			{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" },
		]
		const sessionHistories = new Map<string, SessionHistory>([
			["session-1", makeSessionHistory("session-1", [makeQuestionToolPart("session-1", "call-1", "running")])],
		])

		const pruned = pruneDismissedQuestionIdentities(dismissedQuestionIdentities, [], sessionHistories)

		assert.deepStrictEqual(pruned, dismissedQuestionIdentities)
	})

	test("prunes a dismissal once its history no longer reports the call as awaiting input", () => {
		const sessionHistories = new Map<string, SessionHistory>([
			["session-1", makeSessionHistory("session-1", [makeQuestionToolPart("session-1", "call-1", "completed")])],
		])

		const pruned = pruneDismissedQuestionIdentities(
			[{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" }],
			[],
			sessionHistories,
		)

		assert.deepStrictEqual(pruned, [])
	})

	test("prunes a dismissal whose session history no longer holds the call at all", () => {
		const sessionHistories = new Map<string, SessionHistory>([["session-1", makeSessionHistory("session-1", [])]])

		const pruned = pruneDismissedQuestionIdentities(
			[{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" }],
			[],
			sessionHistories,
		)

		assert.deepStrictEqual(pruned, [])
	})

	test("prunes an identity whose request id never resolved only once its history stops reporting the call", () => {
		const dismissedQuestionIdentities: DismissedQuestionIdentity[] = [
			{ requestId: null, callId: "call-1", sessionId: "session-1" },
		]
		const stillRunning = new Map<string, SessionHistory>([
			["session-1", makeSessionHistory("session-1", [makeQuestionToolPart("session-1", "call-1", "pending")])],
		])
		const finished = new Map<string, SessionHistory>([
			["session-1", makeSessionHistory("session-1", [makeQuestionToolPart("session-1", "call-1", "completed")])],
		])

		assert.deepStrictEqual(pruneDismissedQuestionIdentities(dismissedQuestionIdentities, [], stillRunning), dismissedQuestionIdentities)
		assert.deepStrictEqual(pruneDismissedQuestionIdentities(dismissedQuestionIdentities, [], finished), [])
	})

	test("keeps a dismissal the pending list still names without reading any history", () => {
		const dismissedQuestionIdentities: DismissedQuestionIdentity[] = [
			{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" },
		]

		const pruned = pruneDismissedQuestionIdentities(
			dismissedQuestionIdentities,
			[makeQuestion("session-1", "call-1")],
			new Map(),
		)

		assert.deepStrictEqual(pruned, dismissedQuestionIdentities)
	})

	test("keeps a dismissal whose session history could not be read", () => {
		const dismissedQuestionIdentities: DismissedQuestionIdentity[] = [
			{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" },
		]

		const pruned = pruneDismissedQuestionIdentities(dismissedQuestionIdentities, [], new Map())

		assert.deepStrictEqual(pruned, dismissedQuestionIdentities)
	})

	test("prunes a dismissal with no known session once the pending list stops naming it", () => {
		const pruned = pruneDismissedQuestionIdentities(
			[{ requestId: null, callId: "call-1", sessionId: null }],
			[],
			new Map(),
		)

		assert.deepStrictEqual(pruned, [])
	})
})

describe("dismissedQuestionSessionIdsNeedingHistory", () => {
	test("names the session of every dismissal the pending list no longer names", () => {
		const sessionIds = dismissedQuestionSessionIdsNeedingHistory(
			[
				{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" },
				{ requestId: "question-session-2", callId: "call-2", sessionId: "session-2" },
				{ requestId: null, callId: "call-3", sessionId: "session-2" },
				{ requestId: null, callId: "call-4", sessionId: null },
			],
			[makeQuestion("session-2", "call-2")],
		)

		assert.deepStrictEqual(sessionIds, ["session-1", "session-2"])
	})

	test("names no session when every dismissal is still listed as pending", () => {
		const sessionIds = dismissedQuestionSessionIdsNeedingHistory(
			[{ requestId: "question-session-1", callId: "call-1", sessionId: "session-1" }],
			[makeQuestion("session-1", "call-1")],
		)

		assert.deepStrictEqual(sessionIds, [])
	})
})

describe("stampDismissedQuestionState", () => {
	test("normalizes a dismissed question to the resolved state the panel shows", () => {
		const stamped = stampDismissedQuestionState(makeToolQuestionOperation("call-1"), new Set(["call-1"]))

		assert.strictEqual(stamped.type, "tool")
		if (stamped.type !== "tool") return
		assert.strictEqual(stamped.dismissed, true)
		assert.strictEqual(stamped.state, "completed")
		assert.strictEqual(stamped.status, "complete")
	})

	test("leaves a question the user did not dismiss untouched", () => {
		const operation = makeToolQuestionOperation("call-1")

		assert.strictEqual(stampDismissedQuestionState(operation, new Set()), operation)
	})
})

describe("readDismissedQuestionIdentities", () => {
	test("keeps the well formed entries and drops the rest", () => {
		const identities = readDismissedQuestionIdentities([
			{ requestId: "question-1", callId: "call-1", sessionId: "session-1" },
			{ callId: "call-2" },
			{ requestId: "question-3" },
			"not an identity",
			null,
		])

		assert.deepStrictEqual(identities, [
			{ requestId: "question-1", callId: "call-1", sessionId: "session-1" },
			{ requestId: null, callId: "call-2", sessionId: null },
		])
	})

	test("returns an empty list for a value that is not a list", () => {
		assert.deepStrictEqual(readDismissedQuestionIdentities(undefined), [])
	})
})
