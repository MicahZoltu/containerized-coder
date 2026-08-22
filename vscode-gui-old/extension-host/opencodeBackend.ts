import { spawn, ChildProcess } from "child_process"
import { randomInt } from "crypto"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { log, logError, getOutputChannel } from "./logger"
import type { Operation } from "./types/operations"
import type {
	ServerEvent,
	Part,
	MessageInfo,
	AssistantError,
	Provider,
	Config,
	QuestionRequest,
	QuestionAnswer,
	SessionStatus,
	TodoItem,
	PermissionRequest,
	PermissionReply,
} from "./types/backend"
import { partToOperation, updateOperationFromPart, createErrorOperation } from "./operationMapper"
import { InFlightPartTracker, inFlightPartDisplayText } from "./inFlightPartTracker"

export interface SessionTokens {
	input: number
	output: number
	reasoning: number
	cache: { read: number; write: number }
}

interface Session {
	id: string
	title: string
	parentID?: string
	time: {
		created: number
		updated: number
		archived?: number
	}
	revert?: {
		messageID: string
		partID?: string
		snapshot?: string
		diff?: string
	}
}

interface PromptAsyncBody {
	parts: { type: "text"; text: string }[]
	agent?: string
	model?: { providerID: string; modelID: string }
}

interface ServerLockfile {
	port: number
	pid: number
}

// The lockfile lives alongside opencode's own state dir so a reloaded
// extension host can rediscover a server it spawned on a previous run.
function getServerLockfilePath(): string {
	const stateDir = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
	return path.join(stateDir, "opencode", "gui-server.json")
}

function readServerLockfile(): ServerLockfile | null {
	try {
		const content = fs.readFileSync(getServerLockfilePath(), "utf8")
		const data = JSON.parse(content) as Partial<ServerLockfile>
		if (typeof data.port === "number" && typeof data.pid === "number") {
			return { port: data.port, pid: data.pid }
		}
	} catch {
		// Missing or unreadable lockfile
	}
	return null
}

function writeServerLockfile(port: number, pid: number): void {
	try {
		const filePath = getServerLockfilePath()
		fs.mkdirSync(path.dirname(filePath), { recursive: true })
		fs.writeFileSync(filePath, JSON.stringify({ port, pid }, null, 2), { mode: 0o600 })
	} catch (err) {
		logError("Failed to write server lockfile", err)
	}
}

function removeServerLockfile(): void {
	try {
		fs.unlinkSync(getServerLockfilePath())
	} catch {
		// Lockfile already gone
	}
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

async function healthcheckPort(port: number): Promise<boolean> {
	try {
		const res = await fetch(`http://localhost:${port}/global/health`, {
			signal: AbortSignal.timeout(2000),
		})
		return res.ok
	} catch {
		return false
	}
}

// Scans /proc for a running `opencode serve --port N` process we can adopt
// when the lockfile is missing or stale. Linux-only; returns null elsewhere.
async function discoverRunningServer(): Promise<ServerLockfile | null> {
	let entries: string[]
	try {
		entries = await fs.promises.readdir("/proc")
	} catch {
		return null
	}
	for (const entry of entries) {
		if (!/^\d+$/.test(entry)) continue
		const pid = parseInt(entry, 10)
		if (pid === process.pid) continue
		try {
			const cmdline = await fs.promises.readFile(`/proc/${pid}/cmdline`, "utf8")
			const args = cmdline.split("\0")
			const serveIdx = args.indexOf("serve")
			if (serveIdx === -1) continue
			const binary = args.slice(0, serveIdx).pop()
			if (!binary || !path.basename(binary).startsWith("opencode")) continue
			const portIdx = args.indexOf("--port")
			if (portIdx === -1 || portIdx + 1 >= args.length) continue
			const port = parseInt(args[portIdx + 1], 10)
			if (Number.isNaN(port) || port <= 0) continue
			if (await healthcheckPort(port)) {
				return { port, pid }
			}
		} catch {
			// Process exited or no permission
		}
	}
	return null
}

export class OpencodeBackend {
	private process: ChildProcess | null = null
	private pid: number | null = null
	private port: number | null = null
	private ready = false
	private abortController: AbortController | null = null
	private reconnectDelay = 1000
	private maxReconnectDelay = 5000
	private reconnectTimeout: NodeJS.Timeout | null = null
	private onOperationCallbacks: Map<string, (op: Operation) => void> = new Map()
	private activeOperations: Map<string, Operation> = new Map()
	private messageRoles: Map<string, "user" | "assistant"> = new Map()
	private messageInfo: Map<string, MessageInfo> = new Map()
	private requestQueue: Array<() => Promise<void>> = []
	private isProcessingQueue = false

	private onSessionStatusCallbacks: Map<string, (status: SessionStatus) => void> = new Map()
	private onGlobalSessionStatusCallbacks: Set<(sessionId: string, status: SessionStatus) => void> = new Set()
	private onMessageInfoCallbacks: Map<string, (info: MessageInfo) => void> = new Map()
	private onTodoCallbacks: Map<string, (todos: TodoItem[]) => void> = new Map()
	private inFlightParts: InFlightPartTracker = new InFlightPartTracker()

	constructor(private readonly opencodePath: string = "opencode") {
		this.inFlightParts.onOrphanPart = (sessionID, messageID, partID) => {
			this.resolveOrphanPart(sessionID, messageID, partID)
		}
	}

	/**
	 * A delta arrived for a part the tracker never saw start (e.g. the SSE
	 * stream connected while the part was already mid-stream). Earlier deltas
	 * are unrecoverable, but the part itself is persisted on the server, so its
	 * type can be resolved from session history.
	 */
	private async resolveOrphanPart(sessionID: string, messageID: string, partID: string): Promise<void> {
		try {
			const messages = await this.loadSessionHistory(sessionID)
			const message = messages.find((m) => m.info.id === messageID)
			const part = message?.parts.find((p) => p.id === partID)
			if (part && (part.type === "text" || part.type === "reasoning")) {
				this.inFlightParts.resolvePart(part)
			}
		} catch (err) {
			logError("Failed to resolve orphaned streaming part:", err)
		}
	}

	async start(): Promise<number> {
		if (this.ready && this.port) {
			return this.port
		}

		// Tier 1: Adopt the server recorded in the lockfile. This is the path
		// that survives an extension reload: the detached opencode process kept
		// running and we reconnect to it instead of spawning a duplicate.
		const lockfile = readServerLockfile()
		if (lockfile && isPidAlive(lockfile.pid) && await healthcheckPort(lockfile.port)) {
			log(`Adopting existing opencode server (pid ${lockfile.pid}, port ${lockfile.port}) from lockfile`)
			this.port = lockfile.port
			this.pid = lockfile.pid
			this.ready = true
			await this.connectSSE(this.port)
			this.processRequestQueue()
			return this.port
		}

		// Tier 2: The lockfile is missing or stale, but a server may still be
		// running (e.g. the lockfile was deleted, or a previous host crashed
		// without writing one). Scan for it and adopt if healthy.
		const discovered = await discoverRunningServer()
		if (discovered) {
			log(`Adopting running opencode server (pid ${discovered.pid}, port ${discovered.port}) from process scan`)
			this.port = discovered.port
			this.pid = discovered.pid
			this.ready = true
			await this.connectSSE(this.port)
			writeServerLockfile(this.port, this.pid)
			this.processRequestQueue()
			return this.port
		}

		// Tier 3: Spawn a fresh detached server that outlives the extension host.
		this.port = randomInt(30000, 40000)
		const port = this.port

		log(`Starting opencode serve on port ${port}...`)
		getOutputChannel().show()

		return new Promise((resolve, reject) => {
			let exited = false

			const timeout = setTimeout(() => {
				exited = true
				logError("Timeout after 30 seconds waiting for opencode serve")
				this.stop()
				reject(new Error("Timeout waiting for opencode to start"))
			}, 30000)

			log(`Spawning: ${this.opencodePath} serve --port ${port}`)

			const proc = spawn(this.opencodePath, ["serve", "--port", port.toString()], {
				stdio: "ignore",
				detached: true,
			})
			proc.unref()

			this.process = proc
			this.pid = proc.pid ?? null

			proc.on("error", (err: Error) => {
				logError("Failed to spawn opencode serve", err)
				exited = true
				clearTimeout(timeout)
				reject(err)
			})

			proc.on("exit", (code: number | null) => {
				log(`opencode serve exited with code ${code}`)
				exited = true
				if (!this.ready) {
					logError(`opencode exited before ready (code: ${code})`, new Error("opencode serve exited early"))
					clearTimeout(timeout)
					reject(new Error(`opencode exited with code ${code}`))
				}
			})

			log("Waiting for HTTP server...")
			this.waitForServer(port, timeout, () => exited, resolve, reject)
		})
	}

	private async waitForServer(
		port: number,
		timeout: NodeJS.Timeout,
		hasExited: () => boolean,
		resolve: (port: number) => void,
		reject: (err: Error) => void,
	): Promise<void> {
		let tries = 50
		let attempt = 0
		let settled = false

		const check = async () => {
			if (settled || hasExited()) {
				settled = true
				return
			}

			attempt++

			if (tries <= 0) {
				settled = true
				logError(`HTTP check failed after ${attempt} attempts`)
				clearTimeout(timeout)
				this.stop()
				reject(new Error("Timeout waiting for opencode HTTP server"))
				return
			}

			tries--

			try {
				log(`Checking http://localhost:${port}/global/health (attempt ${attempt})...`)
				// The server accepts TCP connections before its HTTP handler is
				// ready and never answers those requests, so without a timeout a
				// single stalled request would block this loop forever.
				const res = await fetch(`http://localhost:${port}/global/health`, {
					signal: AbortSignal.timeout(2000),
				})
				if (res.ok) {
					settled = true
					log(`HTTP server ready on port ${port}!`)
					this.ready = true
					if (this.pid) {
						writeServerLockfile(port, this.pid)
					}
					await this.connectSSE(port)
					this.processRequestQueue()
					clearTimeout(timeout)
					resolve(port)
					return
				}
			} catch (err) {
				log(`Server not ready yet: ${err}`)
			}

			setTimeout(check, 200)
		}

		setTimeout(check, 500)
	}

	private queueRequest<T>(fn: () => Promise<T>): Promise<T> {
		return new Promise((resolve, reject) => {
			const wrapped = async () => {
				try {
					const result = await fn()
					resolve(result)
				} catch (err) {
					reject(err)
				}
			}
			this.requestQueue.push(wrapped)
		})
	}

	private async processRequestQueue(): Promise<void> {
		if (this.isProcessingQueue) return
		this.isProcessingQueue = true

		log(`Processing ${this.requestQueue.length} queued requests...`)

		while (this.requestQueue.length > 0) {
			const request = this.requestQueue.shift()
			if (request) {
				try {
					await request()
				} catch (err) {
					logError("Queued request failed:", err)
				}
			}
		}

		this.isProcessingQueue = false
	}

	private async connectSSE(port: number): Promise<void> {
		log(`Connecting to SSE endpoint... (reconnect delay: ${this.reconnectDelay}ms)`)

		// Deltas may have been missed while disconnected; mark all tracked parts
		// so their content is displayed with a missing-content marker. A no-op on
		// the initial connect since the tracker is empty.
		this.inFlightParts.markAllMissing()

		try {
			this.abortController = new AbortController()

			const res = await fetch(`http://localhost:${port}/event`, {
				signal: this.abortController.signal,
				headers: {
					Accept: "text/event-stream",
				},
			})

			if (!res.ok) {
				throw new Error(`HTTP ${res.status}`)
			}

			if (!res.body) {
				throw new Error("No response body")
			}

			this.reconnectDelay = 1000
			log("SSE connection established")

			this.readSSEStream(port, res.body)
		} catch (err) {
			if ((err as Error).name === "AbortError") {
				log("SSE connection aborted")
				return
			}

			logError("SSE connection error", err)
			this.scheduleReconnect(port)
		}
	}

	private async readSSEStream(port: number, body: ReadableStream<Uint8Array>): Promise<void> {
		const reader = body.getReader()
		const decoder = new TextDecoder()
		let buffer = ""

		while (true) {
			const { done, value } = await reader.read()

			if (done) {
				log("SSE stream ended")
				break
			}

			buffer += decoder.decode(value, { stream: true })

			const lines = buffer.split("\n")
			buffer = lines.pop() || ""

			let eventData = ""
			for (const line of lines) {
				if (line.startsWith("data: ")) {
					eventData = line.slice(6)
				} else if (line === "" && eventData) {
					try {
						const event = JSON.parse(eventData) as ServerEvent
						this.handleEvent(event)
					} catch (err) {
						logError("Failed to parse SSE event", err)
					}
					eventData = ""
				}
			}
		}

		this.scheduleReconnect(port)
	}

	private scheduleReconnect(port: number): void {
		if (this.reconnectTimeout) {
			clearTimeout(this.reconnectTimeout)
		}

		log(`Scheduling SSE reconnect in ${this.reconnectDelay}ms`)

		this.reconnectTimeout = setTimeout(() => {
			if (this.ready) {
				this.connectSSE(port)
			}
		}, this.reconnectDelay)

		this.reconnectDelay = Math.min(this.reconnectDelay * 1.5, this.maxReconnectDelay)
	}

	private handleEvent(event: ServerEvent): void {
		switch (event.type) {
			case "message.updated": {
				const info = event.properties.info
				if (info?.id && info?.role) {
					this.messageRoles.set(info.id, info.role)
					this.messageInfo.set(info.id, info)
					const callback = this.onMessageInfoCallbacks.get(info.sessionID)
					if (callback) {
						callback(info)
					}
				}
				break
			}

			case "message.part.updated": {
				const part = event.properties.part
				const sessionId = part.sessionID
				const messageId = part.messageID

				// Check if this is an assistant message
				const role = this.messageRoles.get(messageId)
				if (role !== "assistant") {
					return
				}

				// Track in-flight text/reasoning parts for every session, whether or
				// not a panel is subscribed. The tracker evicts the entry itself once
				// the part has an end time.
				if (part.type === "text" || part.type === "reasoning") {
					this.inFlightParts.upsertPart(part)
				}

				const callback = this.onOperationCallbacks.get(sessionId)
				if (!callback) {
					return
				}

				const existingOp = this.activeOperations.get(part.id)

				if (!existingOp) {
					// Create new operation from part
					const messageInfo = this.messageInfo.get(messageId) || null
					const newOp = partToOperation(part, messageInfo)
					if (newOp) {
						this.activeOperations.set(part.id, newOp)
						callback(newOp)
					}
				} else {
					// Update existing operation
					const updatedOp = updateOperationFromPart(existingOp, part)
					if (updatedOp) {
						this.activeOperations.set(part.id, updatedOp)
						callback(updatedOp)
					}
				}
				break
			}

			case "message.part.delta": {
				const { sessionID, messageID, partID, field, delta } = event.properties

				// Deltas originate only from the assistant message processor, so an
				// unknown role (e.g. right after an extension host restart) must not
				// drop them. Only drop deltas for messages known not to be assistant.
				const role = this.messageRoles.get(messageID)
				if (role !== undefined && role !== "assistant") {
					return
				}

				if (field !== "text") {
					return
				}

				// Accumulate for every session so a later session switch can catch
				// up; the server never persists this text mid-stream.
				this.inFlightParts.applyDelta(sessionID, messageID, partID, delta)

				const callback = this.onOperationCallbacks.get(sessionID)
				if (!callback) {
					return
				}

				const tracked = this.inFlightParts.get(partID)
				if (!tracked?.part) {
					// Orphaned part: accumulating, but its type is not resolved yet.
					// Emission resumes with the next delta after resolution, and part
					// completion delivers the full text regardless.
					return
				}

				const messageInfo = this.messageInfo.get(messageID) || null
				const op = partToOperation({ ...tracked.part, text: inFlightPartDisplayText(tracked) }, messageInfo)
				if (op) {
					callback(op)
				}
				break
			}

			case "message.part.removed": {
				const { sessionID, messageID, partID } = event.properties
				this.inFlightParts.remove(partID)
				const existingOp = this.activeOperations.get(partID)
				if (existingOp) {
					this.activeOperations.delete(partID)
					const callback = this.onOperationCallbacks.get(sessionID)
					if (callback) {
						// Signal removal with a special update
						callback({ ...existingOp, status: "error" })
					}
				}
				break
			}

			case "session.status": {
				const { sessionID, status } = event.properties
				const callback = this.onSessionStatusCallbacks.get(sessionID)
				if (callback) {
					callback(status)
				}
				for (const globalCallback of this.onGlobalSessionStatusCallbacks) {
					globalCallback(sessionID, status)
				}
			if (status.type === "idle" && sessionID) {
				// The server is done with this session, so it now holds all part
				// state; drop any tracked in-flight text for it.
				this.inFlightParts.evictSession(sessionID)
				// Mark all active (pending or running) operations for this session as complete
				for (const [partId, op] of this.activeOperations.entries()) {
						if (op.sessionId === sessionID && (op.status === "pending" || op.status === "running")) {
							// Text operations (responses) stay expanded, thinking and tool operations collapse
							const shouldCollapse = op.type === "thinking" || op.type === "tool"
							const updatedOp: Operation = { ...op, status: "complete", expanded: !shouldCollapse }
							this.activeOperations.set(partId, updatedOp)
							const callback = this.onOperationCallbacks.get(sessionID)
							if (callback) {
								callback(updatedOp)
							}
						}
					}
				}
				break
			}

			case "session.error": {
				const { sessionID, error } = event.properties
				if (sessionID) {
					const errorOp = createErrorOperation(error, sessionID)
					const callback = this.onOperationCallbacks.get(sessionID)
					if (callback) {
						this.activeOperations.set(errorOp.id, errorOp)
						callback(errorOp)
					}
				}
				break
			}

			case "question.asked": {
				const question = event.properties
				const callback = this.onQuestionCallbacks.get(question.sessionID)
				if (callback) {
					callback(question)
				}
				break
			}

			case "question.replied":
			case "question.rejected": {
				const { requestID } = event.properties
				this.activeQuestions.delete(requestID)
				break
			}

			case "permission.asked": {
				const request = event.properties
				const callback = this.onPermissionCallbacks.get(request.sessionID)
				if (callback) {
					callback(request)
				}
				break
			}

			case "permission.replied": {
				break
			}

			case "todo.updated": {
				const { sessionID, todos } = event.properties
				const callback = this.onTodoCallbacks.get(sessionID)
				if (callback) {
					callback(todos)
				}
				break
			}

			case "server.connected":
			case "server.heartbeat":
				// Connection events - no action needed
				break
		}
	}

	async createSession(): Promise<Session> {
		if (!this.ready || !this.port) {
			log("Backend not ready, queuing createSession request")
			return this.queueRequest(() => this.createSession())
		}

		const res = await fetch(`http://localhost:${this.port}/session`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({}),
		})

		if (!res.ok) {
			throw new Error(`Failed to create session: ${res.status}`)
		}

		const session = (await res.json()) as Session
		return session
	}

	async listSessions(): Promise<Session[]> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.listSessions())
		}

		const res = await fetch(`http://localhost:${this.port}/session?limit=1000`)
		if (!res.ok) {
			throw new Error(`Failed to list sessions: ${res.status}`)
		}

		const sessions = (await res.json()) as Session[]
		return sessions
	}

	async getSessionStatuses(): Promise<Record<string, SessionStatus>> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.getSessionStatuses())
		}

		const res = await fetch(`http://localhost:${this.port}/session/status`)
		if (!res.ok) {
			throw new Error(`Failed to get session statuses: ${res.status}`)
		}

		return (await res.json()) as Record<string, SessionStatus>
	}

	onSessionStatus(sessionId: string, callback: (status: SessionStatus) => void): () => void {
		this.onSessionStatusCallbacks.set(sessionId, callback)
		return () => {
			this.onSessionStatusCallbacks.delete(sessionId)
		}
	}

	onGlobalSessionStatus(callback: (sessionId: string, status: SessionStatus) => void): () => void {
		this.onGlobalSessionStatusCallbacks.add(callback)
		return () => {
			this.onGlobalSessionStatusCallbacks.delete(callback)
		}
	}

	onMessageInfo(sessionId: string, callback: (info: MessageInfo) => void): () => void {
		this.onMessageInfoCallbacks.set(sessionId, callback)
		return () => {
			this.onMessageInfoCallbacks.delete(sessionId)
		}
	}

	async loadSessionHistory(sessionId: string): Promise<{ info: MessageInfo; parts: Part[] }[]> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.loadSessionHistory(sessionId))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionId}/message`)
		if (!res.ok) {
			throw new Error(`Failed to load session history: ${res.status}`)
		}

		const messages = (await res.json()) as { info: MessageInfo; parts: Part[] }[]
		return messages
	}

	onSessionOperations(sessionId: string, callback: (op: Operation) => void): () => void {
		this.onOperationCallbacks.set(sessionId, callback)

		return () => {
			this.onOperationCallbacks.delete(sessionId)
		}
	}

	/**
	 * Operations for parts currently streaming in the given session, with the
	 * text accumulated from delta events. The server only persists this text
	 * when a part completes, so history loads see these parts as empty; callers
	 * switching sessions should overlay these onto history-derived operations.
	 */
	getInFlightPartOperations(sessionID: string): Operation[] {
		const operations: Operation[] = []
		for (const tracked of this.inFlightParts.getForSession(sessionID)) {
			if (!tracked.part) continue
			const messageInfo = this.messageInfo.get(tracked.messageID) || null
			const op = partToOperation({ ...tracked.part, text: inFlightPartDisplayText(tracked) }, messageInfo)
			if (op) {
				operations.push(op)
			}
		}
		return operations
	}

	async getPendingQuestions(): Promise<QuestionRequest[]> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.getPendingQuestions())
		}

		const res = await fetch(`http://localhost:${this.port}/question`)
		if (!res.ok) {
			throw new Error(`Failed to get pending questions: ${res.status}`)
		}

		return (await res.json()) as QuestionRequest[]
	}

	private onQuestionCallbacks: Map<string, (question: QuestionRequest) => void> = new Map()
	private activeQuestions: Map<string, QuestionRequest> = new Map()
	private onPermissionCallbacks: Map<string, (req: PermissionRequest) => void> = new Map()

	onQuestion(sessionId: string, callback: (q: QuestionRequest) => void): () => void {
		this.onQuestionCallbacks.set(sessionId, callback)

		return () => {
			this.onQuestionCallbacks.delete(sessionId)
		}
	}

	async replyQuestion(requestId: string, answers: QuestionAnswer[]): Promise<void> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.replyQuestion(requestId, answers))
		}

		const res = await fetch(`http://localhost:${this.port}/question/${requestId}/reply`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ answers }),
		})

		if (!res.ok) {
			const error = await res.text()
			throw new Error(`Failed to reply to question: ${error}`)
		}
	}

	async rejectQuestion(requestId: string): Promise<void> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.rejectQuestion(requestId))
		}

		const res = await fetch(`http://localhost:${this.port}/question/${requestId}/reject`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
		})

		if (!res.ok) {
			const error = await res.text()
			throw new Error(`Failed to reject question: ${error}`)
		}
	}

	async getPendingPermissions(): Promise<PermissionRequest[]> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.getPendingPermissions())
		}

		const res = await fetch(`http://localhost:${this.port}/permission`)
		if (!res.ok) {
			throw new Error(`Failed to get pending permissions: ${res.status}`)
		}

		return (await res.json()) as PermissionRequest[]
	}

	onPermission(sessionId: string, callback: (req: PermissionRequest) => void): () => void {
		this.onPermissionCallbacks.set(sessionId, callback)

		return () => {
			this.onPermissionCallbacks.delete(sessionId)
		}
	}

	async replyPermission(requestID: string, reply: PermissionReply, message?: string): Promise<void> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.replyPermission(requestID, reply, message))
		}

		const res = await fetch(`http://localhost:${this.port}/permission/${requestID}/reply`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ reply, message }),
		})

		if (!res.ok) {
			const error = await res.text()
			throw new Error(`Failed to reply to permission: ${error}`)
		}
	}

	async sendMessage(sessionId: string, text: string, agent?: string, model?: { providerID: string; modelID: string }): Promise<void> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.sendMessage(sessionId, text, agent, model))
		}

		const body: PromptAsyncBody = {
			parts: [{ type: "text", text }],
		}
		if (agent) {
			body.agent = agent
		}
		if (model) {
			body.model = model
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionId}/prompt_async`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		})

		if (!res.ok) {
			const errorBody = await res.text()
			throw new Error(`Failed to send message: ${res.status} - ${errorBody}`)
		}
	}

	stop(): void {
		if (this.reconnectTimeout) {
			clearTimeout(this.reconnectTimeout)
			this.reconnectTimeout = null
		}

		if (this.abortController) {
			this.abortController.abort()
			this.abortController = null
		}

		if (this.process) {
			this.process.kill()
			this.process = null
		} else if (this.pid) {
			// Adopted server has no ChildProcess handle; signal by PID.
			try {
				process.kill(this.pid, "SIGTERM")
			} catch {
				// Process already gone
			}
		}
		this.pid = null

		removeServerLockfile()

		this.ready = false
		this.port = null
		this.reconnectDelay = 1000
		this.activeOperations.clear()
		this.inFlightParts.clear()
		this.onOperationCallbacks.clear()
		this.onSessionStatusCallbacks.clear()
		this.onGlobalSessionStatusCallbacks.clear()
		this.onMessageInfoCallbacks.clear()
		this.messageRoles.clear()
		this.messageInfo.clear()
	}

	isReady(): boolean {
		return this.ready
	}

	getPort(): number | null {
		return this.port
	}

	async getProviders(): Promise<Provider[]> {
		if (!this.ready || !this.port) {
			throw new Error("Backend not ready")
		}

		const res = await fetch(`http://localhost:${this.port}/provider`)
		if (!res.ok) {
			throw new Error(`Failed to fetch providers: ${res.status}`)
		}

		const data = (await res.json()) as { all: Provider[]; default: Record<string, string>; connected: string[] }

		// Mark providers as connected based on the connected array from backend
		const connectedIds = new Set(data.connected)
		return data.all.map((provider) => ({
			...provider,
			connected: connectedIds.has(provider.id),
		}))
	}

	async getConfig(): Promise<Config> {
		if (!this.ready || !this.port) {
			throw new Error("Backend not ready")
		}

		const res = await fetch(`http://localhost:${this.port}/global/config`)
		if (!res.ok) {
			throw new Error(`Failed to fetch config: ${res.status}`)
		}

		return (await res.json()) as Config
	}

	async updateConfig(config: Partial<Config>): Promise<void> {
		if (!this.ready || !this.port) {
			throw new Error("Backend not ready")
		}

		const res = await fetch(`http://localhost:${this.port}/global/config`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(config),
		})

		if (!res.ok) {
			throw new Error(`Failed to update config: ${res.status}`)
		}
	}

	async connectProvider(providerID: string, apiKey: string): Promise<void> {
		if (!this.ready || !this.port) {
			throw new Error("Backend not ready")
		}

		const res = await fetch(`http://localhost:${this.port}/auth/${providerID}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				type: "api",
				key: apiKey,
			}),
		})

		if (!res.ok) {
			const error = await res.text()
			throw new Error(`Failed to connect provider: ${error}`)
		}
	}

	async disposeInstance(): Promise<void> {
		if (!this.ready || !this.port) {
			throw new Error("Backend not ready")
		}

		// Disposing the instance clears all cached state in the opencode backend,
		// including the Provider.state cache which holds auth data from auth.json.
		// Without this, changes to auth.json (like setting a new API key) won't be
		// reflected in subsequent API calls because the backend returns cached data.
		// This matches what the TUI does after auth changes.
		const res = await fetch(`http://localhost:${this.port}/instance/dispose`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
		})

		if (!res.ok) {
			const error = await res.text()
			throw new Error(`Failed to dispose instance: ${error}`)
		}
	}

	async cancelSession(sessionID: string): Promise<void> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.cancelSession(sessionID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}/abort`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
		})

		if (!res.ok) {
			const error = await res.text()
			throw new Error(`Failed to cancel session: ${error}`)
		}
	}

	async getSession(sessionID: string): Promise<Session> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.getSession(sessionID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}`)
		if (!res.ok) {
			throw new Error(`Failed to get session: ${res.status}`)
		}

		return (await res.json()) as Session
	}

	async getSessionChildren(sessionID: string): Promise<Session[]> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.getSessionChildren(sessionID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}/children`)
		if (!res.ok) {
			throw new Error(`Failed to get session children: ${res.status}`)
		}

		return (await res.json()) as Session[]
	}

	async archiveSession(sessionID: string): Promise<void> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.archiveSession(sessionID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				time: {
					archived: Date.now(),
				},
			}),
		})

		if (!res.ok) {
			throw new Error(`Failed to archive session: ${res.status}`)
		}
	}

	async unarchiveSession(sessionID: string): Promise<void> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.unarchiveSession(sessionID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				time: {
					archived: 0,
				},
			}),
		})

		if (!res.ok) {
			throw new Error(`Failed to unarchive session: ${res.status}`)
		}
	}

	async revertSession(sessionID: string, messageID: string): Promise<Session> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.revertSession(sessionID, messageID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}/revert`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ messageID }),
		})

		if (!res.ok) {
			throw new Error(`Failed to revert session: ${res.status}`)
		}

		return (await res.json()) as Session
	}

	async unrevertSession(sessionID: string): Promise<Session> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.unrevertSession(sessionID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}/unrevert`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
		})

		if (!res.ok) {
			throw new Error(`Failed to unrevert session: ${res.status}`)
		}

		return (await res.json()) as Session
	}

	async forkSession(sessionID: string, messageID: string): Promise<Session> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.forkSession(sessionID, messageID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}/fork`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ messageID }),
		})

		if (!res.ok) {
			throw new Error(`Failed to fork session: ${res.status}`)
		}

		return (await res.json()) as Session
	}

	async deleteSession(sessionID: string): Promise<void> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.deleteSession(sessionID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}`, {
			method: "DELETE",
		})

		if (!res.ok) {
			throw new Error(`Failed to delete session: ${res.status}`)
		}
	}

	async renameSession(sessionID: string, title: string): Promise<Session> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.renameSession(sessionID, title))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title }),
		})

		if (!res.ok) {
			throw new Error(`Failed to rename session: ${res.status}`)
		}

		return (await res.json()) as Session
	}

	async getAgents(): Promise<{ name: string }[]> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.getAgents())
		}

		const res = await fetch(`http://localhost:${this.port}/agent`)
		if (!res.ok) {
			throw new Error(`Failed to get agents: ${res.status}`)
		}

		return (await res.json()) as { name: string }[]
	}

	async getSessionTodos(sessionID: string): Promise<TodoItem[]> {
		if (!this.ready || !this.port) {
			return this.queueRequest(() => this.getSessionTodos(sessionID))
		}

		const res = await fetch(`http://localhost:${this.port}/session/${sessionID}/todo`)
		if (!res.ok) {
			if (res.status === 404) {
				return []
			}
			throw new Error(`Failed to get session todos: ${res.status}`)
		}

		return (await res.json()) as TodoItem[]
	}

	onTodoUpdates(sessionID: string, callback: (todos: TodoItem[]) => void): () => void {
		this.onTodoCallbacks.set(sessionID, callback)
		return () => {
			this.onTodoCallbacks.delete(sessionID)
		}
	}

	unsubscribeFromTodoUpdates(sessionID: string): void {
		this.onTodoCallbacks.delete(sessionID)
	}
}

export const backend = new OpencodeBackend()
