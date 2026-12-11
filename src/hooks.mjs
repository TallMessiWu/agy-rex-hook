#!/usr/bin/env node
/**
 * Antigravity CLI lifecycle hook handler for agy-rex-hook.
 *
 * Handles:
 * - SessionStart: injects Rex context + two-level naming policy and prunes closed records.
 * - PreInvocation: syncs live Rex state, detects external manual renames/tab changes, and
 *   injects delta updates only when policy-relevant state changes (preserving Prompt Cache).
 * - PreToolUse (run_command): blocks shell `rex session/window rename` on user-locked targets.
 * - PostToolUse (run_command): reconciles direct shell `rex session/window rename` calls.
 * - Stop: fallback reconciliation at end of turn.
 */

import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	buildCompletedNamingInstructions,
	buildNamingDeltaInstructions,
	buildNamingInstructions,
	computeLayoutSignature,
	computeStateSignature,
	detectRexCreateCommand,
	enrichInspectWithBlockInfo,
	extractCreatedIdsFromOutput,
	extractTargetSessionFromCommand,
	getCurrentServer,
	getRexBaseContext,
	inspectRexSession,
	inspectRexState,
	isBuiltinPlaceholder,
	isBuiltinWindowPlaceholder,
	isInRex,
	listLiveSessionIds,
	needsRexAutoNaming,
	pruneClosedEntries,
	readExistingConversationTitle,
	recordExternalShellRename,
	registerAutoManagedCreatedTargets,
	resolveInspectModes,
	shouldMarkNamingDone,
} from "./core.mjs";

const SESSION_RENAME_RE = /\brex\b[\s\S]*\bsession\s+rename\b/;
const WINDOW_RENAME_RE = /\brex\b[\s\S]*\bwindow\s+rename\b/;
const CONV_RENAME_CMD_RE = /\brename-conversation\.mjs\b/;
const DEFAULT_RENAME_CONV_SCRIPT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"rename-conversation.mjs",
);

function resolveAppDataDir(payload) {
	const art = payload?.artifactDirectoryPath;
	if (typeof art === "string" && art.trim()) {
		return path.resolve(art.trim(), "..", "..");
	}
	return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

export const CONV_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const CONV_TMP_MAX_AGE_MS = 60 * 60 * 1000;
const CONV_CORRUPT_GRACE_MS = 5 * 60 * 1000;
const CONV_SNAPSHOT_FILE_RE = /^agy-rex-hook-conv-.+\.json$/;
const CONV_SNAPSHOT_TMP_RE = /^agy-rex-hook-conv-.+\.json\..+\.tmp$/;

export function getConvSnapshotPath(conversationId, tmpDir = os.tmpdir()) {
	const safeId = (conversationId || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
	return path.join(tmpDir, `agy-rex-hook-conv-${safeId}.json`);
}

function tryUnlink(filePath) {
	try {
		unlinkSync(filePath);
		return true;
	} catch {
		return false;
	}
}

/**
 * Prune stale conversation snapshot files in `tmpDir`, mirroring pi-rex-hook's GC:
 * - Removes snapshots belonging to closed Rex sessions or closed tabs in the current session
 *   on the same server (when `liveSessionIds` confirms `currentSessionId` is present).
 * - Removes any snapshot whose mtime or `updatedAt` exceeds `maxAgeMs` (default 7 days).
 * - Removes orphaned atomic-write `.tmp` files older than 1 hour.
 */
export function pruneConvSnapshots({
	tmpDir = os.tmpdir(),
	liveSessionIds = null,
	currentSessionId = "",
	currentWindowIds = null,
	currentServer = getCurrentServer(),
	excludePath = "",
	now = Date.now(),
	maxAgeMs = CONV_SNAPSHOT_MAX_AGE_MS,
} = {}) {
	let entries;
	try {
		entries = readdirSync(tmpDir);
	} catch {
		return 0;
	}

	const excludeResolved = excludePath ? path.resolve(excludePath) : "";
	const liveSet =
		liveSessionIds instanceof Set
			? liveSessionIds
			: Array.isArray(liveSessionIds)
				? new Set(liveSessionIds)
				: null;
	const canPruneClosed = Boolean(liveSet && currentSessionId && liveSet.has(currentSessionId));
	const winSet =
		currentWindowIds instanceof Set
			? currentWindowIds
			: Array.isArray(currentWindowIds)
				? new Set(currentWindowIds)
				: null;

	let removed = 0;

	for (const name of entries) {
		const isTmp = CONV_SNAPSHOT_TMP_RE.test(name);
		const isSnap = !isTmp && CONV_SNAPSHOT_FILE_RE.test(name);
		if (!isTmp && !isSnap) continue;

		const fullPath = path.join(tmpDir, name);
		if (excludeResolved && path.resolve(fullPath) === excludeResolved) continue;

		let st;
		try {
			st = statSync(fullPath);
		} catch {
			continue;
		}
		if (!st.isFile()) continue;

		if (isTmp) {
			if (now - st.mtimeMs >= CONV_TMP_MAX_AGE_MS && tryUnlink(fullPath)) {
				removed += 1;
			}
			continue;
		}

		if (now - st.mtimeMs >= maxAgeMs) {
			if (tryUnlink(fullPath)) removed += 1;
			continue;
		}

		const snap = loadConvSnapshot(fullPath);
		if (!snap) {
			if (now - st.mtimeMs >= CONV_CORRUPT_GRACE_MS && tryUnlink(fullPath)) {
				removed += 1;
			}
			continue;
		}

		if (typeof snap.updatedAt === "number" && now - snap.updatedAt >= maxAgeMs) {
			if (tryUnlink(fullPath)) removed += 1;
			continue;
		}

		if (canPruneClosed) {
			const sameServer = !snap.server || snap.server === currentServer;
			const snapSessionId = snap.inspect?.sessionId;
			const snapWindowId = snap.inspect?.currentWindow?.windowId;
			if (sameServer && typeof snapSessionId === "string" && snapSessionId) {
				const sessionClosed = !liveSet.has(snapSessionId);
				const tabClosedInCurrentSession =
					snapSessionId === currentSessionId &&
					Boolean(winSet) &&
					typeof snapWindowId === "string" &&
					Boolean(snapWindowId) &&
					!winSet.has(snapWindowId);
				if ((sessionClosed || tabClosedInCurrentSession) && tryUnlink(fullPath)) {
					removed += 1;
				}
			}
		}
	}

	return removed;
}

function loadConvSnapshot(snapshotPath) {
	try {
		const raw = readFileSync(snapshotPath, "utf8");
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function saveConvSnapshot(snapshotPath, data) {
	try {
		mkdirSync(path.dirname(snapshotPath), { recursive: true });
		const tmpPath = `${snapshotPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		writeFileSync(tmpPath, `${JSON.stringify(data)}\n`, "utf8");
		renameSync(tmpPath, snapshotPath);
	} catch {
		// Non-fatal
	}
}

function extractCommandLine(payload) {
	const args = payload?.toolCall?.args;
	if (!args || typeof args !== "object") return "";
	if (typeof args.CommandLine === "string") return args.CommandLine;
	if (typeof args.command === "string") return args.command;
	return "";
}

function extractToolOutputText(payload) {
	const candidates = [payload?.toolResult, payload?.toolResponse, payload?.output, payload?.result];
	const parts = [];
	for (const c of candidates) {
		if (!c) continue;
		if (typeof c === "string") {
			parts.push(c);
			continue;
		}
		if (typeof c === "object") {
			if (typeof c.output === "string") parts.push(c.output);
			if (typeof c.stdout === "string") parts.push(c.stdout);
			if (typeof c.text === "string") parts.push(c.text);
			if (Array.isArray(c.content)) {
				for (const item of c.content) {
					if (item && typeof item === "object" && typeof item.text === "string") {
						parts.push(item.text);
					}
				}
			}
		}
	}
	return parts.join("\n");
}

export async function handleHookEvent(payload, deps = {}) {
	const eventName = payload?.hookEventName || "";
	const inRex = deps.isInRex ? deps.isInRex() : isInRex();

	if (!inRex) {
		return eventName === "PreToolUse" ? { decision: "allow" } : {};
	}

	const inspectFn = deps.inspect ?? (() => inspectRexState(deps.execRex));
	const inspectSessionFn =
		deps.inspectSession ??
		(deps.inspect && !deps.execRex
			? async () => null
			: (sid) => inspectRexSession(sid, deps.execRex));
	const listSessionsFn =
		deps.listLiveSessionIds ??
		(deps.inspect && !deps.execRex
			? async () => null
			: () => listLiveSessionIds(deps.execRex));
	const baseContextFn = deps.getBaseContext ?? getRexBaseContext;
	const enrichFn =
		deps.enrichInspect ??
		(deps.inspect && !deps.execRex
			? async (i) => i
			: (i, opts = {}) =>
					enrichInspectWithBlockInfo(i, deps.execRex, {
						currentCwd: process.cwd(),
						currentHome: os.homedir(),
						...opts,
					}));
	const pruneFn = deps.pruneClosedEntries ?? pruneClosedEntries;
	const renameScript =
		deps.renameConversationScript !== undefined
			? deps.renameConversationScript
			: DEFAULT_RENAME_CONV_SCRIPT;
	const readConvTitleFn =
		deps.readConvTitle ??
		(deps.inspect && !deps.execRex
			? () => null
			: (id) => readExistingConversationTitle(id, resolveAppDataDir(payload)));
	const storePath = deps.storePath;
	const server = deps.server;
	const effectiveServer = server ?? getCurrentServer();
	const tmpDir = deps.tmpDir ?? os.tmpdir();
	const convId = payload?.conversationId || "default";
	const snapshotPath = getConvSnapshotPath(convId, tmpDir);

	switch (eventName) {
		case "SessionStart": {
			const [baseContext, inspect, liveSessionIds] = await Promise.all([
				baseContextFn(),
				inspectFn(),
				listSessionsFn(),
			]);
			if (!baseContext || !inspect) return {};

			const { sessionMode, windowMode } = resolveInspectModes(inspect, storePath, server);
			await pruneFn(inspect, { storePath, server, execRex: deps.execRex }).catch(() => {});
			pruneConvSnapshots({
				tmpDir,
				liveSessionIds,
				currentSessionId: inspect.sessionId,
				currentWindowIds: new Set(inspect.windows.map((w) => w.windowId)),
				currentServer: effectiveServer,
				excludePath: snapshotPath,
			});

			const existingConversationTitle = await readConvTitleFn(convId);
			const noRexTarget = !needsRexAutoNaming(inspect, sessionMode, windowMode);
			const needsConvTitle = Boolean(renameScript && !existingConversationTitle);

			if (noRexTarget && !needsConvTitle) {
				const signature = computeStateSignature(inspect, sessionMode, windowMode);
				saveConvSnapshot(snapshotPath, {
					server: effectiveServer,
					signature,
					layoutSig: null,
					inspect,
					sessionMode,
					windowMode,
					liveSessionIds: liveSessionIds ? [...liveSessionIds] : null,
					turnStartSnapshot: null,
					namingDone: true,
					namingPromptTurns: 0,
					rexRenamed: false,
					convTitleRenamed: false,
					needsConvTitle: false,
					existingConversationTitle,
					updatedAt: Date.now(),
				});
				return {
					injectSteps: [
						{
							systemMessage: {
								systemMessage: [baseContext, buildCompletedNamingInstructions()].join("\n\n"),
							},
						},
					],
				};
			}

			const probeCurrentWindowPanes = Boolean(
				inspect.currentWindow &&
					inspect.currentWindow.blockCount > 1 &&
					windowMode !== "manual-locked",
			);
			const enriched = (await enrichFn(inspect, { probeCurrentWindowPanes })) ?? inspect;
			const signature = computeStateSignature(inspect, sessionMode, windowMode);
			saveConvSnapshot(snapshotPath, {
				server: effectiveServer,
				signature,
				layoutSig: computeLayoutSignature(enriched),
				inspect,
				sessionMode,
				windowMode,
				liveSessionIds: liveSessionIds ? [...liveSessionIds] : null,
				turnStartSnapshot: null,
				namingDone: false,
				namingPromptTurns: 0,
				rexRenamed: false,
				convTitleRenamed: false,
				needsConvTitle,
				existingConversationTitle,
				fullPolicyInjected: !noRexTarget,
				updatedAt: Date.now(),
			});

			const text = [
				baseContext,
				buildNamingInstructions(enriched, sessionMode, windowMode, {
					renameConversationScript: renameScript,
					existingConversationTitle,
				}),
			].join("\n\n");
			return {
				injectSteps: [{ systemMessage: { systemMessage: text } }],
			};
		}

		case "PreInvocation": {
			const [inspect, liveSessionIds] = await Promise.all([inspectFn(), listSessionsFn()]);
			if (!inspect) return {};

			const { sessionMode, windowMode } = resolveInspectModes(inspect, storePath, server);
			const signature = computeStateSignature(inspect, sessionMode, windowMode);
			const prev = loadConvSnapshot(snapshotPath);
			const liveIdsArr = liveSessionIds
				? [...liveSessionIds]
				: Array.isArray(prev?.liveSessionIds)
					? prev.liveSessionIds
					: null;

			const turnStartSnapshot = { inspect, sessionMode, windowMode, liveSessionIds: liveIdsArr };

			if (prev?.namingDone === true) {
				saveConvSnapshot(snapshotPath, {
					...prev,
					signature,
					inspect,
					sessionMode,
					windowMode,
					liveSessionIds: liveIdsArr,
					turnStartSnapshot,
					namingDone: true,
					updatedAt: Date.now(),
				});
				return {};
			}

			if (!prev || !prev.signature) {
				const baseContext = await baseContextFn();
				const existingConversationTitle = await readConvTitleFn(convId);
				const noRexTarget = !needsRexAutoNaming(inspect, sessionMode, windowMode);
				const needsConvTitle = Boolean(renameScript && !existingConversationTitle);

				if (noRexTarget && !needsConvTitle) {
					saveConvSnapshot(snapshotPath, {
						server: effectiveServer,
						signature,
						layoutSig: null,
						inspect,
						sessionMode,
						windowMode,
						liveSessionIds: liveIdsArr,
						turnStartSnapshot,
						namingDone: true,
						namingPromptTurns: 0,
						rexRenamed: false,
						convTitleRenamed: false,
						needsConvTitle: false,
						existingConversationTitle,
						updatedAt: Date.now(),
					});
					const parts = [];
					if (baseContext) parts.push(baseContext);
					parts.push(buildCompletedNamingInstructions());
					return {
						injectSteps: [{ systemMessage: { systemMessage: parts.join("\n\n") } }],
					};
				}

				const probeCurrentWindowPanes = Boolean(
					inspect.currentWindow &&
						inspect.currentWindow.blockCount > 1 &&
						windowMode !== "manual-locked",
				);
				const enriched = (await enrichFn(inspect, { probeCurrentWindowPanes })) ?? inspect;
				const layoutSig = computeLayoutSignature(enriched);
				saveConvSnapshot(snapshotPath, {
					server: effectiveServer,
					signature,
					layoutSig,
					inspect,
					sessionMode,
					windowMode,
					liveSessionIds: liveIdsArr,
					turnStartSnapshot,
					namingDone: false,
					namingPromptTurns: 0,
					rexRenamed: false,
					convTitleRenamed: false,
					needsConvTitle,
					existingConversationTitle,
					fullPolicyInjected: !noRexTarget,
					updatedAt: Date.now(),
				});
				const parts = [];
				if (baseContext) parts.push(baseContext);
				parts.push(
					buildNamingInstructions(enriched, sessionMode, windowMode, {
						renameConversationScript: renameScript,
						existingConversationTitle,
					}),
				);
				return {
					injectSteps: [{ systemMessage: { systemMessage: parts.join("\n\n") } }],
				};
			}

			const existingConversationTitle =
				prev.existingConversationTitle || (await readConvTitleFn(convId));
			const noRexTarget = !needsRexAutoNaming(inspect, sessionMode, windowMode);
			const needsConvTitle = Boolean(renameScript && !existingConversationTitle);
			const probeCurrentWindowPanes = Boolean(
				inspect.currentWindow &&
					inspect.currentWindow.blockCount > 1 &&
					windowMode !== "manual-locked",
			);
			const enriched = (await enrichFn(inspect, { probeCurrentWindowPanes })) ?? inspect;
			const layoutSig = computeLayoutSignature(enriched);
			const stateOrLayoutChanged =
				prev.signature !== signature || (prev.layoutSig ?? null) !== layoutSig;
			const useCompactDelta = Boolean(prev.fullPolicyInjected) && !noRexTarget;
			const nextFullPolicyInjected =
				Boolean(prev.fullPolicyInjected) || (stateOrLayoutChanged && !noRexTarget);

			saveConvSnapshot(snapshotPath, {
				...prev,
				signature,
				layoutSig,
				inspect,
				sessionMode,
				windowMode,
				liveSessionIds: liveIdsArr,
				turnStartSnapshot,
				needsConvTitle,
				existingConversationTitle,
				fullPolicyInjected: nextFullPolicyInjected,
				updatedAt: Date.now(),
			});

			if (!stateOrLayoutChanged) {
				return {};
			}

			const deltaText = useCompactDelta
				? buildNamingDeltaInstructions(enriched, sessionMode, windowMode, {
						existingConversationTitle,
						prevSessionMode: prev.sessionMode ?? null,
						prevWindowMode: prev.windowMode ?? null,
						prevBlockCount: prev.inspect?.currentWindow?.blockCount ?? null,
					})
				: buildNamingInstructions(enriched, sessionMode, windowMode, {
						renameConversationScript: renameScript,
						existingConversationTitle,
					});

			return {
				injectSteps: [
					{
						systemMessage: {
							systemMessage: deltaText,
						},
					},
				],
			};
		}

		case "PreToolUse": {
			const cmd = extractCommandLine(payload);
			const checkSession = SESSION_RENAME_RE.test(cmd);
			const checkWindow = WINDOW_RENAME_RE.test(cmd);
			if (!checkSession && !checkWindow) {
				return { decision: "allow" };
			}

			const inspect = await inspectFn();
			if (!inspect) return { decision: "allow" };

			const { sessionMode, windowMode } = resolveInspectModes(inspect, storePath, server);
			const blockedTargets = [];
			if (checkSession && sessionMode === "manual-locked") {
				blockedTargets.push(`session \`${inspect.sessionLabel}\``);
			}
			if (checkWindow && windowMode === "manual-locked") {
				blockedTargets.push(`tab \`${inspect.currentWindow?.label ?? ""}\``);
			}

			if (blockedTargets.length > 0) {
				return {
					decision: "deny",
					reason: `Blocked shell rename: ${blockedTargets.join(" and ")} is user-locked. Call the \`rex_rename\` MCP tool with \`userRequested: true\` only if the user explicitly asked to rename it.`,
				};
			}

			return { decision: "allow" };
		}

		case "PostToolUse": {
			if (payload?.error) return {};
			const toolName = payload?.toolCall?.name || "";
			if (toolName === "call_mcp_tool" || toolName.startsWith("mcp_")) {
				const mcpTool =
					payload?.toolCall?.args?.ToolName || payload?.toolCall?.args?.toolName || "";
				const isRexRename =
					mcpTool === "rex_rename" ||
					toolName === "rex_rename" ||
					toolName.endsWith("_rex_rename");
				if (isRexRename) {
					const prev = loadConvSnapshot(snapshotPath);
					if (prev) {
						saveConvSnapshot(snapshotPath, {
							...prev,
							rexRenamed: true,
							updatedAt: Date.now(),
						});
					}
				}
				return {};
			}

			const cmd = extractCommandLine(payload);
			const checkSession = SESSION_RENAME_RE.test(cmd);
			const checkWindow = WINDOW_RENAME_RE.test(cmd);
			const isConvRenameCmd = CONV_RENAME_CMD_RE.test(cmd);
			const createFlags = detectRexCreateCommand(cmd);
			if (
				!checkSession &&
				!checkWindow &&
				!isConvRenameCmd &&
				!createFlags.sessionCreated &&
				!createFlags.windowCreated
			) {
				return {};
			}

			const prev = loadConvSnapshot(snapshotPath);
			let live = null;
			let nextLiveSessionIds = Array.isArray(prev?.liveSessionIds) ? prev.liveSessionIds : null;
			let rexRenamed = Boolean(prev?.rexRenamed);
			const convTitleRenamed = Boolean(prev?.convTitleRenamed) || isConvRenameCmd;

			if (checkSession || checkWindow) {
				live = await inspectFn();
				if (live) {
					recordExternalShellRename(
						live,
						prev?.inspect ?? null,
						prev?.sessionMode ?? null,
						prev?.windowMode ?? null,
						{ checkSession, checkWindow },
						{ storePath, server },
					);
					rexRenamed = true;
				}
			}

			if (createFlags.sessionCreated || createFlags.windowCreated) {
				const outputIds = extractCreatedIdsFromOutput(extractToolOutputText(payload));
				const createdSessionIds = new Set();
				const createdWindows = [];

				if (createFlags.sessionCreated) {
					for (const sid of outputIds.sessionIds) {
						createdSessionIds.add(sid);
					}
					const liveIds = await listSessionsFn();
					if (liveIds) {
						const prevSet = new Set(Array.isArray(prev?.liveSessionIds) ? prev.liveSessionIds : []);
						if (Array.isArray(prev?.liveSessionIds)) {
							for (const sid of liveIds) {
								if (!prevSet.has(sid)) {
									createdSessionIds.add(sid);
								}
							}
						}
						nextLiveSessionIds = [...liveIds];
					}
				}

				if (createFlags.windowCreated) {
					if (!live) live = await inspectFn();
					if (live) {
						const prevWinIds = new Set((prev?.inspect?.windows ?? []).map((w) => w.windowId));
						for (const win of live.windows) {
							if (!prevWinIds.has(win.windowId)) {
								createdWindows.push({
									windowId: win.windowId,
									sessionId: live.sessionId,
									label: win.label,
								});
							}
						}
					}

					const targetSid = extractTargetSessionFromCommand(cmd);
					const currentSid = live?.sessionId ?? prev?.inspect?.sessionId;
					if (targetSid && targetSid !== currentSid && !createdSessionIds.has(targetSid)) {
						const targetInspect = await inspectSessionFn(targetSid);
						if (targetInspect) {
							const outputWinSet = new Set(outputIds.windowIds);
							for (const win of targetInspect.windows) {
								if (outputWinSet.size === 0 || outputWinSet.has(win.windowId)) {
									createdWindows.push({
										windowId: win.windowId,
										sessionId: targetSid,
										label: win.label,
									});
								}
							}
						}
					}
				}

				if (createdSessionIds.size > 0 || createdWindows.length > 0) {
					await registerAutoManagedCreatedTargets(
						{ createdSessionIds, createdWindows },
						{ inspectSession: inspectSessionFn, execRex: deps.execRex, storePath, server },
					);
				}
			}

			if (live) {
				const { sessionMode, windowMode } = resolveInspectModes(live, storePath, server);
				saveConvSnapshot(snapshotPath, {
					...prev,
					signature: computeStateSignature(live, sessionMode, windowMode),
					layoutSig: prev?.layoutSig ?? null,
					inspect: live,
					sessionMode,
					windowMode,
					liveSessionIds: nextLiveSessionIds,
					rexRenamed,
					convTitleRenamed,
					turnStartSnapshot: prev?.turnStartSnapshot ?? null,
					updatedAt: Date.now(),
				});
			} else if (
				prev &&
				(nextLiveSessionIds !== prev.liveSessionIds ||
					rexRenamed !== Boolean(prev.rexRenamed) ||
					convTitleRenamed !== Boolean(prev.convTitleRenamed))
			) {
				saveConvSnapshot(snapshotPath, {
					...prev,
					liveSessionIds: nextLiveSessionIds,
					rexRenamed,
					convTitleRenamed,
					updatedAt: Date.now(),
				});
			}
			return {};
		}

		case "Stop": {
			const prev = loadConvSnapshot(snapshotPath);
			if (!prev?.turnStartSnapshot) return {};

			const snapshot = prev.turnStartSnapshot;
			const live = await inspectFn();
			if (!live) {
				saveConvSnapshot(snapshotPath, { ...prev, turnStartSnapshot: null, updatedAt: Date.now() });
				return {};
			}

			const sessionChanged =
				Boolean(live.sessionLabel) && live.sessionLabel !== snapshot.inspect.sessionLabel;
			const windowChanged =
				Boolean(live.currentWindow?.label) &&
				live.currentWindow?.label !== snapshot.inspect.currentWindow?.label;

			// Only auto-record in Stop fallback if the label started from a built-in placeholder
			// (avoid mistakenly marking a user's mid-turn manual rename as autoLabel).
			const shouldRecordSession =
				sessionChanged &&
				snapshot.sessionMode !== "manual-locked" &&
				isBuiltinPlaceholder(snapshot.inspect.sessionLabel);
			const shouldRecordWindow =
				windowChanged &&
				snapshot.windowMode !== "manual-locked" &&
				isBuiltinWindowPlaceholder(snapshot.inspect.currentWindow?.label ?? "");

			if (shouldRecordSession || shouldRecordWindow) {
				recordExternalShellRename(
					live,
					snapshot.inspect,
					snapshot.sessionMode,
					snapshot.windowMode,
					{ checkSession: shouldRecordSession, checkWindow: shouldRecordWindow },
					{ storePath, server },
				);
			}

			const { sessionMode, windowMode } = resolveInspectModes(live, storePath, server);
			let namingDone = Boolean(prev.namingDone);
			let namingPromptTurns = prev.namingPromptTurns ?? 0;
			if (!namingDone) {
				namingPromptTurns += 1;
				namingDone = shouldMarkNamingDone({
					sessionMode,
					windowMode,
					sessionLabel: live.sessionLabel,
					windowLabel: live.currentWindow?.label ?? "",
					windowBlockCount: live.currentWindow?.blockCount ?? 0,
					rexRenamed: Boolean(prev.rexRenamed),
					convTitleRenamed: Boolean(prev.convTitleRenamed),
					needsConvTitle:
						prev.needsConvTitle ?? Boolean(renameScript && !prev.existingConversationTitle),
					sessionChanged,
					windowChanged,
					lastUserInput: payload?.lastUserInput ?? "",
					namingPromptTurns,
				});
			}

			saveConvSnapshot(snapshotPath, {
				...prev,
				signature: computeStateSignature(live, sessionMode, windowMode),
				layoutSig: prev?.layoutSig ?? null,
				inspect: live,
				sessionMode,
				windowMode,
				namingDone,
				namingPromptTurns,
				turnStartSnapshot: null,
				updatedAt: Date.now(),
			});
			return {};
		}

		default:
			return {};
	}
}

async function readStdin() {
	let data = "";
	for await (const chunk of process.stdin) {
		data += chunk;
	}
	return data;
}

async function main() {
	const raw = await readStdin();
	let payload = {};
	try {
		payload = raw.trim() ? JSON.parse(raw) : {};
	} catch {
		payload = {};
	}

	try {
		const result = await handleHookEvent(payload);
		process.stdout.write(`${JSON.stringify(result ?? {})}\n`);
	} catch {
		const fallback = payload?.hookEventName === "PreToolUse" ? { decision: "allow" } : {};
		process.stdout.write(`${JSON.stringify(fallback)}\n`);
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
	void main();
}
