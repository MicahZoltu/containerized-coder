import type * as vscode from "vscode"

let vscodeApi: typeof vscode | null = null
let outputChannel: vscode.OutputChannel | null = null

// The vscode module only exists inside the extension host. Resolving it
// lazily keeps modules importing the logger loadable in unit tests.
function getVscodeApi(): typeof vscode {
	if (!vscodeApi) {
		const loadedApi: typeof vscode = require("vscode")
		vscodeApi = loadedApi
	}
	return vscodeApi
}

export function getOutputChannel(): vscode.OutputChannel {
	if (!outputChannel) {
		outputChannel = getVscodeApi().window.createOutputChannel("OpenCode GUI")
	}
	return outputChannel
}

export function log(message: string): void {
	try {
		const channel = getOutputChannel()
		const timestamp = new Date().toISOString()
		channel.appendLine(`[${timestamp}] ${message}`)
	} catch {
		// Outside the extension host (e.g. unit tests) there is nowhere to write
	}
}

export function logError(message: string, error?: unknown): void {
	try {
		const channel = getOutputChannel()
		const timestamp = new Date().toISOString()
		const errorMsg = error instanceof Error ? error.message : String(error)
		channel.appendLine(`[${timestamp}] ERROR: ${message} ${errorMsg}`)
	} catch {
		// Outside the extension host (e.g. unit tests) there is nowhere to write
	}
}
