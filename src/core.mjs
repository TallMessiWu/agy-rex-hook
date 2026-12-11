/**
 * Core state machine and Rex integration for agy-rex-hook.
 *
 * Ports pi-rex-hook's two-level (Session + Tab/Window) ownership tracking,
 * manual-lock protection, multi-tab/multi-split upward generalization,
 * inspect-first policy, and closed-entry garbage collection to Antigravity CLI.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PRUNE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const EXEC_TIMEOUT_MS = 2500;

/**
 * Resolve the shared label store path.
 * Shares `~/.pi/agent/rex-session-labels.json` when Pi's agent directory exists
 * so mixed Pi + Antigravity tabs in the same Rex session share lock/auto state.
 */
export function getStorePath() {
	const override = process.env.REX_LABEL_STORE_PATH?.trim();
	if (override) return override;

	const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (piAgentDir) {
		return path.join(piAgentDir, "rex-session-labels.json");
	}

	const defaultPiDir = path.join(os.homedir(), ".pi", "agent");
	if (existsSync(defaultPiDir)) {
		return path.join(defaultPiDir, "rex-session-labels.json");
	}

	const pluginData = process.env.PLUGIN_DATA?.trim();
	if (pluginData) {
		return path.join(pluginData, "rex-session-labels.json");
	}

	return path.join(os.homedir(), ".config", "agy-rex-hook", "rex-session-labels.json");
}

export function getRexBin() {
	return process.env.REX_BIN_DIR ? path.join(process.env.REX_BIN_DIR, "rex") : "rex";
}

export function getCurrentServer() {
	return process.env.REX_SERVER?.trim() || "local";
}

export function getCurrentBlockId() {
	return process.env.REX_BLOCK?.trim() || "";
}

export function isInRex() {
	return Boolean(getCurrentBlockId());
}

export async function runRex(args) {
	try {
		const { stdout } = await execFileAsync(getRexBin(), args, {
			timeout: EXEC_TIMEOUT_MS,
			maxBuffer: 256 * 1024,
			windowsHide: true,
		});
		return stdout;
	} catch {
		return null;
	}
}

export function sanitizeLabel(raw) {
	if (typeof raw !== "string") return "";
	let cleaned = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
	if (
		cleaned.length >= 2 &&
		((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
			(cleaned.startsWith("'") && cleaned.endsWith("'")) ||
			(cleaned.startsWith("`") && cleaned.endsWith("`")))
	) {
		cleaned = cleaned.slice(1, -1).trim();
	}
	return cleaned;
}

export function parseSessionInspect(raw, currentBlockId = getCurrentBlockId()) {
	try {
		const data = JSON.parse(raw);
		if (!data || typeof data !== "object" || typeof data.session_id !== "string" || !data.session_id) {
			return null;
		}

		const windows = [];
		if (Array.isArray(data.windows)) {
			for (const w of data.windows) {
				if (!w || typeof w !== "object" || typeof w.window_id !== "string" || !w.window_id) {
					continue;
				}
				const blockIds = [];
				const blocks = [];
				if (Array.isArray(w.layers)) {
					for (const layer of w.layers) {
						if (!layer || typeof layer !== "object" || !Array.isArray(layer.blocks)) continue;
						for (const block of layer.blocks) {
							if (block && typeof block === "object" && typeof block.block_id === "string") {
								blockIds.push(block.block_id);
								blocks.push({
									blockId: block.block_id,
									label: typeof block.label === "string" ? block.label.trim() : "",
								});
							}
						}
					}
				}
				const focusedBlockId =
					typeof w.focused_block_id === "string" && w.focused_block_id.trim()
						? w.focused_block_id.trim()
						: undefined;
				windows.push({
					windowId: w.window_id,
					label: typeof w.label === "string" ? w.label.trim() : "",
					...(focusedBlockId ? { focusedBlockId } : {}),
					blockIds,
					blocks,
					blockCount: blockIds.length,
				});
			}
		}

		let currentWindow = null;
		if (currentBlockId) {
			currentWindow = windows.find((w) => w.blockIds.includes(currentBlockId)) ?? null;
		}
		if (!currentWindow && typeof data.active_window_id === "string") {
			currentWindow = windows.find((w) => w.windowId === data.active_window_id) ?? null;
		}
		if (!currentWindow && windows.length > 0) {
			currentWindow = windows[0];
		}

		return {
			sessionId: data.session_id,
			sessionLabel: typeof data.label === "string" ? data.label.trim() : "",
			windows,
			currentWindow,
		};
	} catch {
		return null;
	}
}

const SHELL_PROGRAMS = new Set(["zsh", "bash", "fish", "sh", "nu", "pwsh", "login"]);
const GENERIC_WORKSPACE_DIRS = new Set([
	"codes",
	"code",
	"workspace",
	"workspaces",
	"projects",
	"project",
	"repos",
	"repo",
	"dev",
	"src",
	"work",
	"tmp",
	"temp",
	"var",
	"etc",
	"usr",
	"opt",
	"users",
	"home",
	"root",
	"desktop",
	"downloads",
	"documents",
]);
const TITLE_MAX_LEN = 80;
const DEFAULT_MAX_CURRENT_WINDOW_PANES = 16;
const DEFAULT_MAX_TAB_PROBES = 64;
const DEFAULT_PROBE_CONCURRENCY = 8;
const MAX_PROMPT_TABS = 30;
const PROMPT_HEAD_TABS = 15;
const PROMPT_TAIL_TABS = 5;
const DOMINANT_PROJECT_RATIO = 0.75;

/**
 * Clean a terminal title for prompt use: drop spinner / status glyph prefixes,
 * backticks, extra whitespace, and cap the length.
 */
export function normalizeTerminalTitle(raw) {
	if (typeof raw !== "string") return "";
	let s = raw.replace(/[\u2800-\u28FF]/g, " ");
	s = s.replace(/[\r\n]+/g, " ").replace(/`/g, "'");
	s = s.replace(/^(?:[\s✳✶✻✽·•●○◐◓◑◒*]|🔔|⚠️?)+/u, "");
	s = s.replace(/\s+/g, " ").trim();
	if (!s) return "";
	const chars = Array.from(s);
	if (chars.length > TITLE_MAX_LEN) {
		s = `${chars.slice(0, TITLE_MAX_LEN).join("").trimEnd()}…`;
	}
	return s;
}

const GREETING_RE =
	/^(?:hi|hello|hey|yo|sup|test|ping|你好|您好|哈喽|嗨|在吗|在么|测试|在不在)[!！?？。.、~\s]*$/i;

/** Return true for empty or pure short greeting inputs that don't identify a task yet. */
export function isShortGreeting(text) {
	if (typeof text !== "string") return true;
	const trimmed = text.trim();
	if (!trimmed) return true;
	return GREETING_RE.test(trimmed);
}

/**
 * Read an existing conversation title from `<appDataDir>/annotations/<id>.pbtxt`.
 * Returns null when the file does not exist or has no `title:"..."` entry.
 */
export function readExistingConversationTitle(
	conversationId,
	appDataDir = path.join(os.homedir(), ".gemini", "antigravity-cli"),
) {
	if (!conversationId || typeof conversationId !== "string") return null;
	try {
		const pbtxtPath = path.join(appDataDir, "annotations", `${conversationId}.pbtxt`);
		const raw = readFileSync(pbtxtPath, "utf8");
		const match = /(?:^|\s)title:"((?:[^"\\]|\\.)*)"/.exec(raw);
		if (!match) return null;
		const unescaped = match[1].replace(/\\(.)/g, "$1");
		return sanitizeLabel(unescaped) || null;
	} catch {
		return null;
	}
}

/** Return true if either Rex session or current multi-pane tab is eligible for automatic naming. */
export function needsRexAutoNaming(inspect, sessionMode, windowMode) {
	const needsSession = sessionMode !== "manual-locked";
	const needsWindow = Boolean(
		inspect?.currentWindow &&
			inspect.currentWindow.blockCount > 1 &&
			windowMode !== "manual-locked",
	);
	return needsSession || needsWindow;
}

/** Decide at the end of a turn whether one-time naming is finished for this conversation. */
export function shouldMarkNamingDone({
	sessionMode,
	windowMode,
	sessionLabel = "",
	windowLabel = "",
	windowBlockCount = 2,
	rexRenamed = false,
	convTitleRenamed = false,
	needsConvTitle = true,
	sessionChanged = false,
	windowChanged = false,
	lastUserInput = "",
	namingPromptTurns = 1,
}) {
	const noRexTarget =
		sessionMode === "manual-locked" &&
		(windowMode === null || windowMode === "manual-locked" || windowBlockCount <= 1);
	if (noRexTarget && (!needsConvTitle || convTitleRenamed)) {
		return true;
	}
	if (rexRenamed || convTitleRenamed || sessionChanged || windowChanged) {
		return true;
	}
	const turns = namingPromptTurns ?? 1;
	if (isShortGreeting(lastUserInput) && turns < 2) {
		return false;
	}
	if (turns >= 2) {
		return true;
	}
	const sessionDone = sessionMode === "manual-locked" || !isBuiltinPlaceholder(sessionLabel);
	const windowDone =
		windowMode === null ||
		windowMode === "manual-locked" ||
		windowBlockCount <= 1 ||
		!isBuiltinWindowPlaceholder(windowLabel);
	return sessionDone && windowDone;
}

/** Static, cache-friendly naming notice used once one-time naming is complete. */
export function buildCompletedNamingInstructions() {
	return [
		"## Rex Session & Tab Naming",
		"Automatic naming for this conversation is complete. Do NOT automatically rename the Rex session, tab, or conversation title.",
		"Only call `rex_rename` with `userRequested: true` if the user explicitly asks in natural language to rename the Rex session or tab (or `rex_lock` / `rex_status` if asked).",
	].join("\n");
}

function parseJsonSafe(raw) {
	if (!raw) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function stripTrailingSlashes(p) {
	const normalized = p.replace(/\\/g, "/");
	if (normalized === "/") return "/";
	return normalized.replace(/\/+$/, "");
}

function basenamePosix(p) {
	const cleaned = stripTrailingSlashes(p.trim());
	if (!cleaned || cleaned === "/") return "";
	return path.posix.basename(cleaned);
}

/**
 * Extract a meaningful project/repository directory name from pane info,
 * excluding home directories and generic workspace container folders (like `Codes`, `tmp`, etc.).
 */
export function extractProjectName(info) {
	if (!info || info.isHome || !info.cwd) return null;
	const cwd = info.cwd.trim();
	if (!cwd || cwd === "/" || cwd === "~") return null;
	if (GENERIC_WORKSPACE_DIRS.has(cwd.toLowerCase())) return null;
	return cwd;
}

/**
 * Probe a single pane: fetch terminal title and foreground process info in parallel
 * so cwd/project context is preserved even when a terminal title is set.
 * Never throws.
 */
export async function probePane(blockId, execRex = runRex) {
	try {
		const [titleRaw, procRaw] = await Promise.all([
			execRex(["block", "call", "-b", blockId, "title"]),
			execRex(["block", "call", "-b", blockId, "process"]),
		]);
		const titleData = parseJsonSafe(titleRaw);
		const title = normalizeTerminalTitle(titleData?.title);

		const procData = parseJsonSafe(procRaw);
		const fg = procData?.foreground;

		let program = "";
		let cwd = "";
		let isHome = false;
		let hasProc = false;

		if (fg && typeof fg === "object") {
			if (typeof fg.argv0 === "string" && fg.argv0.trim()) {
				program = path.basename(fg.argv0.trim()).replace(/^-/, "");
			}
			if (!program && typeof fg.name === "string") program = fg.name.trim();

			const cwdPath = typeof fg.cwd === "string" ? fg.cwd.trim() : "";
			const homePath = typeof procData?.home === "string" ? procData.home.trim() : "";
			if (cwdPath) {
				cwd = basenamePosix(cwdPath);
				if (homePath && stripTrailingSlashes(cwdPath) === stripTrailingSlashes(homePath)) {
					isHome = true;
				}
			}
			hasProc = Boolean(program);
		}

		if (!title && !hasProc) return { probed: false };

		const result = { probed: true };
		if (title) result.title = title;
		if (hasProc) {
			result.program = program;
			result.cwd = cwd;
			result.isShell = SHELL_PROGRAMS.has(program);
			if (isHome) result.isHome = true;
		} else if (cwd) {
			result.cwd = cwd;
			if (isHome) result.isHome = true;
		}
		return result;
	} catch {
		return { probed: false };
	}
}

async function mapWithConcurrency(items, concurrency, worker) {
	const results = new Array(items.length);
	const limit = Math.max(1, Math.min(concurrency, items.length || 1));
	let nextIndex = 0;

	async function runWorker() {
		while (true) {
			const current = nextIndex;
			if (current >= items.length) return;
			nextIndex += 1;
			results[current] = await worker(items[current], current);
		}
	}

	await Promise.all(Array.from({ length: limit }, () => runWorker()));
	return results;
}

function buildSelfPaneInfo(currentCwd, currentHome) {
	const cwdPath = typeof currentCwd === "string" ? currentCwd.trim() : "";
	if (!cwdPath) return undefined;
	const cwd = basenamePosix(cwdPath);
	if (!cwd) return undefined;
	const homePath = typeof currentHome === "string" ? currentHome.trim() : "";
	const isHome = Boolean(
		homePath && stripTrailingSlashes(cwdPath) === stripTrailingSlashes(homePath),
	);
	return {
		probed: true,
		cwd,
		...(isHome ? { isHome: true } : {}),
	};
}

/**
 * Return a NEW inspect object whose windows carry `blocks` annotated with
 * per-pane info (title / foreground program / cwd).
 *
 * Uses tab-fair probing by default so large sessions (10–60+ tabs) are never blinded
 * by earlier multi-pane tabs:
 * - Current tab: probes up to `maxCurrentWindowPanes` (default 16) panes when `blockCount > 1`.
 * - Every other tab (up to `maxTabProbes`, default 64): probes 1 representative pane
 *   (preferring `focusedBlockId`, falling back to 1 extra pane if a default-named
 *   multi-pane tab's focused pane is an idle shell).
 * - If legacy `maxProbes` is explicitly provided, honors the flat probe cap.
 */
export async function enrichInspectWithBlockInfo(inspect, execRex = runRex, options = {}) {
	if (!inspect) return null;
	const currentBlockId = options.currentBlockId ?? getCurrentBlockId();
	const selfInfo = buildSelfPaneInfo(options.currentCwd, options.currentHome);

	// Legacy flat-budget mode when caller explicitly specifies `maxProbes`.
	if (options.maxProbes !== undefined) {
		let probeBudget = options.maxProbes;
		const windows = await Promise.all(
			inspect.windows.map(async (w) => {
				const baseBlocks = w.blocks ?? w.blockIds.map((id) => ({ blockId: id, label: "" }));
				const blocks = await Promise.all(
					baseBlocks.map(async (b) => {
						if (currentBlockId && b.blockId === currentBlockId) {
							return selfInfo ? { ...b, isSelf: true, info: selfInfo } : { ...b, isSelf: true };
						}
						if (probeBudget <= 0) {
							return { ...b, info: null, skipped: true };
						}
						probeBudget -= 1;
						return { ...b, info: await probePane(b.blockId, execRex) };
					}),
				);
				return { ...w, blocks };
			}),
		);

		const currentWindow = inspect.currentWindow
			? (windows.find((w) => w.windowId === inspect.currentWindow.windowId) ?? null)
			: null;
		return { ...inspect, windows, currentWindow };
	}

	const currentWinId = inspect.currentWindow?.windowId ?? null;
	const maxCurrentWindowPanes = options.maxCurrentWindowPanes ?? DEFAULT_MAX_CURRENT_WINDOW_PANES;
	const maxTabProbes = options.maxTabProbes ?? DEFAULT_MAX_TAB_PROBES;
	const probeCurrentWindowPanes = options.probeCurrentWindowPanes ?? true;
	const concurrency = options.concurrency ?? DEFAULT_PROBE_CONCURRENCY;

	let otherTabBudget = maxTabProbes;
	const windows = await mapWithConcurrency(inspect.windows, concurrency, async (w) => {
		const baseBlocks = w.blocks ?? w.blockIds.map((id) => ({ blockId: id, label: "" }));
		const isCurrent = w.windowId === currentWinId;

		if (isCurrent) {
			let currentBudget =
				probeCurrentWindowPanes && baseBlocks.length > 1 ? maxCurrentWindowPanes : 0;
			const blocks = [];
			const toProbe = [];

			for (let i = 0; i < baseBlocks.length; i++) {
				const b = baseBlocks[i];
				if (currentBlockId && b.blockId === currentBlockId) {
					blocks.push(selfInfo ? { ...b, isSelf: true, info: selfInfo } : { ...b, isSelf: true });
				} else if (currentBudget > 0) {
					currentBudget -= 1;
					blocks.push({ ...b });
					toProbe.push({ idx: i, blockId: b.blockId });
				} else {
					blocks.push({ ...b, info: null, skipped: true });
				}
			}

			if (toProbe.length > 0) {
				const probed = await mapWithConcurrency(toProbe, concurrency, async (item) => ({
					idx: item.idx,
					info: await probePane(item.blockId, execRex),
				}));
				for (const p of probed) {
					blocks[p.idx] = { ...blocks[p.idx], info: p.info };
				}
			}

			return { ...w, blocks };
		}

		// Other tab: allocate at most 1 representative pane probe (+ 1 fallback if default-named multi-pane tab focused pane is idle shell).
		if (baseBlocks.length === 0) {
			return { ...w, blocks: [] };
		}
		if (otherTabBudget <= 0) {
			return {
				...w,
				blocks: baseBlocks.map((b) => ({ ...b, info: null, skipped: true })),
			};
		}
		otherTabBudget -= 1;

		const repIdx = w.focusedBlockId
			? Math.max(
					0,
					baseBlocks.findIndex((b) => b.blockId === w.focusedBlockId),
				)
			: 0;
		const repBlock = baseBlocks[repIdx];
		const repInfo = await probePane(repBlock.blockId, execRex);

		let fallbackIdx = -1;
		let fallbackInfo = null;
		if (
			isBuiltinWindowPlaceholder(w.label) &&
			baseBlocks.length > 1 &&
			repInfo.probed &&
			!repInfo.title &&
			repInfo.isShell
		) {
			fallbackIdx = repIdx === 0 ? 1 : 0;
			fallbackInfo = await probePane(baseBlocks[fallbackIdx].blockId, execRex);
		}

		const blocks = baseBlocks.map((b, i) => {
			if (i === repIdx) return { ...b, info: repInfo };
			if (i === fallbackIdx) return { ...b, info: fallbackInfo };
			return { ...b, info: null, skipped: true };
		});

		return { ...w, blocks };
	});

	const currentWindow = inspect.currentWindow
		? (windows.find((w) => w.windowId === inspect.currentWindow.windowId) ?? null)
		: null;
	return { ...inspect, windows, currentWindow };
}

/** Describe one pane for the naming prompt. */
export function describePane(block) {
	if (block.isSelf) return "this conversation (you)";
	const label = (block.label || "").trim();
	const prefix =
		label && !/^shell$/i.test(label) && !isBuiltinWindowPlaceholder(label) ? `\`${label}\` — ` : "";
	const info = block.info;
	if (info?.title) return `${prefix}"${info.title}"`;
	if (info?.program) {
		if (info.isShell) {
			return `${prefix}idle shell (${info.program}${info.cwd ? `, in ${info.cwd}` : ""})`;
		}
		return `${prefix}${info.program}${info.cwd ? ` (in ${info.cwd})` : ""}`;
	}
	if (block.skipped) return `${prefix}(not inspected)`;
	return `${prefix}(no info)`;
}

function windowBlocksForLayout(w) {
	return w.blocks ?? w.blockIds.map((id) => ({ blockId: id, label: "" }));
}

function isIdleShellPane(b) {
	return Boolean(b.info?.probed && !b.info.title && b.info.isShell);
}

/**
 * Summarize all tabs in strict left-to-right order, computing working tabs,
 * idle tabs, project distribution, and dominant project (>= 75% of working tabs).
 */
export function summarizeSessionTabs(inspect) {
	const currentId = inspect.currentWindow?.windowId ?? null;
	const workingTabs = [];
	let idleTabCount = 0;

	const projectCounts = new Map();

	for (let i = 0; i < inspect.windows.length; i++) {
		const w = inspect.windows[i];
		const isCurrent = w.windowId === currentId;
		const hasExplicitLabel = Boolean(w.label && !isBuiltinWindowPlaceholder(w.label));
		const blocks = windowBlocksForLayout(w);

		const probedBlocks = blocks.filter((b) => b.info?.probed);
		const activeBlocks = blocks.filter(
			(b) => b.isSelf || (b.info?.probed && (Boolean(b.info.title) || !b.info.isShell)),
		);

		const isIdle =
			!isCurrent &&
			!hasExplicitLabel &&
			probedBlocks.length > 0 &&
			activeBlocks.length === 0 &&
			probedBlocks.every((b) => isIdleShellPane(b));

		let project = null;
		for (const b of [...activeBlocks, ...probedBlocks]) {
			const candidate = extractProjectName(b.info);
			if (candidate) {
				project = candidate;
				break;
			}
		}

		let summary;
		if (hasExplicitLabel) {
			summary = isCurrent ? `Tab "${w.label}" (current)` : `Tab "${w.label}"`;
		} else if (isCurrent) {
			const otherPaneDescs = activeBlocks
				.filter((b) => !b.isSelf)
				.slice(0, 2)
				.map((b) => describePane(b));
			summary =
				otherPaneDescs.length > 0
					? `this conversation (current; other panes: ${otherPaneDescs.join("; ")})`
					: "this conversation (current)";
		} else if (activeBlocks.length > 0) {
			summary = describePane(activeBlocks[0]);
		} else if (probedBlocks.length > 0) {
			summary = describePane(probedBlocks[0]);
		} else {
			summary = w.label ? `Tab "${w.label}" (no info)` : "(no info)";
		}

		const tabSummary = {
			index: i + 1,
			windowId: w.windowId,
			label: w.label,
			isCurrent,
			hasExplicitLabel,
			isIdle,
			project,
			summary,
		};

		if (isIdle) {
			idleTabCount += 1;
		} else {
			workingTabs.push(tabSummary);
			if (project) {
				projectCounts.set(project, (projectCounts.get(project) ?? 0) + 1);
			}
		}
	}

	const projectStats = [...projectCounts.entries()]
		.map(([name, count]) => ({ name, count }))
		.sort((a, b) => b.count - a.count);

	let dominantProject = null;
	if (workingTabs.length >= 2 && projectStats.length > 0) {
		const top = projectStats[0];
		if (top.count >= 2 && top.count / workingTabs.length >= DOMINANT_PROJECT_RATIO) {
			dominantProject = {
				name: top.name,
				count: top.count,
				total: workingTabs.length,
			};
		}
	}

	return {
		totalTabs: inspect.windows.length,
		workingTabs,
		idleTabCount,
		projectStats,
		dominantProject,
	};
}

/** Signature of the per-pane layout, excluding the current tab's own label. */
export function computeLayoutSignature(inspect) {
	const currentId = inspect.currentWindow?.windowId ?? null;
	return JSON.stringify(
		inspect.windows.map((w) => ({
			windowId: w.windowId,
			label: w.windowId === currentId ? null : w.label,
			panes: windowBlocksForLayout(w).map(describePane),
		})),
	);
}

function buildLayoutLines(inspect) {
	const currentId = inspect.currentWindow?.windowId ?? null;
	const overview = summarizeSessionTabs(inspect);
	const lines = [
		"Session layout in left-to-right tab order (tab → panes; pane info = terminal title or foreground program):",
	];

	if (overview.projectStats.length > 0) {
		const dist = overview.projectStats
			.map((p) => `${p.name} (${p.count}/${overview.workingTabs.length})`)
			.join(", ");
		lines.push(
			`Project distribution across working tabs: ${dist}${
				overview.dominantProject
					? ` [dominant project: ${overview.dominantProject.name}]`
					: ""
			}.`,
		);
	}

	const renderWindow = (w, oneBasedIndex) => {
		const isCurrent = w.windowId === currentId;
		const tag = isCurrent
			? " (current tab)"
			: isBuiltinWindowPlaceholder(w.label)
				? " (default name)"
				: "";
		const blocks = windowBlocksForLayout(w);
		const project = blocks.map((b) => extractProjectName(b.info)).find(Boolean) ?? null;
		const projSuffix = project ? ` [project: ${project}]` : "";
		lines.push(`- Tab ${oneBasedIndex} \`${w.label || "(empty)"}\`${tag}${projSuffix}:`);

		if (isCurrent) {
			const toShow = blocks.slice(0, DEFAULT_MAX_CURRENT_WINDOW_PANES);
			for (const b of toShow) {
				lines.push(`  - ${describePane(b)}`);
			}
			if (blocks.length > toShow.length) {
				lines.push(`  - … (+${blocks.length - toShow.length} more panes)`);
			}
			return;
		}

		// For other tabs, render probed panes (skip unprobed sibling panes to keep large sessions compact).
		const probed = blocks.filter((b) => !b.skipped);
		const toShow = probed.length > 0 ? probed : blocks.slice(0, 1);
		for (const b of toShow) {
			lines.push(`  - ${describePane(b)}`);
		}
		if (blocks.length > toShow.length) {
			lines.push(`  - … (+${blocks.length - toShow.length} more panes in tab)`);
		}
	};

	const totalTabs = inspect.windows.length;
	if (totalTabs <= MAX_PROMPT_TABS) {
		for (let i = 0; i < totalTabs; i++) {
			renderWindow(inspect.windows[i], i + 1);
		}
		return lines;
	}

	// Large session (> 30 tabs): keep leftmost 15 tabs (anchors) + current tab (if middle) + last 5 tabs.
	const headEnd = PROMPT_HEAD_TABS;
	const tailStart = Math.max(headEnd, totalTabs - PROMPT_TAIL_TABS);
	const currentIdx = inspect.windows.findIndex((w) => w.windowId === currentId);
	const middleCurrent = currentIdx >= headEnd && currentIdx < tailStart ? currentIdx : -1;

	for (let i = 0; i < headEnd; i++) {
		renderWindow(inspect.windows[i], i + 1);
	}
	const omittedBefore = middleCurrent !== -1 ? middleCurrent - headEnd : tailStart - headEnd;
	if (omittedBefore > 0) {
		lines.push(
			`- … (${omittedBefore} middle tabs omitted; included in project distribution above)`,
		);
	}
	if (middleCurrent !== -1) {
		renderWindow(inspect.windows[middleCurrent], middleCurrent + 1);
		const omittedAfter = tailStart - (middleCurrent + 1);
		if (omittedAfter > 0) {
			lines.push(
				`- … (${omittedAfter} middle tabs omitted; included in project distribution above)`,
			);
		}
	}
	for (let i = tailStart; i < totalTabs; i++) {
		renderWindow(inspect.windows[i], i + 1);
	}
	return lines;
}

export async function inspectRexSession(sessionId, execRex = runRex) {
	const args = sessionId
		? ["session", "inspect", sessionId, "--json"]
		: ["session", "inspect", "--json"];
	const out = await execRex(args);
	if (!out) return null;
	return parseSessionInspect(out, sessionId ? "" : getCurrentBlockId());
}

export async function inspectRexState(execRex = runRex) {
	return inspectRexSession(undefined, execRex);
}

export async function listLiveSessionIds(execRex = runRex) {
	const out = await execRex(["session", "ls", "--json"]);
	if (!out) return null;
	try {
		const data = JSON.parse(out);
		if (!data || !Array.isArray(data.sessions)) return null;
		const ids = new Set();
		for (const item of data.sessions) {
			if (item && typeof item === "object" && typeof item.session_id === "string") {
				ids.add(item.session_id);
			}
		}
		return ids;
	} catch {
		return null;
	}
}

export function stripDefaultNamingParagraph(raw) {
	const paragraphs = raw.trim().split(/\n{2,}/);
	const filtered = paragraphs.filter(
		(p) => !/^Name the session as part of handling\b/i.test(p.trim()),
	);
	return filtered.join("\n\n").trim();
}

export async function getRexBaseContext(execRex = runRex) {
	const raw = await execRex([
		"__internal",
		"session-start",
		"--agent",
		"antigravity",
		"--feature-session-naming=false",
	]);
	if (raw) return stripDefaultNamingParagraph(raw);
	// Fallback for older Rex versions without --feature-session-naming
	const legacy = await execRex(["__internal", "session-start", "--agent", "antigravity"]);
	return legacy ? stripDefaultNamingParagraph(legacy) : null;
}

/**
 * Built-in random session label word lists from Rex server's
 * `(*Sessions).generateDefaultSessionLabel` (`<adjective>-<noun>`).
 */
const REX_SESSION_ADJECTIVES = new Set([
	"amber",
	"arid",
	"bold",
	"brave",
	"calm",
	"cosmic",
	"crisp",
	"dawn",
	"drifting",
	"dusty",
	"eager",
	"electric",
	"fading",
	"floral",
	"gentle",
	"hidden",
	"humming",
	"icy",
	"lively",
	"lunar",
	"misty",
	"morning",
	"polished",
	"quiet",
	"restless",
	"rolling",
	"shy",
	"silent",
	"solar",
	"sparkling",
	"still",
	"sunlit",
	"tidal",
	"twilight",
	"wandering",
	"wispy",
]);

const REX_SESSION_NOUNS = new Set([
	"atoll",
	"basin",
	"bay",
	"brook",
	"canyon",
	"cedar",
	"cliff",
	"cove",
	"dune",
	"ember",
	"fjord",
	"forest",
	"glade",
	"harbour",
	"hollow",
	"lagoon",
	"meadow",
	"mesa",
	"moor",
	"orchard",
	"pine",
	"prairie",
	"reef",
	"ridge",
	"river",
	"shoal",
	"sierra",
	"spire",
	"steppe",
	"summit",
	"thicket",
	"tundra",
	"valley",
	"willow",
	"alcove",
	"bluff",
	"creek",
	"delta",
	"grotto",
	"isle",
	"marsh",
	"narrows",
	"oasis",
	"quarry",
	"savanna",
	"strait",
	"terrace",
	"vale",
]);

const REX_RANDOM_SESSION_RE = /^([a-z]+)-([a-z]+)(?:-\d+)?$/;

export function isRexRandomSessionLabel(label) {
	const trimmed = (label || "").trim().toLowerCase();
	const match = REX_RANDOM_SESSION_RE.exec(trimmed);
	if (!match) return false;
	return REX_SESSION_ADJECTIVES.has(match[1]) && REX_SESSION_NOUNS.has(match[2]);
}

export function isBuiltinPlaceholder(label) {
	const trimmed = (label || "").trim();
	if (!trimmed) return true;
	if (/^onboarding$/i.test(trimmed)) return true;
	if (/^session(?:\s+[a-z0-9-]+)?$/i.test(trimmed)) return true;
	if (/^untitled$/i.test(trimmed)) return true;
	if (isRexRandomSessionLabel(trimmed)) return true;
	return false;
}

export function isBuiltinWindowPlaceholder(label) {
	const trimmed = (label || "").trim();
	if (!trimmed) return true;
	if (/^window(?:\s+[a-z0-9-]+)?$/i.test(trimmed)) return true;
	if (/^tab(?:\s+[a-z0-9-]+)?$/i.test(trimmed)) return true;
	if (/^untitled$/i.test(trimmed)) return true;
	if (/^shell$/i.test(trimmed)) return true;
	return false;
}

export function isPlaceholderForKind(label, kind) {
	return kind === "window" ? isBuiltinWindowPlaceholder(label) : isBuiltinPlaceholder(label);
}

export function loadStore(storePath = getStorePath()) {
	try {
		const raw = readFileSync(storePath, "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed;
	} catch {
		return {};
	}
}

export function saveStore(store, storePath = getStorePath()) {
	try {
		const cutoff = Date.now() - PRUNE_MAX_AGE_MS;
		const pruned = {};
		for (const [id, rec] of Object.entries(store)) {
			if (rec && typeof rec.updatedAt === "number" && rec.updatedAt >= cutoff) {
				pruned[id] = rec;
			}
		}
		mkdirSync(path.dirname(storePath), { recursive: true });
		const tmpPath = `${storePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
		writeFileSync(tmpPath, `${JSON.stringify(pruned, null, 2)}\n`, "utf8");
		renameSync(tmpPath, storePath);
	} catch {
		// Non-fatal: never interrupt the agent run if state persistence fails.
	}
}

export function updateStoreEntry(id, updater, storePath = getStorePath()) {
	const store = loadStore(storePath);
	store[id] = updater(store[id]);
	saveStore(store, storePath);
}

export function pruneStoreEntries(
	store,
	liveSessionIds,
	currentSessionId,
	currentServer,
	now = Date.now(),
	currentWindowIds,
) {
	if (!liveSessionIds.has(currentSessionId)) {
		return { next: { ...store }, removed: 0 };
	}

	const cutoff = now - PRUNE_MAX_AGE_MS;
	const next = {};
	let removed = 0;

	for (const [id, rec] of Object.entries(store)) {
		const isExpired = !rec || typeof rec.updatedAt !== "number" || rec.updatedAt < cutoff;
		const isSameServer = !rec?.server || rec.server === currentServer;
		const isWindow = rec?.kind === "window" || id.startsWith("window:");

		let isClosedOnServer = false;
		if (isSameServer) {
			if (isWindow) {
				if (rec?.sessionId && !liveSessionIds.has(rec.sessionId)) {
					isClosedOnServer = true;
				} else if (
					rec?.sessionId === currentSessionId &&
					currentWindowIds &&
					!currentWindowIds.has(id)
				) {
					isClosedOnServer = true;
				}
			} else if (!liveSessionIds.has(id)) {
				isClosedOnServer = true;
			}
		}

		if (isExpired || isClosedOnServer) {
			removed++;
		} else {
			next[id] = rec;
		}
	}

	return { next, removed };
}

export async function pruneClosedEntries(inspect, deps = {}) {
	const storePath = deps.storePath ?? getStorePath();
	const execRex = deps.execRex ?? runRex;
	const server = deps.server ?? getCurrentServer();
	const now = deps.now ?? (() => Date.now());

	const store = loadStore(storePath);
	if (Object.keys(store).length === 0) return 0;

	const liveIds = await listLiveSessionIds(execRex);
	if (!liveIds) return 0;

	const currentWindowIds = new Set(inspect.windows.map((w) => w.windowId));
	const { next, removed } = pruneStoreEntries(
		store,
		liveIds,
		inspect.sessionId,
		server,
		now(),
		currentWindowIds,
	);

	if (removed > 0) {
		saveStore(next, storePath);
	}
	return removed;
}

export function resolveTargetOwnership(
	target,
	storePath = getStorePath(),
	currentServer = getCurrentServer(),
	now = () => Date.now(),
) {
	const store = loadStore(storePath);
	const record = store[target.id];

	if (record?.locked) {
		return "manual-locked";
	}

	if (record?.autoLabel) {
		if (target.label === record.autoLabel || isPlaceholderForKind(target.label, target.kind)) {
			return "auto-managed";
		}
		// Label changed externally from last agent-written label -> user renamed it manually.
		store[target.id] = {
			...record,
			kind: target.kind,
			...(target.sessionId ? { sessionId: target.sessionId } : {}),
			locked: true,
			server: currentServer,
			updatedAt: now(),
		};
		saveStore(store, storePath);
		return "manual-locked";
	}

	if (isPlaceholderForKind(target.label, target.kind)) {
		return "auto-managed";
	}

	return "inspect-first";
}

export function resolveInspectModes(inspect, storePath = getStorePath(), server = getCurrentServer()) {
	const sessionMode = resolveTargetOwnership(
		{ id: inspect.sessionId, label: inspect.sessionLabel, kind: "session" },
		storePath,
		server,
	);
	const windowMode = inspect.currentWindow
		? resolveTargetOwnership(
				{
					id: inspect.currentWindow.windowId,
					label: inspect.currentWindow.label,
					kind: "window",
					sessionId: inspect.sessionId,
				},
				storePath,
				server,
			)
		: null;
	return { sessionMode, windowMode };
}

export async function performProtectedRename(params, deps = {}) {
	const inspectFn = deps.inspect ?? (() => inspectRexState(deps.execRex ?? runRex));
	const execRex = deps.execRex ?? runRex;
	const storePath = deps.storePath ?? getStorePath();
	const server = deps.server ?? getCurrentServer();
	const now = deps.now ?? (() => Date.now());

	const nextSessionLabel = sanitizeLabel(params?.sessionLabel);
	const nextWindowLabel = sanitizeLabel(params?.windowLabel);
	const userRequested = Boolean(params?.userRequested);
	const explicitLock = typeof params?.lock === "boolean" ? params.lock : undefined;

	if (!nextSessionLabel && !nextWindowLabel) {
		return {
			ok: false,
			summary: "Provide at least one non-empty `sessionLabel` or `windowLabel`.",
			sessionRenamed: false,
			sessionSkippedLocked: false,
			windowRenamed: false,
			windowSkippedLocked: false,
		};
	}

	const live = await inspectFn();
	if (!live) {
		return {
			ok: false,
			summary: "Failed to inspect current Rex session.",
			sessionRenamed: false,
			sessionSkippedLocked: false,
			windowRenamed: false,
			windowSkippedLocked: false,
		};
	}

	const messages = [];
	let sessionRenamed = false;
	let sessionSkippedLocked = false;
	let windowRenamed = false;
	let windowSkippedLocked = false;
	let anyFailed = false;

	if (nextSessionLabel) {
		const sessionMode = resolveTargetOwnership(
			{ id: live.sessionId, label: live.sessionLabel, kind: "session" },
			storePath,
			server,
			now,
		);
		if (sessionMode === "manual-locked" && !userRequested) {
			sessionSkippedLocked = true;
			messages.push(
				`Skipped session rename: current session label \`${live.sessionLabel}\` is user-locked.`,
			);
		} else {
			// If user explicitly asked to rename, lock it by default unless caller explicitly set lock: false.
			const shouldLock =
				explicitLock !== undefined
					? explicitLock
					: userRequested || sessionMode === "manual-locked";

			if (nextSessionLabel === live.sessionLabel) {
				updateStoreEntry(
					live.sessionId,
					(prev) =>
						shouldLock
							? {
									...prev,
									kind: "session",
									locked: true,
									server,
									updatedAt: now(),
								}
							: {
									kind: "session",
									autoLabel: nextSessionLabel,
									locked: false,
									server,
									updatedAt: now(),
								},
					storePath,
				);
				messages.push(
					`Session label unchanged (\`${nextSessionLabel}\`${shouldLock ? ", locked" : ""}).`,
				);
			} else {
				const res = await execRex(["session", "rename", live.sessionId, nextSessionLabel]);
				if (res === null) {
					anyFailed = true;
					messages.push(`Failed to rename Rex session to \`${nextSessionLabel}\`.`);
				} else {
					sessionRenamed = true;
					updateStoreEntry(
						live.sessionId,
						(prev) =>
							shouldLock
								? {
										...prev,
										kind: "session",
										locked: true,
										server,
										updatedAt: now(),
									}
								: {
										kind: "session",
										autoLabel: nextSessionLabel,
										locked: false,
										server,
										updatedAt: now(),
									},
						storePath,
					);
					messages.push(
						`Renamed Rex session to \`${nextSessionLabel}\`${shouldLock ? " (locked)" : ""}.`,
					);
				}
			}
		}
	}

	if (nextWindowLabel) {
		if (!live.currentWindow) {
			anyFailed = true;
			messages.push("Failed to rename Rex tab: current window could not be resolved.");
		} else {
			const win = live.currentWindow;
			const windowMode = resolveTargetOwnership(
				{
					id: win.windowId,
					label: win.label,
					kind: "window",
					sessionId: live.sessionId,
				},
				storePath,
				server,
				now,
			);
			if (windowMode === "manual-locked" && !userRequested) {
				windowSkippedLocked = true;
				messages.push(`Skipped tab rename: current tab label \`${win.label}\` is user-locked.`);
			} else {
				const shouldLock =
					explicitLock !== undefined
						? explicitLock
						: userRequested || windowMode === "manual-locked";

				if (nextWindowLabel === win.label) {
					updateStoreEntry(
						win.windowId,
						(prev) =>
							shouldLock
								? {
										...prev,
										kind: "window",
										sessionId: live.sessionId,
										locked: true,
										server,
										updatedAt: now(),
									}
								: {
										kind: "window",
										sessionId: live.sessionId,
										autoLabel: nextWindowLabel,
										locked: false,
										server,
										updatedAt: now(),
									},
						storePath,
					);
					messages.push(
						`Tab label unchanged (\`${nextWindowLabel}\`${shouldLock ? ", locked" : ""}).`,
					);
				} else {
					const res = await execRex(["window", "rename", win.windowId, nextWindowLabel]);
					if (res === null) {
						anyFailed = true;
						messages.push(`Failed to rename Rex tab to \`${nextWindowLabel}\`.`);
					} else {
						windowRenamed = true;
						updateStoreEntry(
							win.windowId,
							(prev) =>
								shouldLock
									? {
											...prev,
											kind: "window",
											sessionId: live.sessionId,
											locked: true,
											server,
											updatedAt: now(),
										}
									: {
											kind: "window",
											sessionId: live.sessionId,
											autoLabel: nextWindowLabel,
											locked: false,
											server,
											updatedAt: now(),
										},
							storePath,
						);
						messages.push(
							`Renamed Rex tab to \`${nextWindowLabel}\`${shouldLock ? " (locked)" : ""}.`,
						);
					}
				}
			}
		}
	}

	return {
		ok: !anyFailed,
		summary: messages.join(" "),
		sessionRenamed,
		sessionSkippedLocked,
		windowRenamed,
		windowSkippedLocked,
	};
}

export async function performLockToggle(params, deps = {}) {
	const inspectFn = deps.inspect ?? (() => inspectRexState(deps.execRex ?? runRex));
	const storePath = deps.storePath ?? getStorePath();
	const server = deps.server ?? getCurrentServer();
	const now = deps.now ?? (() => Date.now());

	const rawScope = typeof params?.scope === "string" ? params.scope.trim().toLowerCase() : "session";
	const scope =
		rawScope === "tab" || rawScope === "window"
			? "tab"
			: rawScope === "all" || rawScope === "both"
				? "all"
				: "session";
	const locked = Boolean(params?.locked);

	const live = await inspectFn();
	if (!live) {
		return { ok: false, summary: "Failed to inspect current Rex session." };
	}

	const parts = [];
	if (scope === "session" || scope === "all") {
		updateStoreEntry(
			live.sessionId,
			(prev) =>
				locked
					? {
							...prev,
							kind: "session",
							locked: true,
							server,
							updatedAt: now(),
						}
					: {
							kind: "session",
							autoLabel: live.sessionLabel,
							locked: false,
							server,
							updatedAt: now(),
						},
			storePath,
		);
		parts.push(`Session \`${live.sessionLabel || "(empty)"}\``);
	}

	if ((scope === "tab" || scope === "all") && live.currentWindow) {
		const win = live.currentWindow;
		updateStoreEntry(
			win.windowId,
			(prev) =>
				locked
					? {
							...prev,
							kind: "window",
							sessionId: live.sessionId,
							locked: true,
							server,
							updatedAt: now(),
						}
					: {
							kind: "window",
							sessionId: live.sessionId,
							autoLabel: win.label,
							locked: false,
							server,
							updatedAt: now(),
						},
			storePath,
		);
		parts.push(`Tab \`${win.label || "(empty)"}\``);
	}

	const actionText = locked
		? "Locked (will not auto-overwrite)"
		: "Unlocked (restored to auto-managed)";
	return {
		ok: true,
		summary: `${actionText}: ${parts.join(", ")}.`,
	};
}

export function formatModeLabel(mode) {
	switch (mode) {
		case "auto-managed":
			return "auto-managed by agent";
		case "manual-locked":
			return "user-named / locked";
		case "inspect-first":
			return "untracked — may be a Rex auto-generated random label like `floral-ember` or a user-chosen name";
		default:
			return String(mode);
	}
}

export function buildNamingInstructions(inspect, sessionMode, windowMode, options = {}) {
	const sessionDisplay = inspect.sessionLabel ? `\`${inspect.sessionLabel}\`` : "(empty)";
	const currentWin = inspect.currentWindow;
	const windowDisplay = currentWin?.label ? `\`${currentWin.label}\`` : "(empty)";
	const renameConversationScript = options?.renameConversationScript || "";
	const existingConversationTitle = options?.existingConversationTitle || null;

	const lines = ["## Rex Session & Tab Naming Policy"];

	const tabCount = inspect.windows.length;
	const sessionMetaParts = [
		formatModeLabel(sessionMode),
		`${tabCount} ${tabCount === 1 ? "tab" : "tabs"}`,
	];
	lines.push(`Current Rex session label: ${sessionDisplay} (${sessionMetaParts.join("; ")}).`);

	if (currentWin && windowMode) {
		const paneCount = currentWin.blockCount;
		const winMetaParts = [
			formatModeLabel(windowMode),
			`${paneCount} ${paneCount === 1 ? "pane" : "panes"}`,
		];
		lines.push(`Current Rex tab (window) label: ${windowDisplay} (${winMetaParts.join("; ")}).`);
	}

	const bothLocked =
		sessionMode === "manual-locked" && (windowMode === null || windowMode === "manual-locked");
	const isMultiPaneTab = Boolean(currentWin && currentWin.blockCount > 1);
	const noRexTarget = !needsRexAutoNaming(inspect, sessionMode, windowMode);
	const needsConvTitle = Boolean(renameConversationScript && !existingConversationTitle);

	if (noRexTarget && !needsConvTitle) {
		lines.push(
			bothLocked
				? "- Both the Rex session and current tab are user-locked. Do NOT automatically rename either of them."
				: "- The Rex session is user-locked and the current tab has only 1 pane, so do NOT automatically rename either of them (let Rex show the pane's own title).",
			"- If the user explicitly asks in natural language to rename them, call the `rex_rename` MCP tool with `userRequested: true`. If they ask to unlock auto-naming, call `rex_lock` with `locked: false`.",
		);
		return lines.join("\n");
	}

	if (noRexTarget && needsConvTitle) {
		lines.push(
			bothLocked
				? "- Both the Rex session and current tab are user-locked. Do NOT automatically rename either of them."
				: "- The Rex session is user-locked and the current tab has only 1 pane, so do NOT automatically rename either of them (let Rex show the pane's own title).",
			`- One-time conversation / pane title: run \`node "${renameConversationScript}" "<concise title>"\` via \`run_command\` with \`BypassSandbox: true\` (the local Antigravity server port is outside the sandbox) once on the first request that identifies the work (skip pure greetings) to set this conversation's title in the user's language, so the pane header and \`/resume\` display a clean title while preserving the spinner & logo.`,
			"- Language & style: match the user's language. Prefer the shortest clear label without padding or filler words, while allowing longer labels when specific identifiers or qualifiers are genuinely needed for clarity. For Chinese conversations, use a concise Chinese/mixed topic phrase (e.g. `PR检视`, `排查PDF乱码`, `PR44363检视`); for English conversations, use concise lowercase words joined by hyphens, typically 2-4 words (e.g. `pr-review`, `fix-login-redirect`). No quotes or trailing punctuation.",
			"- If the user explicitly asks in natural language to rename the Rex session or tab, call `rex_rename` with `userRequested: true`. If they ask to unlock auto-naming, call `rex_lock` with `locked: false`.",
		);
		return lines.join("\n");
	}

	lines.push(...buildLayoutLines(inspect));

	if (existingConversationTitle) {
		lines.push(
			`Current conversation title: \`${existingConversationTitle}\` (already set — do NOT overwrite automatically).`,
		);
	}

	lines.push(
		"- Always prefer calling the `rex_rename` MCP tool (pass `sessionLabel`, `windowLabel`, or both in one call; it may appear with an MCP server prefix) instead of running `rex session rename` / `rex window rename` in shell, and do NOT load the full `rex` skill just to rename.",
		"- If the user explicitly asks in natural language to rename the session or tab, call `rex_rename` with `userRequested: true` (this overrides locks and locks the user's chosen name). If they ask to lock/unlock or inspect naming status, use `rex_lock` or `rex_status`.",
	);

	if (sessionMode === "manual-locked") {
		lines.push(
			"- Session is user-locked: do NOT pass `sessionLabel` automatically (only with `userRequested: true` when explicitly asked).",
		);
	} else if (sessionMode === "inspect-first") {
		lines.push(
			"- Session is untracked: if its label is a meaningless random/generic placeholder (e.g. `floral-ember`, `Onboarding`, `default`), rename it on the first request that identifies the work. If it already looks like a meaningful project, repository, or user-chosen name (including any Chinese label or workspace name), treat it as user-named and do NOT overwrite it automatically.",
		);
	} else {
		lines.push(
			"- Session is auto-managed (unlocked): compare the current session label against ALL working tabs in the layout (plus your own task). If the current label is a placeholder, outdated, or too narrow to cover the active tabs (for example, it still reflects an earlier tab's topic after new tabs were added), actively call `rex_rename` with a new `sessionLabel` on the first request without waiting for the user to ask. Skip only if the current label already accurately summarizes all working tabs.",
		);
	}

	if (currentWin && windowMode === "manual-locked") {
		lines.push(
			"- Current tab is user-locked: do NOT pass `windowLabel` automatically (only with `userRequested: true` when explicitly asked).",
		);
	} else if (currentWin && windowMode === "inspect-first" && isMultiPaneTab) {
		lines.push(
			"- Current tab is untracked: rename it if its label is a generic placeholder (e.g. `Window 264dc4ae`, `shell`, `Untitled`); if it already looks like a meaningful user-chosen name, do NOT overwrite it automatically.",
		);
	} else if (currentWin && windowMode === "auto-managed" && isMultiPaneTab) {
		lines.push(
			"- Current tab is auto-managed (unlocked): compare the current tab label against all panes in this tab (plus your own task). If it is a placeholder, outdated, or too narrow, actively call `rex_rename` with an updated `windowLabel` on the first request without waiting for the user to ask. Skip only if the current label already accurately summarizes the tab.",
		);
	}

	lines.push(
		"- One-time naming: perform this naming decision ONCE on the first request that identifies the work (skip pure greetings). Once done, do NOT re-evaluate or rename on later turns even if the topic drifts, unless the user explicitly asks.",
	);

	if (needsConvTitle) {
		lines.push(
			`- Conversation / pane title (once): run \`node "${renameConversationScript}" "<concise title>"\` via \`run_command\` with \`BypassSandbox: true\` (the local Antigravity server port is outside the sandbox) to set this conversation's title in the user's language, so the pane header and \`/resume\` display a clean title while preserving the spinner & logo.`,
		);
	}

	if (currentWin && windowMode !== "manual-locked") {
		lines.push(
			isMultiPaneTab
				? "- Tab naming (`windowLabel`): this tab has multiple panes — synthesize one concise shared theme from all panes listed under the current tab (their titles/programs plus your own task); ignore idle shells and panes with no info."
				: "- Tab naming (`windowLabel`): this tab has only 1 pane — do NOT pass `windowLabel` automatically (let Rex display the pane's own title). Only rename a tab when it has multiple panes or when the user explicitly asks (`userRequested: true`).",
		);
	}

	if (sessionMode !== "manual-locked") {
		lines.push(
			"- Session naming (`sessionLabel`): the session label names the group of tabs. Derive it from every working tab in strict left-to-right order — use each tab's label, and for default-named tabs (e.g. `Window 1a2b3c4d`) use the pane titles under them; ignore idle-shell-only tabs. Follow this 4-level priority: (1) Single working tab: match that tab's topic — call `rex_rename` with `sessionLabel` (omit `windowLabel` when the tab has only 1 pane). (2) Shared task theme across working tabs (regardless of count): use one concise shared theme (e.g. `PR44363检视` + `PR44364检视` → `PR检视`). (3) Different tasks within the same or dominant project/repo (>=75% of working tabs, marked `[dominant project: ...]`): use that project/repo name directly (e.g. `sglang-forge`). (4) Unrelated working tabs across different projects: for 2 working tabs, join both concise topics (e.g. `Clash与字体`); for 3+ working tabs (3, 6, 15, 30+), anchor the LEFTMOST 2 working tabs in left-to-right order (do NOT prioritize the current tab) plus `等` / `-etc` WITHOUT any count number (e.g. `Clash、字体等`, `clash-font-etc`) — avoid vague buckets like `日常开发`, `杂项`, `多任务`, `misc-tasks`. Anti-drift: if the current session label is not a placeholder and already satisfies the applicable rule above, keep it unchanged. Capture the stable topic, not transient execution/batch/dispatch modifiers (avoid filler like `批量`, `并行`, `多个`, `调度`, `处理`, `意见`).",
		);
	}

	lines.push("- You can only rename the current tab and the session; never rename other tabs.");

	lines.push(
		"- Language & style: match the user's language. Prefer the shortest clear label without padding or filler words, while allowing longer labels when specific identifiers or qualifiers are genuinely needed for clarity. For Chinese conversations, use a concise Chinese/mixed topic phrase (e.g. `PR检视`, `排查PDF乱码`, `PR44363检视`); for English conversations, use concise lowercase words joined by hyphens, typically 2-4 words (e.g. `pr-review`, `fix-login-redirect`). No quotes or trailing punctuation.",
		"- Keep any mention of the rename brief (or omit it). If renaming fails, continue the task.",
	);

	return lines.join("\n");
}

export function buildNamingDeltaInstructions(inspect, sessionMode, windowMode, options = {}) {
	const sessionDisplay = inspect.sessionLabel ? `\`${inspect.sessionLabel}\`` : "(empty)";
	const currentWin = inspect.currentWindow;
	const windowDisplay = currentWin?.label ? `\`${currentWin.label}\`` : "(empty)";
	const existingConversationTitle = options?.existingConversationTitle || null;
	const prevSessionMode = options?.prevSessionMode ?? null;
	const prevWindowMode = options?.prevWindowMode ?? null;
	const prevBlockCount = options?.prevBlockCount ?? null;

	const lines = ["## Rex Layout Update"];

	const tabCount = inspect.windows.length;
	lines.push(
		`Current Rex session label: ${sessionDisplay} (${formatModeLabel(sessionMode)}; ${tabCount} ${tabCount === 1 ? "tab" : "tabs"}).`,
	);

	if (currentWin && windowMode) {
		const paneCount = currentWin.blockCount;
		lines.push(
			`Current Rex tab (window) label: ${windowDisplay} (${formatModeLabel(windowMode)}; ${paneCount} ${paneCount === 1 ? "pane" : "panes"}).`,
		);
	}

	lines.push(...buildLayoutLines(inspect));

	if (existingConversationTitle) {
		lines.push(
			`Current conversation title: \`${existingConversationTitle}\` (already set — do NOT overwrite automatically).`,
		);
	}

	const isMultiPaneTab = Boolean(currentWin && currentWin.blockCount > 1);
	const prevIsMultiPane = prevBlockCount !== null ? prevBlockCount > 1 : null;

	if (prevSessionMode && prevSessionMode !== sessionMode) {
		if (sessionMode === "manual-locked") {
			lines.push(
				"- Session is now user-locked: do NOT pass `sessionLabel` automatically (only with `userRequested: true` when explicitly asked).",
			);
		} else if (sessionMode === "auto-managed") {
			lines.push("- Session is now auto-managed (unlocked).");
		}
	}

	if (currentWin && prevWindowMode && prevWindowMode !== windowMode) {
		if (windowMode === "manual-locked") {
			lines.push(
				"- Current tab is now user-locked: do NOT pass `windowLabel` automatically (only with `userRequested: true` when explicitly asked).",
			);
		} else if (windowMode === "auto-managed") {
			lines.push("- Current tab is now auto-managed (unlocked).");
		}
	}

	if (
		currentWin &&
		windowMode !== "manual-locked" &&
		prevIsMultiPane !== null &&
		prevIsMultiPane !== isMultiPaneTab
	) {
		lines.push(
			isMultiPaneTab
				? "- Tab naming (`windowLabel`): this tab now has multiple panes — synthesize one concise shared theme from all panes under the current tab."
				: "- Tab naming (`windowLabel`): this tab now has only 1 pane — do NOT pass `windowLabel` automatically.",
		);
	}

	lines.push(
		"- Apply the Rex Session & Tab Naming Policy injected earlier (skip if the one-time naming decision is already done).",
	);

	return lines.join("\n");
}

export function computeStateSignature(inspect, sessionMode, windowMode) {
	const currentWin = inspect.currentWindow;
	const namedOtherTabs = (currentWin
		? inspect.windows.filter((w) => w.windowId !== currentWin.windowId)
		: []
	)
		.map((w) => w.label)
		.filter((lbl) => lbl && !isBuiltinWindowPlaceholder(lbl))
		.sort();

	return JSON.stringify({
		sessionId: inspect.sessionId,
		sessionMode,
		// Include label when inspect-first or manual-locked so external changes re-inject;
		// omit when auto-managed so the agent's own rex_rename calls don't spam extra systemMessages.
		sessionLabel: sessionMode === "auto-managed" ? null : inspect.sessionLabel,
		windowId: currentWin?.windowId ?? null,
		windowMode,
		windowLabel: windowMode === "auto-managed" ? null : (currentWin?.label ?? null),
		tabCount: inspect.windows.length,
		namedOtherTabs,
		blockCount: currentWin?.blockCount ?? 0,
	});
}

export function recordExternalShellRename(
	live,
	prevInspect,
	prevSessionMode,
	prevWindowMode,
	flags,
	deps = {},
) {
	const storePath = deps.storePath ?? getStorePath();
	const server = deps.server ?? getCurrentServer();
	const now = deps.now ?? (() => Date.now());

	if (flags.checkSession && live.sessionLabel && live.sessionLabel !== prevInspect?.sessionLabel) {
		const store = loadStore(storePath);
		if (prevSessionMode === "manual-locked" || store[live.sessionId]?.locked) {
			store[live.sessionId] = {
				...store[live.sessionId],
				kind: "session",
				locked: true,
				server,
				updatedAt: now(),
			};
		} else {
			store[live.sessionId] = {
				kind: "session",
				autoLabel: live.sessionLabel,
				locked: false,
				server,
				updatedAt: now(),
			};
		}
		saveStore(store, storePath);
	}

	if (
		flags.checkWindow &&
		live.currentWindow &&
		live.currentWindow.label &&
		live.currentWindow.label !== prevInspect?.currentWindow?.label
	) {
		const win = live.currentWindow;
		const store = loadStore(storePath);
		if (prevWindowMode === "manual-locked" || store[win.windowId]?.locked) {
			store[win.windowId] = {
				...store[win.windowId],
				kind: "window",
				sessionId: live.sessionId,
				locked: true,
				server,
				updatedAt: now(),
			};
		} else {
			store[win.windowId] = {
				kind: "window",
				sessionId: live.sessionId,
				autoLabel: win.label,
				locked: false,
				server,
				updatedAt: now(),
			};
		}
		saveStore(store, storePath);
	}
}

const REX_GLOBAL_FLAGS =
	"(?:\\s+(?:(?:-[SCs]|--(?:server|client|session|timeout|color))(?:=\\S+|\\s+\\S+)|-v+|--verbose|--autostart(?:=\\S+)?))*";
const SESSION_CREATE_RE = new RegExp(`\\brex${REX_GLOBAL_FLAGS}\\s+(?:session\\s+)?new(?=\\s|$)`);
const WINDOW_CREATE_RE = new RegExp(`\\brex${REX_GLOBAL_FLAGS}\\s+window\\s+new(?=\\s|$)`);

export function detectRexCreateCommand(commandText) {
	if (typeof commandText !== "string" || !commandText) {
		return { sessionCreated: false, windowCreated: false };
	}
	return {
		sessionCreated: SESSION_CREATE_RE.test(commandText),
		windowCreated: WINDOW_CREATE_RE.test(commandText),
	};
}

export function extractTargetSessionFromCommand(commandText) {
	if (typeof commandText !== "string" || !commandText) return null;
	const match = commandText.match(
		/(?:^|\s)(?:-s|--session)(?:=|\s+)['"]?(session:[a-zA-Z0-9-]+)['"]?/,
	);
	return match ? match[1] : null;
}

export function extractCreatedIdsFromOutput(text) {
	const sessionIds = new Set();
	const windowIds = new Set();
	if (typeof text !== "string" || !text) return { sessionIds: [], windowIds: [] };

	for (const match of text.matchAll(/\bsession:[0-9a-f-]{8,}\b/gi)) {
		sessionIds.add(match[0]);
	}
	for (const match of text.matchAll(/\bwindow:[0-9a-f-]{8,}\b/gi)) {
		windowIds.add(match[0]);
	}

	return {
		sessionIds: [...sessionIds],
		windowIds: [...windowIds],
	};
}

export async function registerAutoManagedCreatedTargets(params = {}, deps = {}) {
	const storePath = deps.storePath ?? getStorePath();
	const server = deps.server ?? getCurrentServer();
	const now = deps.now ?? (() => Date.now());
	const execRex = deps.execRex ?? runRex;
	const inspectSession = deps.inspectSession ?? ((sid) => inspectRexSession(sid, execRex));

	const store = loadStore(storePath);
	const registeredSessionIds = [];
	const registeredWindowIds = [];
	let dirty = false;

	const uniqueSessionIds = new Set(params.createdSessionIds ?? []);
	for (const sid of uniqueSessionIds) {
		if (!sid) continue;
		const inspected = await inspectSession(sid);
		if (!inspected) continue;

		if (
			!store[sid] &&
			inspected.sessionLabel &&
			!isBuiltinPlaceholder(inspected.sessionLabel)
		) {
			store[sid] = {
				kind: "session",
				autoLabel: inspected.sessionLabel,
				locked: false,
				server,
				updatedAt: now(),
			};
			registeredSessionIds.push(sid);
			dirty = true;
		}

		for (const win of inspected.windows) {
			if (!win.windowId || store[win.windowId]) continue;
			if (!win.label || isBuiltinWindowPlaceholder(win.label)) continue;
			store[win.windowId] = {
				kind: "window",
				sessionId: sid,
				autoLabel: win.label,
				locked: false,
				server,
				updatedAt: now(),
			};
			registeredWindowIds.push(win.windowId);
			dirty = true;
		}
	}

	for (const win of params.createdWindows ?? []) {
		if (!win.windowId || !win.sessionId || store[win.windowId]) continue;
		if (!win.label || isBuiltinWindowPlaceholder(win.label)) continue;
		store[win.windowId] = {
			kind: "window",
			sessionId: win.sessionId,
			autoLabel: win.label,
			locked: false,
			server,
			updatedAt: now(),
		};
		registeredWindowIds.push(win.windowId);
		dirty = true;
	}

	if (dirty) {
		saveStore(store, storePath);
	}

	return { registeredSessionIds, registeredWindowIds };
}
