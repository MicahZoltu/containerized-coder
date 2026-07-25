import type { ReasoningPart, TextPart } from "./types/backend"

/**
 * Tracks the one piece of state the opencode server never persists mid-stream:
 * the accumulated text of in-flight text/reasoning parts. The server writes a
 * part to storage when streaming starts (with empty text) and again when it
 * ends (with full text); in between, the text exists only in message.part.delta
 * events. This tracker accumulates those deltas for every session, whether or
 * not a panel is currently subscribed, so a session switch can catch up.
 *
 * Every entry is evicted as soon as the server can provide the state itself
 * (part completion, part removal, session idle, or backend stop), keeping the
 * server the source of truth everywhere else.
 */

export interface TrackedInFlightPart {
	sessionID: string
	messageID: string
	part: TextPart | ReasoningPart | undefined
	text: string
	missingEarlierContent: boolean
}

export const MISSING_EARLIER_CONTENT_PREFIX = "*(missing earlier content)*\n\n"

export function inFlightPartDisplayText(tracked: TrackedInFlightPart): string {
	return tracked.missingEarlierContent ? MISSING_EARLIER_CONTENT_PREFIX + tracked.text : tracked.text
}

export class InFlightPartTracker {
	/**
	 * Fired once when a delta arrives for a part the tracker has never seen.
	 * This happens when the extension host (re)connects to the SSE stream while
	 * a part is already mid-stream: earlier deltas are unrecoverable, but the
	 * part's type can still be resolved from the server.
	 */
	onOrphanPart: ((sessionID: string, messageID: string, partID: string) => void) | null = null

	private parts: Map<string, TrackedInFlightPart> = new Map()

	upsertPart(part: TextPart | ReasoningPart): void {
		if (part.time?.end) {
			this.parts.delete(part.id)
			return
		}
		const existing = this.parts.get(part.id)
		if (existing) {
			existing.part = part
			return
		}
		this.parts.set(part.id, {
			sessionID: part.sessionID,
			messageID: part.messageID,
			part,
			text: "",
			missingEarlierContent: false,
		})
	}

	applyDelta(sessionID: string, messageID: string, partID: string, delta: string): void {
		const existing = this.parts.get(partID)
		if (existing) {
			existing.text += delta
			return
		}
		this.parts.set(partID, { sessionID, messageID, part: undefined, text: delta, missingEarlierContent: true })
		this.onOrphanPart?.(sessionID, messageID, partID)
	}

	resolvePart(part: TextPart | ReasoningPart): void {
		const existing = this.parts.get(part.id)
		if (!existing) return
		existing.part = part
	}

	remove(partID: string): void {
		this.parts.delete(partID)
	}

	evictSession(sessionID: string): void {
		for (const [partID, tracked] of this.parts) {
			if (tracked.sessionID === sessionID) {
				this.parts.delete(partID)
			}
		}
	}

	markAllMissing(): void {
		for (const tracked of this.parts.values()) {
			tracked.missingEarlierContent = true
		}
	}

	clear(): void {
		this.parts.clear()
	}

	get(partID: string): TrackedInFlightPart | undefined {
		return this.parts.get(partID)
	}

	getForSession(sessionID: string): TrackedInFlightPart[] {
		const result: TrackedInFlightPart[] = []
		for (const tracked of this.parts.values()) {
			if (tracked.sessionID === sessionID) {
				result.push(tracked)
			}
		}
		return result
	}
}
