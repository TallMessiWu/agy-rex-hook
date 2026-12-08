#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP server for agy-rex-hook.
 *
 * Exposes `rex_rename`, `rex_status`, and `rex_lock` when running inside a Rex
 * terminal (`REX_BLOCK` is set). Outside Rex, starts cleanly and returns an
 * empty tool list so it adds zero prompt tokens and zero error noise.
 */

import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import {
	formatModeLabel,
	inspectRexState,
	isInRex,
	performLockToggle,
	performProtectedRename,
	resolveInspectModes,
} from "./core.mjs";

const SERVER_INFO = {
	name: "agy-rex-hook",
	version: "0.3.1",
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
	"2025-06-18",
	"2025-03-26",
	"2024-11-05",
]);

const TOOLS = [
	{
		name: "rex_rename",
		description:
			"Rename the current Rex session (sidebar) and/or current Rex tab (window). Automatically tracks agent-managed labels and blocks overwriting user-locked labels unless userRequested is true.",
		inputSchema: {
			type: "object",
			properties: {
				sessionLabel: {
					type: "string",
					description:
						"New concise label for the current Rex session (sidebar). Omit to leave unchanged.",
				},
				windowLabel: {
					type: "string",
					description:
						"New concise label for the current Rex tab (window). Omit to leave unchanged.",
				},
				userRequested: {
					type: "boolean",
					description:
						"Set true ONLY when the user explicitly asked to rename the session or tab. Overrides locks and locks the chosen name unless `lock: false` is passed.",
				},
				lock: {
					type: "boolean",
					description:
						"Optional explicit lock state after renaming. Defaults to true when userRequested is true, otherwise false for auto-managed renames.",
				},
			},
			additionalProperties: false,
		},
	},
	{
		name: "rex_status",
		description:
			"Inspect the current Rex session and tab names, lock/auto-management states, tab count, and split count.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	},
	{
		name: "rex_lock",
		description:
			"Lock or unlock Rex session/tab naming protection against automatic agent updates.",
		inputSchema: {
			type: "object",
			properties: {
				scope: {
					type: "string",
					enum: ["session", "tab", "all"],
					description: "Target scope to lock or unlock (defaults to 'session').",
				},
				locked: {
					type: "boolean",
					description:
						"True to lock against automatic renames; false to unlock and resume automatic task-based naming.",
				},
			},
			required: ["locked"],
			additionalProperties: false,
		},
	},
];

function sendMessage(msg) {
	process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
	sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
	sendMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

export async function handleRpcRequest(req, deps = {}) {
	const inRex = deps.isInRex ? deps.isInRex() : isInRex();
	const method = req?.method;
	const id = req?.id;

	// Notifications have no id and expect no response.
	if (id === undefined || id === null) {
		return null;
	}

	switch (method) {
		case "initialize": {
			const requestedVersion = req?.params?.protocolVersion;
			const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
				? requestedVersion
				: "2024-11-05";
			return {
				jsonrpc: "2.0",
				id,
				result: {
					protocolVersion,
					capabilities: {
						tools: {},
					},
					serverInfo: SERVER_INFO,
				},
			};
		}

		case "ping":
			return { jsonrpc: "2.0", id, result: {} };

		case "tools/list":
			return {
				jsonrpc: "2.0",
				id,
				result: {
					tools: inRex ? TOOLS : [],
				},
			};

		case "tools/call": {
			if (!inRex) {
				return {
					jsonrpc: "2.0",
					id,
					result: {
						isError: true,
						content: [
							{
								type: "text",
								text: "Not running inside a Rex terminal (REX_BLOCK is not set).",
							},
						],
					},
				};
			}

			const toolName = req?.params?.name;
			const args = req?.params?.arguments ?? {};

			if (toolName === "rex_rename") {
				const outcome = await performProtectedRename(args, deps);
				return {
					jsonrpc: "2.0",
					id,
					result: {
						isError: !outcome.ok,
						content: [{ type: "text", text: outcome.summary }],
					},
				};
			}

			if (toolName === "rex_status") {
				const inspectFn = deps.inspect ?? inspectRexState;
				const live = await inspectFn();
				if (!live) {
					return {
						jsonrpc: "2.0",
						id,
						result: {
							isError: true,
							content: [{ type: "text", text: "Failed to inspect current Rex session." }],
						},
					};
				}
				const { sessionMode, windowMode } = resolveInspectModes(live, deps.storePath, deps.server);
				const lines = [
					`Session: \`${live.sessionLabel || "(empty)"}\` (${formatModeLabel(sessionMode)}, ${live.windows.length} tab(s))`,
				];
				if (live.currentWindow && windowMode) {
					lines.push(
						`Current Tab: \`${live.currentWindow.label || "(empty)"}\` (${formatModeLabel(windowMode)}, ${live.currentWindow.blockCount} pane(s))`,
					);
				}
				const otherTabs = live.currentWindow
					? live.windows
							.filter((w) => w.windowId !== live.currentWindow.windowId)
							.map((w) => w.label || "(empty)")
					: [];
				if (otherTabs.length > 0) {
					lines.push(`Other Tabs: ${otherTabs.map((t) => `\`${t}\``).join(", ")}`);
				}
				return {
					jsonrpc: "2.0",
					id,
					result: {
						content: [{ type: "text", text: lines.join("\n") }],
					},
				};
			}

			if (toolName === "rex_lock") {
				const outcome = await performLockToggle(args, deps);
				return {
					jsonrpc: "2.0",
					id,
					result: {
						isError: !outcome.ok,
						content: [{ type: "text", text: outcome.summary }],
					},
				};
			}

			return {
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Unknown tool: ${toolName}` },
			};
		}

		default:
			return {
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `Method not found: ${method}` },
			};
	}
}

function startStdioServer() {
	const rl = readline.createInterface({
		input: process.stdin,
		crlfDelay: Infinity,
	});

	rl.on("line", async (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let parsed;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			sendError(null, -32700, "Parse error");
			return;
		}
		try {
			const response = await handleRpcRequest(parsed);
			if (response) sendMessage(response);
		} catch (err) {
			if (parsed?.id !== undefined && parsed?.id !== null) {
				sendError(parsed.id, -32603, err instanceof Error ? err.message : "Internal error");
			}
		}
	});
}

// Only start stdio loop when executed directly (not imported by tests).
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	startStdioServer();
}
