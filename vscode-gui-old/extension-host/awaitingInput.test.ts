import { test, describe } from "node:test"
import assert from "node:assert"
import { computeAwaitingInputSessionIds, buildAwaitingInputSessions, awaitingInputSignature } from "./awaitingInput"
import type { QuestionRequest, PermissionRequest, Session } from "./types/backend"

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
	return {
		id,
		title: `Title ${id}`,
		time: { created: 1, updated: 1 },
		...overrides,
	}
}

function makeQuestion(sessionID: string): QuestionRequest {
	return { id: `question-${sessionID}`, sessionID, questions: [] }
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

describe("computeAwaitingInputSessionIds", () => {
	test("unions and dedupes question and permission session ids", () => {
		const sessionIds = computeAwaitingInputSessionIds(
			[makeQuestion("session-1"), makeQuestion("session-2"), makeQuestion("session-1")],
			[makePermission("session-2"), makePermission("session-3")],
		)

		assert.deepStrictEqual([...sessionIds].sort(), ["session-1", "session-2", "session-3"])
	})

	test("returns an empty set when both inputs are empty", () => {
		assert.deepStrictEqual([...computeAwaitingInputSessionIds([], [])], [])
	})

	test("dedupes a session id repeated across multiple permission entries", () => {
		const sessionIds = computeAwaitingInputSessionIds([], [makePermission("session-1"), makePermission("session-1")])

		assert.deepStrictEqual([...sessionIds], ["session-1"])
	})
})

describe("buildAwaitingInputSessions", () => {
	test("resolves parent title and falls back to the id prefix for empty titles", () => {
		const sessionsById = new Map<string, Session>([
			["parent-session", makeSession("parent-session", { title: "Parent Session" })],
			["child-session", makeSession("child-session", { title: "", parentID: "parent-session" })],
			["orphan-session", makeSession("orphan-session", { title: "" })],
		])

		const awaitingSessions = buildAwaitingInputSessions(["child-session", "orphan-session"], sessionsById)

		assert.deepStrictEqual(awaitingSessions, [
			{ id: "orphan-session", title: "orphan-s", parentId: null, parentTitle: null },
			{ id: "child-session", title: "child-se", parentId: "parent-session", parentTitle: "Parent Session" },
		])
	})

	test("skips archived sessions and ids with no matching session", () => {
		const sessionsById = new Map<string, Session>([
			["active-session", makeSession("active-session")],
			["archived-session", makeSession("archived-session", { time: { created: 1, updated: 1, archived: 2 } })],
		])

		const awaitingSessions = buildAwaitingInputSessions(
			["active-session", "archived-session", "missing-session"],
			sessionsById,
		)

		assert.strictEqual(awaitingSessions.length, 1)
		assert.strictEqual(awaitingSessions[0].id, "active-session")
	})

	test("keeps a parentId with a null parentTitle when the parent is absent", () => {
		const sessionsById = new Map<string, Session>([
			["child-session", makeSession("child-session", { parentID: "missing-parent" })],
		])

		const awaitingSessions = buildAwaitingInputSessions(["child-session"], sessionsById)

		assert.deepStrictEqual(awaitingSessions, [
			{ id: "child-session", title: "Title child-session", parentId: "missing-parent", parentTitle: null },
		])
	})

	test("returns an empty array when there are no session ids", () => {
		assert.deepStrictEqual(buildAwaitingInputSessions([], new Map()), [])
	})

	test("orders deterministically by parent title, then title, then id", () => {
		const sessionsById = new Map<string, Session>([
			["session-a", makeSession("session-a", { title: "Beta" })],
			["session-b", makeSession("session-b", { title: "Alpha" })],
			["session-c", makeSession("session-c", { title: "Alpha" })],
			["parent-session", makeSession("parent-session", { title: "A Parent" })],
			["session-d", makeSession("session-d", { title: "Beta", parentID: "parent-session" })],
		])

		const forward = buildAwaitingInputSessions(["session-a", "session-b", "session-c", "session-d"], sessionsById)
		const reversed = buildAwaitingInputSessions(["session-d", "session-c", "session-b", "session-a"], sessionsById)

		assert.deepStrictEqual(forward, reversed)
		assert.deepStrictEqual(forward.map((session) => session.id), ["session-b", "session-c", "session-a", "session-d"])
	})
})

describe("awaitingInputSignature", () => {
	test("is empty for an empty list", () => {
		assert.strictEqual(awaitingInputSignature([]), "")
	})

	test("is non-empty for a non-empty list so the non-empty to empty transition is detectable", () => {
		const sessionsById = new Map<string, Session>([["session-a", makeSession("session-a")]])
		const sessions = buildAwaitingInputSessions(["session-a"], sessionsById)

		assert.notStrictEqual(awaitingInputSignature(sessions), "")
	})

	test("is order-independent for the same set and changes with membership or details", () => {
		const sessionsById = new Map<string, Session>([
			["session-a", makeSession("session-a", { title: "Alpha" })],
			["session-b", makeSession("session-b", { title: "Beta" })],
		])

		const both = buildAwaitingInputSessions(["session-a", "session-b"], sessionsById)
		const reversed = [...both].reverse()

		assert.strictEqual(awaitingInputSignature(both), awaitingInputSignature(reversed))

		const single = buildAwaitingInputSessions(["session-a"], sessionsById)
		assert.notStrictEqual(awaitingInputSignature(both), awaitingInputSignature(single))

		const renamedById = new Map<string, Session>([
			["session-a", makeSession("session-a", { title: "Alpha Renamed" })],
			["session-b", makeSession("session-b", { title: "Beta" })],
		])
		const renamed = buildAwaitingInputSessions(["session-a", "session-b"], renamedById)
		assert.notStrictEqual(awaitingInputSignature(both), awaitingInputSignature(renamed))
	})
})
