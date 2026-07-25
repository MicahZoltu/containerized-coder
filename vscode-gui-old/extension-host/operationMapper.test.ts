import { test, describe } from "node:test"
import assert from "node:assert"
import { messagesToOperations, mergeInFlightOperations, partToOperation } from "./operationMapper"
import type { MessageInfo, TextPart } from "./types/backend"
import type { Operation, TextOperation } from "./types/operations"

const userInfo: MessageInfo = {
	id: "msg-user-1",
	sessionID: "session-1",
	role: "user",
	time: { created: 1000 },
	agent: "build",
	model: { providerID: "openai", modelID: "gpt-4" },
}

const assistantInfo: MessageInfo = {
	id: "msg-assistant-1",
	sessionID: "session-1",
	role: "assistant",
	time: { created: 1001 },
	parentID: "msg-user-1",
	modelID: "gpt-4",
	providerID: "openai",
	agent: "build",
	path: { cwd: "/workspace", root: "/workspace" },
}

function makeTextPart(overrides: Partial<TextPart> = {}): TextPart {
	return {
		id: "part-1",
		sessionID: "session-1",
		messageID: "msg-assistant-1",
		type: "text",
		text: "",
		time: { start: 1002 },
		...overrides,
	}
}

describe("messagesToOperations", () => {
	test("converts a user text message into a collapsed user-message operation", () => {
		const operations = messagesToOperations("session-1", [
			{ info: userInfo, parts: [{ ...makeTextPart(), messageID: userInfo.id, text: "hello" }] },
		])

		assert.strictEqual(operations.length, 1)
		assert.strictEqual(operations[0].type, "user-message")
		assert.strictEqual(operations[0].content, "hello")
		assert.strictEqual(operations[0].expanded, false)
		assert.strictEqual(operations[0].messageId, userInfo.id)
	})

	test("skips user messages without text content", () => {
		const operations = messagesToOperations("session-1", [{ info: userInfo, parts: [] }])
		assert.strictEqual(operations.length, 0)
	})

	test("converts assistant parts into collapsed operations", () => {
		const operations = messagesToOperations("session-1", [
			{ info: assistantInfo, parts: [makeTextPart({ text: "done", time: { start: 1002, end: 1003 } })] },
		])

		assert.strictEqual(operations.length, 1)
		assert.strictEqual(operations[0].type, "text")
		assert.strictEqual(operations[0].content, "done")
		assert.strictEqual(operations[0].status, "complete")
		assert.strictEqual(operations[0].expanded, false)
	})

	test("appends an expanded error operation when the assistant message has an error", () => {
		const operations = messagesToOperations("session-1", [
			{
				info: { ...assistantInfo, error: { name: "UnknownError", data: { message: "boom" } } },
				parts: [],
			},
		])

		assert.strictEqual(operations.length, 1)
		assert.strictEqual(operations[0].type, "error")
		assert.strictEqual(operations[0].expanded, true)
	})
})

describe("mergeInFlightOperations", () => {
	function pendingHistoryOperation(): Operation {
		const op = partToOperation(makeTextPart(), assistantInfo) as TextOperation
		op.expanded = false
		return op
	}

	function inFlightOperation(text: string): Operation {
		return partToOperation(makeTextPart({ text }), assistantInfo) as TextOperation
	}

	test("replaces a pending history operation with the in-flight version", () => {
		const merged = mergeInFlightOperations([pendingHistoryOperation()], [inFlightOperation("streamed so far")])

		assert.strictEqual(merged.length, 1)
		assert.strictEqual(merged[0].type, "text")
		assert.strictEqual((merged[0] as TextOperation).content, "streamed so far")
	})

	test("never replaces a completed history operation", () => {
		const completed = partToOperation(
			makeTextPart({ text: "full text", time: { start: 1002, end: 1003 } }),
			assistantInfo,
		) as TextOperation

		const merged = mergeInFlightOperations([completed], [inFlightOperation("partial")])

		assert.strictEqual(merged.length, 1)
		assert.strictEqual((merged[0] as TextOperation).content, "full text")
		assert.strictEqual(merged[0].status, "complete")
	})

	test("appends in-flight operations missing from the history snapshot", () => {
		const merged = mergeInFlightOperations([], [inFlightOperation("brand new part")])

		assert.strictEqual(merged.length, 1)
		assert.strictEqual((merged[0] as TextOperation).content, "brand new part")
	})

	test("returns the original operations when there is nothing to merge", () => {
		const operations = [pendingHistoryOperation()]
		assert.strictEqual(mergeInFlightOperations(operations, []), operations)
	})
})
