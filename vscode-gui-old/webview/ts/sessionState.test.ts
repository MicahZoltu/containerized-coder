import { test, describe } from "node:test"
import assert from "node:assert"
import {
	excludeDismissedAwaitingSessions,
	isAwaitingQuestionOperation,
	isAwaitingSessionFullyDismissed,
	selectFaviconState,
} from "./sessionState.js"

function makeQuestionOperation(overrides: Partial<Parameters<typeof isAwaitingQuestionOperation>[0]> = {}) {
	return { type: "tool", tool: "question", state: "running", status: "running", ...overrides }
}

function makeAwaitingSession(
	id: string,
	pendingQuestionCallIds: string[],
	overrides: { hasPendingPermission?: boolean } = {},
) {
	return { id, pendingQuestionCallIds, hasPendingPermission: overrides.hasPendingPermission ?? false }
}

describe("isAwaitingQuestionOperation", () => {
	test("reports a running question with no resolution as awaiting input", () => {
		assert.strictEqual(isAwaitingQuestionOperation(makeQuestionOperation()), true)
	})

	test("reports a dismissed question as not awaiting input", () => {
		assert.strictEqual(isAwaitingQuestionOperation(makeQuestionOperation({ dismissed: true })), false)
	})

	test("reports a question the session resolved as not awaiting input", () => {
		assert.strictEqual(isAwaitingQuestionOperation(makeQuestionOperation({ status: "complete" })), false)
		assert.strictEqual(isAwaitingQuestionOperation(makeQuestionOperation({ status: "error" })), false)
		assert.strictEqual(isAwaitingQuestionOperation(makeQuestionOperation({ state: "completed" })), false)
	})

	test("ignores operations that are not the question tool", () => {
		assert.strictEqual(isAwaitingQuestionOperation(makeQuestionOperation({ tool: "bash" })), false)
		assert.strictEqual(isAwaitingQuestionOperation(makeQuestionOperation({ type: "text" })), false)
	})
})

describe("selectFaviconState", () => {
	test("shows the awaiting-input state while the current session waits on the user", () => {
		assert.strictEqual(
			selectFaviconState({
				currentSessionAwaitingInput: true,
				otherSessionAwaitingInput: true,
				currentSessionRunning: true,
			}),
			"awaiting-input",
		)
	})

	test("clearing the current session's awaiting state falls back to idle when nothing else is happening", () => {
		assert.strictEqual(
			selectFaviconState({
				currentSessionAwaitingInput: false,
				otherSessionAwaitingInput: false,
				currentSessionRunning: false,
			}),
			"ready",
		)
	})

	test("a different session awaiting input outranks an idle current session", () => {
		assert.strictEqual(
			selectFaviconState({
				currentSessionAwaitingInput: false,
				otherSessionAwaitingInput: true,
				currentSessionRunning: false,
			}),
			"other-session-awaiting-input",
		)
	})

	test("a different session awaiting input outranks a running current session", () => {
		assert.strictEqual(
			selectFaviconState({
				currentSessionAwaitingInput: false,
				otherSessionAwaitingInput: true,
				currentSessionRunning: true,
			}),
			"other-session-awaiting-input",
		)
	})

	test("a running current session outranks an idle current session", () => {
		assert.strictEqual(
			selectFaviconState({
				currentSessionAwaitingInput: false,
				otherSessionAwaitingInput: false,
				currentSessionRunning: true,
			}),
			"running",
		)
	})
})

describe("isAwaitingSessionFullyDismissed", () => {
	test("reports a session whose only pending question was dismissed as dismissed", () => {
		const session = makeAwaitingSession("session-x", ["call-dismissed"])

		assert.strictEqual(isAwaitingSessionFullyDismissed(session, new Set(["call-dismissed"])), true)
	})

	test("reports a session with a pending question that was not dismissed as awaiting", () => {
		const session = makeAwaitingSession("session-x", ["call-dismissed", "call-new"])

		assert.strictEqual(isAwaitingSessionFullyDismissed(session, new Set(["call-dismissed"])), false)
	})

	test("reports a session with a pending permission as awaiting even when its question was dismissed", () => {
		const session = makeAwaitingSession("session-x", ["call-dismissed"], { hasPendingPermission: true })

		assert.strictEqual(isAwaitingSessionFullyDismissed(session, new Set(["call-dismissed"])), false)
	})

	test("reports a session with no question identity as awaiting", () => {
		const session = makeAwaitingSession("session-x", [])

		assert.strictEqual(isAwaitingSessionFullyDismissed(session, new Set(["call-dismissed"])), false)
	})

	test("reports a session with nothing dismissed as awaiting", () => {
		const session = makeAwaitingSession("session-x", ["call-pending"])

		assert.strictEqual(isAwaitingSessionFullyDismissed(session, new Set()), false)
	})
})

describe("excludeDismissedAwaitingSessions", () => {
	test("drops the session whose question was dismissed and keeps the rest", () => {
		const sessions = [
			{ id: "session-dismissed", title: "Dismissed", pendingQuestionCallIds: ["call-dismissed"], hasPendingPermission: false },
			{ id: "session-waiting", title: "Waiting", pendingQuestionCallIds: ["call-waiting"], hasPendingPermission: false },
		]

		const remaining = excludeDismissedAwaitingSessions(sessions, new Set(["call-dismissed"]))

		assert.deepStrictEqual(remaining, [
			{ id: "session-waiting", title: "Waiting", pendingQuestionCallIds: ["call-waiting"], hasPendingPermission: false },
		])
	})

	test("keeps the original list when nothing was dismissed", () => {
		const sessions = [makeAwaitingSession("session-waiting", ["call-waiting"])]

		assert.deepStrictEqual(excludeDismissedAwaitingSessions(sessions, new Set()), sessions)
	})

	test("does not mutate the incoming list", () => {
		const sessions = [makeAwaitingSession("session-dismissed", ["call-dismissed"])]

		excludeDismissedAwaitingSessions(sessions, new Set(["call-dismissed"]))

		assert.deepStrictEqual(sessions, [makeAwaitingSession("session-dismissed", ["call-dismissed"])])
	})

	test("a new question in a dismissed session brings the other-session state back while viewing another session", () => {
		const dismissedQuestionCallIds = new Set(["call-dismissed"])
		const currentSessionId = "session-y"

		const whileDismissed = excludeDismissedAwaitingSessions(
			[makeAwaitingSession("session-x", ["call-dismissed"])],
			dismissedQuestionCallIds,
		)
		assert.strictEqual(whileDismissed.length, 0)
		assert.strictEqual(
			selectFaviconState({
				currentSessionAwaitingInput: whileDismissed.some((session) => session.id === currentSessionId),
				otherSessionAwaitingInput: whileDismissed.some((session) => session.id !== currentSessionId),
				currentSessionRunning: false,
			}),
			"ready",
		)

		const afterNewQuestion = excludeDismissedAwaitingSessions(
			[makeAwaitingSession("session-x", ["call-dismissed", "call-new"])],
			dismissedQuestionCallIds,
		)
		assert.deepStrictEqual(afterNewQuestion.map((session) => session.id), ["session-x"])
		assert.strictEqual(
			selectFaviconState({
				currentSessionAwaitingInput: afterNewQuestion.some((session) => session.id === currentSessionId),
				otherSessionAwaitingInput: afterNewQuestion.some((session) => session.id !== currentSessionId),
				currentSessionRunning: false,
			}),
			"other-session-awaiting-input",
		)
	})
})
