import { test, describe } from "node:test"
import assert from "node:assert"
import { InFlightPartTracker, inFlightPartDisplayText, MISSING_EARLIER_CONTENT_PREFIX } from "./inFlightPartTracker"
import type { ReasoningPart, TextPart } from "./types/backend"

function makeTextPart(overrides: Partial<TextPart> = {}): TextPart {
	return {
		id: "part-1",
		sessionID: "session-1",
		messageID: "msg-1",
		type: "text",
		text: "",
		time: { start: 1000 },
		...overrides,
	}
}

function makeReasoningPart(overrides: Partial<ReasoningPart> = {}): ReasoningPart {
	return {
		id: "part-2",
		sessionID: "session-1",
		messageID: "msg-1",
		type: "reasoning",
		text: "",
		time: { start: 1000 },
		...overrides,
	}
}

describe("InFlightPartTracker", () => {
	test("accumulates deltas for an upserted part", () => {
		const tracker = new InFlightPartTracker()
		tracker.upsertPart(makeTextPart())
		tracker.applyDelta("session-1", "msg-1", "part-1", "Hello")
		tracker.applyDelta("session-1", "msg-1", "part-1", " world")

		const tracked = tracker.get("part-1")
		assert.strictEqual(tracked?.text, "Hello world")
		assert.strictEqual(tracked?.missingEarlierContent, false)
	})

	test("upsertPart evicts the entry once the part has an end time", () => {
		const tracker = new InFlightPartTracker()
		tracker.upsertPart(makeTextPart())
		tracker.applyDelta("session-1", "msg-1", "part-1", "Hello")

		tracker.upsertPart(makeTextPart({ text: "Hello", time: { start: 1000, end: 2000 } }))

		assert.strictEqual(tracker.get("part-1"), undefined)
	})

	test("upsertPart refreshes the part shell without discarding accumulated text", () => {
		const tracker = new InFlightPartTracker()
		tracker.upsertPart(makeTextPart())
		tracker.applyDelta("session-1", "msg-1", "part-1", "Hello")

		tracker.upsertPart(makeTextPart({ metadata: { foo: "bar" } }))

		const tracked = tracker.get("part-1")
		assert.strictEqual(tracked?.text, "Hello")
		assert.deepStrictEqual(tracked?.part?.metadata, { foo: "bar" })
	})

	test("a delta for an unknown part creates an orphan flagged as missing earlier content", () => {
		const tracker = new InFlightPartTracker()
		let orphanCallbackCount = 0
		tracker.onOrphanPart = (sessionID, messageID, partID) => {
			orphanCallbackCount++
			assert.strictEqual(sessionID, "session-1")
			assert.strictEqual(messageID, "msg-1")
			assert.strictEqual(partID, "part-9")
		}

		tracker.applyDelta("session-1", "msg-1", "part-9", "middle of a stream")
		tracker.applyDelta("session-1", "msg-1", "part-9", " continues")

		const tracked = tracker.get("part-9")
		assert.strictEqual(tracked?.text, "middle of a stream continues")
		assert.strictEqual(tracked?.missingEarlierContent, true)
		assert.strictEqual(tracked?.part, undefined)
		assert.strictEqual(orphanCallbackCount, 1)
	})

	test("resolvePart fills in the orphan's part while preserving text and the missing flag", () => {
		const tracker = new InFlightPartTracker()
		tracker.applyDelta("session-1", "msg-1", "part-2", "thinking fragment")

		tracker.resolvePart(makeReasoningPart())

		const tracked = tracker.get("part-2")
		assert.strictEqual(tracked?.part?.type, "reasoning")
		assert.strictEqual(tracked?.text, "thinking fragment")
		assert.strictEqual(tracked?.missingEarlierContent, true)
	})

	test("resolvePart is a no-op for unknown parts", () => {
		const tracker = new InFlightPartTracker()
		tracker.resolvePart(makeReasoningPart())
		assert.strictEqual(tracker.get("part-2"), undefined)
	})

	test("evictSession removes only the given session's entries", () => {
		const tracker = new InFlightPartTracker()
		tracker.upsertPart(makeTextPart())
		tracker.upsertPart(makeReasoningPart({ id: "part-3", sessionID: "session-2", messageID: "msg-2" }))

		tracker.evictSession("session-1")

		assert.strictEqual(tracker.get("part-1"), undefined)
		assert.strictEqual(tracker.get("part-3")?.sessionID, "session-2")
	})

	test("markAllMissing flags every tracked entry", () => {
		const tracker = new InFlightPartTracker()
		tracker.upsertPart(makeTextPart())
		tracker.upsertPart(makeReasoningPart({ id: "part-3", sessionID: "session-2", messageID: "msg-2" }))

		tracker.markAllMissing()

		assert.strictEqual(tracker.get("part-1")?.missingEarlierContent, true)
		assert.strictEqual(tracker.get("part-3")?.missingEarlierContent, true)
	})

	test("clear removes all entries", () => {
		const tracker = new InFlightPartTracker()
		tracker.upsertPart(makeTextPart())
		tracker.clear()
		assert.strictEqual(tracker.getForSession("session-1").length, 0)
	})

	test("getForSession returns only entries belonging to the session", () => {
		const tracker = new InFlightPartTracker()
		tracker.upsertPart(makeTextPart())
		tracker.upsertPart(makeReasoningPart({ id: "part-3", sessionID: "session-2", messageID: "msg-2" }))

		const sessionOneParts = tracker.getForSession("session-1")
		assert.strictEqual(sessionOneParts.length, 1)
		assert.strictEqual(sessionOneParts[0].messageID, "msg-1")
	})
})

describe("inFlightPartDisplayText", () => {
	test("returns the accumulated text verbatim when nothing is missing", () => {
		const tracker = new InFlightPartTracker()
		tracker.upsertPart(makeTextPart())
		tracker.applyDelta("session-1", "msg-1", "part-1", "Hello")

		const tracked = tracker.get("part-1")
		assert.ok(tracked)
		assert.strictEqual(inFlightPartDisplayText(tracked), "Hello")
	})

	test("prefixes the text when earlier content is missing", () => {
		const tracker = new InFlightPartTracker()
		tracker.applyDelta("session-1", "msg-1", "part-9", "fragment")

		const tracked = tracker.get("part-9")
		assert.ok(tracked)
		assert.strictEqual(inFlightPartDisplayText(tracked), `${MISSING_EARLIER_CONTENT_PREFIX}fragment`)
	})
})
