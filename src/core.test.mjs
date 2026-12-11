import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	buildCompletedNamingInstructions,
	buildNamingDeltaInstructions,
	buildNamingInstructions,
	computeLayoutSignature,
	computeStateSignature,
	describePane,
	detectRexCreateCommand,
	enrichInspectWithBlockInfo,
	extractCreatedIdsFromOutput,
	extractProjectName,
	isBuiltinPlaceholder,
	isRexRandomSessionLabel,
	isShortGreeting,
	loadStore,
	needsRexAutoNaming,
	normalizeTerminalTitle,
	parseSessionInspect,
	performLockToggle,
	performProtectedRename,
	probePane,
	pruneStoreEntries,
	readExistingConversationTitle,
	registerAutoManagedCreatedTargets,
	resolveTargetOwnership,
	saveStore,
	shouldMarkNamingDone,
	summarizeSessionTabs,
} from "./core.mjs";
import { CONV_SNAPSHOT_MAX_AGE_MS, getConvSnapshotPath, handleHookEvent, pruneConvSnapshots } from "./hooks.mjs";
import { handleRpcRequest } from "./mcp-server.mjs";
import { renameConversation } from "./rename-conversation.mjs";

const tempDirs = [];

function makeTempDir() {
	const dir = mkdtempSync(path.join(os.tmpdir(), "agy-rex-hook-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function makeInspect(overrides = {}) {
	const currentWindow = overrides.currentWindow ?? {
		windowId: "window:w1",
		label: "Window 264dc4ae",
		blockIds: ["block:b1"],
		blockCount: 1,
	};
	const windows = overrides.windows ?? [currentWindow];
	return {
		sessionId: overrides.sessionId ?? "session:s1",
		sessionLabel: overrides.sessionLabel ?? "floral-ember",
		windows,
		currentWindow,
	};
}

describe("parseSessionInspect", () => {
	it("extracts session, windows, and matches current window by blockId", () => {
		const raw = JSON.stringify({
			session_id: "session:s1",
			label: "my-session",
			active_window_id: "window:w1",
			windows: [
				{
					window_id: "window:w1",
					label: "Tab 1",
					layers: [{ blocks: [{ block_id: "block:b1" }] }],
				},
				{
					window_id: "window:w2",
					label: "PR44363检视",
					layers: [{ blocks: [{ block_id: "block:b2" }, { block_id: "block:b3" }] }],
				},
			],
		});
		const parsed = parseSessionInspect(raw, "block:b3");
		assert.equal(parsed.sessionId, "session:s1");
		assert.equal(parsed.sessionLabel, "my-session");
		assert.equal(parsed.windows.length, 2);
		assert.equal(parsed.currentWindow.windowId, "window:w2");
		assert.equal(parsed.currentWindow.blockCount, 2);
		assert.deepEqual(parsed.currentWindow.blocks, [
			{ blockId: "block:b2", label: "" },
			{ blockId: "block:b3", label: "" },
		]);
	});

	it("collects block labels", () => {
		const raw = JSON.stringify({
			session_id: "session:s1",
			label: "x",
			windows: [
				{
					window_id: "window:w1",
					label: "Tab 1",
					layers: [{ blocks: [{ block_id: "block:b1", label: " shell " }] }],
				},
			],
		});
		const parsed = parseSessionInspect(raw, "block:b1");
		assert.deepEqual(parsed.windows[0].blocks, [{ blockId: "block:b1", label: "shell" }]);
	});
});

function makeFakeRex(table, calls = []) {
	return async (args) => {
		calls.push(args);
		const [, , , blockId, method] = args;
		const entry = table[blockId]?.[method];
		return entry === undefined ? null : JSON.stringify(entry);
	};
}

describe("pane layout context", () => {
	it("normalizeTerminalTitle strips spinner/status prefixes and truncates", () => {
		assert.equal(normalizeTerminalTitle("\u280b  Fix `login` bug"), "Fix 'login' bug");
		assert.equal(normalizeTerminalTitle("\u2733 Claude Code"), "Claude Code");
		assert.equal(normalizeTerminalTitle(""), "");
		assert.equal(normalizeTerminalTitle(undefined), "");
		const long = normalizeTerminalTitle("a".repeat(200));
		assert.equal(Array.from(long).length, 81);
		assert.ok(long.endsWith("\u2026"));
	});

	it("probePane prefers title, falls back to foreground process", async () => {
		const fake = makeFakeRex({
			"block:t": { title: { title: "\u03c0 - Clash TUN" } },
			"block:z": {
				title: { title: "" },
				process: { foreground: { name: "zsh", argv0: "-zsh", cwd: "/Users/x/Codes" } },
			},
			"block:n": {
				title: { title: "" },
				process: { foreground: { name: "node", argv0: "pi", cwd: "/Users/x/proj" } },
			},
		});
		assert.deepEqual(await probePane("block:t", fake), { probed: true, title: "\u03c0 - Clash TUN" });
		assert.deepEqual(await probePane("block:z", fake), {
			probed: true,
			program: "zsh",
			cwd: "Codes",
			isShell: true,
		});
		assert.deepEqual(await probePane("block:n", fake), {
			probed: true,
			program: "pi",
			cwd: "proj",
			isShell: false,
		});
		assert.deepEqual(await probePane("block:missing", fake), { probed: false });
	});

	it("enrichInspectWithBlockInfo skips the current block and honors maxProbes", async () => {
		const calls = [];
		const fake = makeFakeRex(
			{
				"block:b2": { title: { title: "other task" } },
				"block:b3": { title: { title: "third" } },
			},
			calls,
		);
		const inspect = makeInspect({
			windows: [
				{
					windowId: "window:w1",
					label: "Window 1",
					blockIds: ["block:b1", "block:b2", "block:b3"],
					blocks: [
						{ blockId: "block:b1", label: "shell" },
						{ blockId: "block:b2", label: "shell" },
						{ blockId: "block:b3", label: "shell" },
					],
					blockCount: 3,
				},
			],
		});
		const enriched = await enrichInspectWithBlockInfo(inspect, fake, {
			maxProbes: 1,
			currentBlockId: "block:b1",
		});
		assert.equal(calls.some((a) => a.includes("block:b1")), false);
		const blocks = enriched.windows[0].blocks;
		assert.equal(blocks[0].isSelf, true);
		assert.equal(blocks[1].info.title, "other task");
		assert.equal(blocks[2].skipped, true);
		assert.equal(enriched.currentWindow.windowId, "window:w1");
		// input not mutated
		assert.equal(inspect.windows[0].blocks[1].info, undefined);
	});

	it("describePane formats each case", () => {
		assert.equal(describePane({ blockId: "b", label: "", isSelf: true }), "this conversation (you)");
		assert.equal(
			describePane({ blockId: "b", label: "shell", info: { title: "hi" } }),
			'"hi"',
		);
		assert.equal(
			describePane({
				blockId: "b",
				label: "",
				info: { program: "zsh", cwd: "Codes", isShell: true },
			}),
			"idle shell (zsh, in Codes)",
		);
		assert.equal(
			describePane({ blockId: "b", label: "", info: { program: "vim", cwd: "src", isShell: false } }),
			"vim (in src)",
		);
		assert.equal(describePane({ blockId: "b", label: "", skipped: true }), "(not inspected)");
		assert.equal(describePane({ blockId: "b", label: "" }), "(no info)");
		assert.equal(
			describePane({ blockId: "b", label: "logs", info: { title: "tail" } }),
			'`logs` \u2014 "tail"',
		);
	});

	it("buildNamingInstructions renders the session layout", async () => {
		const fake = makeFakeRex({
			"block:b2": { title: { title: "\u03c0 - Clash TUN \u6a21\u5f0f\u4e0b rex \u65e0\u6cd5\u767b\u5f55 Tailscale - Codes" } },
			"block:b3": {
				title: { title: "" },
				process: { foreground: { name: "zsh", argv0: "-zsh", cwd: "/Users/x/Codes" } },
			},
		});
		const inspect = makeInspect({
			windows: [
				{
					windowId: "window:w1",
					label: "agy\u81ea\u52a8\u5316\u529f\u80fd",
					blockIds: ["block:b1"],
					blocks: [{ blockId: "block:b1", label: "shell" }],
					blockCount: 1,
				},
				{
					windowId: "window:w2",
					label: "Window b355c147",
					blockIds: ["block:b2"],
					blocks: [{ blockId: "block:b2", label: "shell" }],
					blockCount: 1,
				},
				{
					windowId: "window:w3",
					label: "Window 497b1c3e",
					blockIds: ["block:b3"],
					blocks: [{ blockId: "block:b3", label: "shell" }],
					blockCount: 1,
				},
			],
		});
		inspect.currentWindow = inspect.windows[0];
		const enriched = await enrichInspectWithBlockInfo(inspect, fake, { currentBlockId: "block:b1" });
		const text = buildNamingInstructions(enriched, "auto-managed", "auto-managed");
		assert.match(text, /3 tabs/);
		assert.match(text, /1 pane\)/);
		assert.match(text, /Session layout in left-to-right tab order/);
		assert.match(text, /Tab 1 `agy\u81ea\u52a8\u5316\u529f\u80fd` \(current tab\):\n {2}- this conversation \(you\)/);
		assert.match(text, /Tab 2 `Window b355c147` \(default name\):\n {2}- "\u03c0 - Clash TUN/);
		assert.match(text, /idle shell \(zsh, in Codes\)/);
		assert.match(text, /call `rex_rename` with `sessionLabel`/);
		assert.match(text, /do NOT pass `windowLabel` automatically/);
		assert.match(text, /4-level priority/);
		assert.match(text, /anchor the LEFTMOST 2 working tabs/);
		assert.match(text, /WITHOUT any count number/);
		assert.doesNotMatch(text, /Current tab is untracked/);
		assert.doesNotMatch(text, /Other named tabs/);

		const single = buildNamingInstructions(makeInspect(), "auto-managed", "auto-managed");
		assert.match(single, /1 tab[;)]/);
		assert.match(single, /1 pane\)/);

		const locked = buildNamingInstructions(enriched, "manual-locked", "manual-locked");
		assert.doesNotMatch(locked, /Session layout/);
	});

	it("layout signature ignores the current tab label but tracks pane info", () => {
		const base = makeInspect();
		const a = computeLayoutSignature(base);
		const b = computeLayoutSignature(
			makeInspect({
				currentWindow: { ...base.currentWindow, label: "renamed" },
			}),
		);
		assert.equal(a, b);
	});
});

describe("ownership state machine & protected rename", () => {
	it("auto-locks when an auto-managed label is externally changed", () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		saveStore(
			{
				"session:s1": {
					kind: "session",
					autoLabel: "排查PDF乱码",
					locked: false,
					server: "local",
					updatedAt: Date.now(),
				},
			},
			storePath,
		);

		assert.equal(
			resolveTargetOwnership(
				{ id: "session:s1", label: "排查PDF乱码", kind: "session" },
				storePath,
				"local",
			),
			"auto-managed",
		);
		assert.equal(
			resolveTargetOwnership(
				{ id: "session:s1", label: "手动固定名", kind: "session" },
				storePath,
				"local",
			),
			"manual-locked",
		);
		assert.equal(loadStore(storePath)["session:s1"].locked, true);
	});

	it("blocks auto-rename on locked targets but allows userRequested natural-language rename", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		saveStore(
			{
				"session:s1": {
					kind: "session",
					locked: true,
					server: "local",
					updatedAt: Date.now(),
				},
			},
			storePath,
		);

		const calls = [];
		const deps = {
			storePath,
			server: "local",
			inspect: async () => makeInspect({ sessionLabel: "固定项目" }),
			execRex: async (args) => {
				calls.push(args);
				return "";
			},
		};

		// Auto rename should skip locked session but still rename unlocked tab
		const autoRes = await performProtectedRename(
			{ sessionLabel: "新会话名", windowLabel: "PR44363检视" },
			deps,
		);
		assert.equal(autoRes.ok, true);
		assert.equal(autoRes.sessionSkippedLocked, true);
		assert.equal(autoRes.windowRenamed, true);
		assert.deepEqual(calls, [["window", "rename", "window:w1", "PR44363检视"]]);

		// Explicit userRequested rename should succeed and remain locked
		const userRes = await performProtectedRename(
			{ sessionLabel: "支付重构", userRequested: true },
			deps,
		);
		assert.equal(userRes.ok, true);
		assert.equal(userRes.sessionRenamed, true);
		assert.deepEqual(calls[1], ["session", "rename", "session:s1", "支付重构"]);
		assert.equal(loadStore(storePath)["session:s1"].locked, true);
	});

	it("locks userRequested rename on an auto-managed target and allows unlocking via performLockToggle", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		let liveLabel = "自动名";

		const deps = {
			storePath,
			server: "local",
			inspect: async () => makeInspect({ sessionLabel: liveLabel }),
			execRex: async (args) => {
				if (args[0] === "session" && args[1] === "rename") liveLabel = args[3];
				return "";
			},
		};

		await performProtectedRename({ sessionLabel: "用户指定名", userRequested: true }, deps);
		assert.equal(loadStore(storePath)["session:s1"].locked, true);

		await performLockToggle({ scope: "session", locked: false }, deps);
		assert.equal(loadStore(storePath)["session:s1"].locked, false);
		assert.equal(loadStore(storePath)["session:s1"].autoLabel, "用户指定名");
	});
});

describe("MCP server RPC", () => {
	it("returns empty tools list outside Rex and 3 tools inside Rex", async () => {
		const outRes = await handleRpcRequest(
			{ jsonrpc: "2.0", id: 1, method: "tools/list" },
			{ isInRex: () => false },
		);
		assert.deepEqual(outRes.result.tools, []);

		const inRes = await handleRpcRequest(
			{ jsonrpc: "2.0", id: 2, method: "tools/list" },
			{ isInRex: () => true },
		);
		assert.deepEqual(
			inRes.result.tools.map((t) => t.name),
			["rex_rename", "rex_status", "rex_lock"],
		);
	});

	it("executes rex_status and rex_rename via tools/call", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			inspect: async () => makeInspect({ sessionLabel: "floral-ember" }),
			execRex: async () => "",
		};

		const statusRes = await handleRpcRequest(
			{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "rex_status", arguments: {} } },
			deps,
		);
		assert.match(statusRes.result.content[0].text, /floral-ember/);

		const renameRes = await handleRpcRequest(
			{
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: {
					name: "rex_rename",
					arguments: { sessionLabel: "排查构建", windowLabel: "日志检查" },
				},
			},
			deps,
		);
		assert.equal(renameRes.result.isError, false);
		assert.match(renameRes.result.content[0].text, /排查构建/);
		assert.match(renameRes.result.content[0].text, /日志检查/);
	});
});

describe("Antigravity lifecycle hooks", () => {
	it("injects on SessionStart, skips unchanged PreInvocation, and injects delta on state change", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		let currentInspect = makeInspect({ sessionLabel: "Onboarding" });

		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			getBaseContext: async () => "You're running in a Rex terminal.",
			inspect: async () => currentInspect,
			pruneClosedEntries: async () => 0,
		};

		const startOut = await handleHookEvent(
			{ hookEventName: "SessionStart", conversationId: "conv-1" },
			deps,
		);
		assert.equal(startOut.injectSteps.length, 1);
		assert.match(startOut.injectSteps[0].systemMessage.systemMessage, /Rex Session & Tab Naming Policy/);

		// Unchanged state on PreInvocation -> empty output (preserves Prompt Cache)
		const pre1 = await handleHookEvent(
			{ hookEventName: "PreInvocation", conversationId: "conv-1" },
			deps,
		);
		assert.deepEqual(pre1, {});

		// New sibling tab opens -> signature changes -> delta injected
		currentInspect = makeInspect({
			sessionLabel: "Onboarding",
			windows: [
				currentInspect.currentWindow,
				{ windowId: "window:w2", label: "PR44364检视", blockIds: ["block:b2"], blockCount: 1 },
			],
		});
		const pre2 = await handleHookEvent(
			{ hookEventName: "PreInvocation", conversationId: "conv-1" },
			deps,
		);
		assert.equal(pre2.injectSteps.length, 1);
		assert.match(pre2.injectSteps[0].systemMessage.systemMessage, /PR44364检视/);
	});

	it("PreToolUse denies shell rename on locked session and allows unrelated commands", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		saveStore(
			{
				"session:s1": { kind: "session", locked: true, server: "local", updatedAt: Date.now() },
			},
			storePath,
		);
		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			inspect: async () => makeInspect({ sessionLabel: "锁定项目" }),
		};

		const unrelated = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				toolCall: { name: "run_command", args: { CommandLine: "git status" } },
			},
			deps,
		);
		assert.equal(unrelated.decision, "allow");

		const blocked = await handleHookEvent(
			{
				hookEventName: "PreToolUse",
				toolCall: { name: "run_command", args: { CommandLine: "rex session rename 覆盖" } },
			},
			deps,
		);
		assert.equal(blocked.decision, "deny");
		assert.match(blocked.reason, /user-locked/);
	});

	it("PostToolUse auto-registers newly created sessions and tabs from rex new / rex window new", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		const curSid = "session:01a2536f-feba-702a-813c-d45eb9541473";
		const curWid = "window:01a25370-55d7-7d13-b080-de8236b4bb90";
		const newSid = "session:01a253a0-5d4c-7e4c-b9ca-5a127788f063";
		const newSessionWid = "window:01a253a0-5d58-73bd-8fcd-a6c20144e7f9";
		const newSiblingWid = "window:01a253a0-9999-73bd-8fcd-a6c20144e7f9";

		let liveSessionIds = new Set([curSid]);
		let currentInspect = makeInspect({
			sessionId: curSid,
			sessionLabel: "PR检视意见",
			currentWindow: { windowId: curWid, label: "PR44364检视", blockIds: ["block:b1"], blockCount: 1 },
		});

		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			getBaseContext: async () => "You're running in a Rex terminal.",
			inspect: async () => currentInspect,
			listLiveSessionIds: async () => new Set(liveSessionIds),
			inspectSession: async (sid) => {
				if (sid === newSid) {
					return {
						sessionId: newSid,
						sessionLabel: "文档中文化",
						windows: [
							{ windowId: newSessionWid, label: "文档中文化", blockIds: ["block:b2"], blockCount: 1 },
						],
						currentWindow: null,
					};
				}
				return null;
			},
			pruneClosedEntries: async () => 0,
		};

		// Seed turn snapshot via PreInvocation
		await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "conv-create" }, deps);

		// 1) Agent runs `rex new` (even without stdout JSON, diff against liveSessionIds detects newSid)
		liveSessionIds = new Set([curSid, newSid]);
		await handleHookEvent(
			{
				hookEventName: "PostToolUse",
				conversationId: "conv-create",
				toolCall: {
					name: "run_command",
					args: { CommandLine: "rex new '文档中文化' --window '文档中文化' -- pi" },
				},
			},
			deps,
		);

		const storeAfterNew = loadStore(storePath);
		assert.equal(storeAfterNew[newSid]?.autoLabel, "文档中文化");
		assert.equal(storeAfterNew[newSid]?.locked, false);
		assert.equal(storeAfterNew[newSessionWid]?.autoLabel, "文档中文化");
		assert.equal(storeAfterNew[newSessionWid]?.sessionId, newSid);
		assert.equal(storeAfterNew[newSessionWid]?.locked, false);
		assert.equal(
			resolveTargetOwnership({ id: newSid, label: "文档中文化", kind: "session" }, storePath, "local"),
			"auto-managed",
		);

		// 2) Agent runs `rex window new '日志监控'` in current session
		currentInspect = makeInspect({
			sessionId: curSid,
			sessionLabel: "PR检视意见",
			currentWindow: currentInspect.currentWindow,
			windows: [
				currentInspect.currentWindow,
				{ windowId: newSiblingWid, label: "日志监控", blockIds: ["block:b3"], blockCount: 1 },
			],
		});
		await handleHookEvent(
			{
				hookEventName: "PostToolUse",
				conversationId: "conv-create",
				toolCall: {
					name: "run_command",
					args: { CommandLine: "rex window new '日志监控' --json" },
				},
			},
			deps,
		);

		const storeAfterWin = loadStore(storePath);
		assert.equal(storeAfterWin[newSiblingWid]?.autoLabel, "日志监控");
		assert.equal(storeAfterWin[newSiblingWid]?.sessionId, curSid);
		assert.equal(storeAfterWin[newSiblingWid]?.locked, false);

		// 3) Unrelated commands containing "new" must not trigger false matches
		assert.deepEqual(detectRexCreateCommand("rex send 'create a new file'"), {
			sessionCreated: false,
			windowCreated: false,
		});
		assert.deepEqual(
			extractCreatedIdsFromOutput(`{"session_id":"${newSid}","window_id":"${newSessionWid}"}`),
			{ sessionIds: [newSid], windowIds: [newSessionWid] },
		);

		// 4) Pre-existing locked entry is never overwritten
		saveStore(
			{
				...storeAfterWin,
				[newSid]: { kind: "session", locked: true, server: "local", updatedAt: Date.now() },
			},
			storePath,
		);
		await registerAutoManagedCreatedTargets(
			{ createdSessionIds: [newSid] },
			{ storePath, server: "local", inspectSession: deps.inspectSession },
		);
		assert.equal(loadStore(storePath)[newSid]?.locked, true);
	});
});

describe("pruneStoreEntries & instructions", () => {
	it("prunes closed sessions/windows on current server while preserving other servers", () => {
		const now = Date.now();
		const store = {
			"session:s1": { kind: "session", autoLabel: "active", server: "local", updatedAt: now },
			"session:closed": { kind: "session", autoLabel: "old", server: "local", updatedAt: now },
			"window:w1": { kind: "window", sessionId: "session:s1", autoLabel: "t1", server: "local", updatedAt: now },
			"window:closed": { kind: "window", sessionId: "session:s1", autoLabel: "t2", server: "local", updatedAt: now },
			"session:remote": { kind: "session", autoLabel: "rem", server: "ssh://box", updatedAt: now },
		};
		const { next, removed } = pruneStoreEntries(
			store,
			new Set(["session:s1"]),
			"session:s1",
			"local",
			now,
			new Set(["window:w1"]),
		);
		assert.equal(removed, 2);
		assert.ok(next["session:s1"]);
		assert.ok(next["window:w1"]);
		assert.ok(next["session:remote"]);
		assert.equal(next["session:closed"], undefined);
		assert.equal(next["window:closed"], undefined);
	});

	it("omits auto-managed labels from signature so agent self-renames don't trigger extra PreInvocation injections", () => {
		const sig1 = computeStateSignature(
			makeInspect({ sessionLabel: "PR44363检视" }),
			"auto-managed",
			"auto-managed",
		);
		const sig2 = computeStateSignature(
			makeInspect({ sessionLabel: "PR检视意见" }),
			"auto-managed",
			"auto-managed",
		);
		assert.equal(sig1, sig2);

		const text = buildNamingInstructions(
			makeInspect({ sessionLabel: "PR44363检视" }),
			"auto-managed",
			"auto-managed",
		);
		assert.match(text, /rex_rename/);
		assert.match(text, /`PR检视`/);
		assert.doesNotMatch(text, /4-10 characters/);
		assert.doesNotMatch(text, /PR检视意见/);
	});
});

describe("layout-aware PreInvocation", () => {
	it("re-injects only when the enriched pane layout changes", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		const inspect = makeInspect({ sessionLabel: "Onboarding" });
		let paneTitle = "task A";
		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			getBaseContext: async () => "ctx",
			inspect: async () => inspect,
			pruneClosedEntries: async () => 0,
			enrichInspect: async (i) => ({
				...i,
				windows: i.windows.map((w) => ({
					...w,
					blocks: [{ blockId: "block:b9", label: "shell", info: { title: paneTitle } }],
				})),
				currentWindow: i.currentWindow,
			}),
		};

		const start = await handleHookEvent({ hookEventName: "SessionStart", conversationId: "c-l" }, deps);
		assert.match(start.injectSteps[0].systemMessage.systemMessage, /task A/);

		const same = await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "c-l" }, deps);
		assert.deepEqual(same, {});

		paneTitle = "task B";
		const changed = await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "c-l" }, deps);
		assert.equal(changed.injectSteps.length, 1);
		const deltaMsg = changed.injectSteps[0].systemMessage.systemMessage;
		assert.match(deltaMsg, /## Rex Layout Update/);
		assert.match(deltaMsg, /task B/);
		assert.doesNotMatch(deltaMsg, /4-level priority/);
		assert.doesNotMatch(deltaMsg, /Always prefer calling the `rex_rename`/);
	});

	it("emits compact mode/pane delta on mid-turn transitions and full policy only once on unlock", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		saveStore(
			{ "session:s1": { kind: "session", locked: true, server: "local", updatedAt: Date.now() } },
			storePath,
		);
		let currentInspect = makeInspect({ sessionLabel: "锁定项目" });
		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			getBaseContext: async () => "ctx",
			inspect: async () => currentInspect,
			pruneClosedEntries: async () => 0,
			renameScript: "/tmp/rename-conversation.mjs",
			readConversationTitle: async () => null,
		};

		// SessionStart with locked 1-pane tab only injects short conv-title notice (fullPolicyInjected = false)
		const start = await handleHookEvent({ hookEventName: "SessionStart", conversationId: "c-delta" }, deps);
		assert.doesNotMatch(start.injectSteps[0].systemMessage.systemMessage, /4-level priority/);

		// Unlock session -> now needs full Rex policy -> injects full policy once
		saveStore(
			{ "session:s1": { kind: "session", autoLabel: "锁定项目", locked: false, server: "local", updatedAt: Date.now() } },
			storePath,
		);
		const afterUnlock = await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "c-delta" }, deps);
		assert.match(afterUnlock.injectSteps[0].systemMessage.systemMessage, /4-level priority/);

		// Split current tab to 2 panes -> injects compact delta with 1-line multi-pane notice, not full policy
		const splitWin = {
			windowId: "window:w1",
			label: "Window 1111",
			blockIds: ["block:b1", "block:b2"],
			blockCount: 2,
		};
		currentInspect = makeInspect({
			sessionLabel: "锁定项目",
			windows: [splitWin],
			currentWindow: splitWin,
		});
		const afterSplit = await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "c-delta" }, deps);
		const splitMsg = afterSplit.injectSteps[0].systemMessage.systemMessage;
		assert.match(splitMsg, /## Rex Layout Update/);
		assert.match(splitMsg, /2 panes/);
		assert.match(splitMsg, /now has multiple panes/);
		assert.doesNotMatch(splitMsg, /4-level priority/);

		// Direct unit check on buildNamingDeltaInstructions lock transition
		const lockDelta = buildNamingDeltaInstructions(currentInspect, "manual-locked", "auto-managed", {
			prevSessionMode: "auto-managed",
			prevWindowMode: "auto-managed",
			prevBlockCount: 2,
		});
		assert.match(lockDelta, /Session is now user-locked/);
		assert.doesNotMatch(lockDelta, /4-level priority/);
	});
});

describe("one-time naming & conversation title", () => {
	it("normalizeTerminalTitle strips notification and warning prefixes", () => {
		assert.equal(normalizeTerminalTitle("🔔 ✦ Agy Title"), "✦ Agy Title");
		assert.equal(normalizeTerminalTitle("⚠️ ✦ Error Title"), "✦ Error Title");
		assert.equal(normalizeTerminalTitle("⚠ ✦ Warn"), "✦ Warn");
	});

	it("isShortGreeting classifies greetings vs substantive tasks", () => {
		assert.equal(isShortGreeting(""), true);
		assert.equal(isShortGreeting("你好"), true);
		assert.equal(isShortGreeting("hi!"), true);
		assert.equal(isShortGreeting("Hello。"), true);
		assert.equal(isShortGreeting("你好，帮我看下 PR"), false);
		assert.equal(isShortGreeting("fix login bug"), false);
	});

	it("readExistingConversationTitle parses UTF-8 and escaped quotes", () => {
		const dir = makeTempDir();
		const annDir = path.join(dir, "annotations");
		mkdirSync(annDir, { recursive: true });
		writeFileSync(
			path.join(annDir, "conv-1.pbtxt"),
			'title:"台式机 \\"AI\\" 电费计算"  plan_execute:true\n',
			"utf8",
		);
		assert.equal(readExistingConversationTitle("conv-1", dir), '台式机 "AI" 电费计算');
		assert.equal(readExistingConversationTitle("missing", dir), null);
		assert.equal(readExistingConversationTitle("", dir), null);
	});

	it("shouldMarkNamingDone handles greeting retry, locks, and completion", () => {
		assert.equal(
			shouldMarkNamingDone({
				sessionMode: "auto-managed",
				windowMode: "auto-managed",
				sessionLabel: "Onboarding",
				windowLabel: "Window 1234",
				rexRenamed: false,
				convTitleRenamed: false,
				lastUserInput: "你好",
				namingPromptTurns: 1,
			}),
			false,
		);
		assert.equal(
			shouldMarkNamingDone({
				sessionMode: "auto-managed",
				windowMode: "auto-managed",
				sessionLabel: "Onboarding",
				windowLabel: "Window 1234",
				rexRenamed: false,
				convTitleRenamed: false,
				lastUserInput: "你好",
				namingPromptTurns: 2,
			}),
			true,
		);
		assert.equal(
			shouldMarkNamingDone({
				sessionMode: "auto-managed",
				windowMode: "auto-managed",
				sessionLabel: "Onboarding",
				windowLabel: "Window 1234",
				rexRenamed: true,
				convTitleRenamed: false,
				lastUserInput: "你好",
				namingPromptTurns: 1,
			}),
			true,
		);
		assert.equal(
			shouldMarkNamingDone({
				sessionMode: "manual-locked",
				windowMode: "manual-locked",
				sessionLabel: "Custom",
				windowLabel: "Tab",
				rexRenamed: false,
				convTitleRenamed: false,
				needsConvTitle: false,
				lastUserInput: "hi",
				namingPromptTurns: 1,
			}),
			true,
		);
		assert.equal(
			shouldMarkNamingDone({
				sessionMode: "auto-managed",
				windowMode: "auto-managed",
				sessionLabel: "drifting-meadow",
				windowLabel: "Window 1234",
				windowBlockCount: 1,
				rexRenamed: false,
				convTitleRenamed: false,
				lastUserInput: "帮我清理 Ghostty 残留",
				namingPromptTurns: 1,
			}),
			false,
		);
		assert.equal(
			shouldMarkNamingDone({
				sessionMode: "auto-managed",
				windowMode: "auto-managed",
				sessionLabel: "drifting-meadow",
				windowLabel: "Window 1234",
				windowBlockCount: 1,
				rexRenamed: false,
				convTitleRenamed: false,
				lastUserInput: "继续",
				namingPromptTurns: 2,
			}),
			true,
		);
		assert.match(buildCompletedNamingInstructions(), /Automatic naming for this conversation is complete/);
	});

	it("recognizes Rex server random session labels as built-in placeholders", () => {
		assert.equal(isRexRandomSessionLabel("drifting-meadow"), true);
		assert.equal(isRexRandomSessionLabel("floral-ember"), true);
		assert.equal(isRexRandomSessionLabel("quiet-meadow"), true);
		assert.equal(isRexRandomSessionLabel("drifting-meadow-2"), true);
		assert.equal(isRexRandomSessionLabel("amber-atoll"), true);
		assert.equal(isRexRandomSessionLabel("wispy-vale"), true);
		assert.equal(isRexRandomSessionLabel("sglang-forge"), false);
		assert.equal(isRexRandomSessionLabel("pr-review"), false);
		assert.equal(isRexRandomSessionLabel("fix-login"), false);

		assert.equal(isBuiltinPlaceholder("drifting-meadow"), true);
		assert.equal(isBuiltinPlaceholder("sglang-forge"), false);

		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		assert.equal(
			resolveTargetOwnership({ id: "session:s1", label: "drifting-meadow", kind: "session" }, storePath, "local"),
			"auto-managed",
		);
		assert.equal(
			resolveTargetOwnership({ id: "session:s2", label: "sglang-forge", kind: "session" }, storePath, "local"),
			"inspect-first",
		);
	});

	it("renameConversation calls UpdateConversation and handles errors", async () => {
		let captured = null;
		const okRes = await renameConversation("  `agy命名与标题` ", {
			env: {
				ANTIGRAVITY_LS_ADDRESS: "localhost:5555",
				ANTIGRAVITY_CSRF_TOKEN: "secret-tok",
				ANTIGRAVITY_CONVERSATION_ID: "conv-abc",
			},
			fetch: async (url, init) => {
				captured = { url, init };
				return { ok: true, status: 200, text: async () => "{}" };
			},
		});
		assert.equal(okRes.ok, true);
		assert.equal(okRes.title, "agy命名与标题");
		assert.equal(captured.url, "http://localhost:5555/product.v1.ConversationService/UpdateConversation");
		assert.equal(captured.init.headers["x-antigravity-csrf-token"], "secret-tok");
		assert.deepEqual(JSON.parse(captured.init.body), {
			conversationId: "conv-abc",
			annotations: { title: "agy命名与标题" },
		});

		const emptyRes = await renameConversation("   ", { env: {} });
		assert.equal(emptyRes.ok, false);

		const missingEnvRes = await renameConversation("hello", { env: {} });
		assert.equal(missingEnvRes.ok, false);
		assert.match(missingEnvRes.error, /Missing Antigravity environment variables/);

		const httpErrRes = await renameConversation("hello", {
			env: {
				ANTIGRAVITY_LS_ADDRESS: "localhost:5555",
				ANTIGRAVITY_CSRF_TOKEN: "secret-tok",
				ANTIGRAVITY_CONVERSATION_ID: "conv-abc",
			},
			fetch: async () => ({ ok: false, status: 500, text: async () => "boom" }),
		});
		assert.equal(httpErrRes.ok, false);
		assert.match(httpErrRes.error, /HTTP 500/);
	});

	it("hooks inject one-time naming once, then skip enrich and injection after rex_rename + Stop", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		let currentInspect = makeInspect({ sessionLabel: "Onboarding" });
		let enrichCalls = 0;

		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			getBaseContext: async () => "ctx",
			inspect: async () => currentInspect,
			pruneClosedEntries: async () => 0,
			readConvTitle: () => null,
			renameConversationScript: "/plugin/src/rename-conversation.mjs",
			enrichInspect: async (i) => {
				enrichCalls += 1;
				return i;
			},
		};

		const start = await handleHookEvent({ hookEventName: "SessionStart", conversationId: "conv-1x" }, deps);
		const startMsg = start.injectSteps[0].systemMessage.systemMessage;
		assert.match(startMsg, /rename-conversation\.mjs/);
		assert.match(startMsg, /One-time naming/);
		assert.equal(enrichCalls, 1);

		await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "conv-1x" }, deps);
		assert.equal(enrichCalls, 2);

		await handleHookEvent(
			{
				hookEventName: "PostToolUse",
				conversationId: "conv-1x",
				toolCall: { name: "call_mcp_tool", args: { ToolName: "rex_rename" } },
			},
			deps,
		);
		await handleHookEvent(
			{ hookEventName: "Stop", conversationId: "conv-1x", lastUserInput: "修个 bug" },
			deps,
		);

		// Even when a new tab opens, PreInvocation returns {} and never calls enrichInspect again.
		currentInspect = makeInspect({
			sessionLabel: "Onboarding",
			windows: [
				currentInspect.currentWindow,
				{ windowId: "window:w2", label: "OtherTab", blockIds: ["block:b2"], blockCount: 1 },
			],
		});
		const callsBefore = enrichCalls;
		const postDone = await handleHookEvent(
			{ hookEventName: "PreInvocation", conversationId: "conv-1x" },
			deps,
		);
		assert.deepEqual(postDone, {});
		assert.equal(enrichCalls, callsBefore);
	});

	it("hooks retry after short greeting on turn 1 and complete after turn 2", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		const inspect = makeInspect({ sessionLabel: "Onboarding" });
		let enrichCalls = 0;

		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			getBaseContext: async () => "ctx",
			inspect: async () => inspect,
			pruneClosedEntries: async () => 0,
			readConvTitle: () => null,
			enrichInspect: async (i) => {
				enrichCalls += 1;
				return i;
			},
		};

		await handleHookEvent({ hookEventName: "SessionStart", conversationId: "conv-greet" }, deps);
		await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "conv-greet" }, deps);
		await handleHookEvent(
			{ hookEventName: "Stop", conversationId: "conv-greet", lastUserInput: "你好" },
			deps,
		);

		// Turn 2: namingDone should still be false, so enrichInspect runs again
		const callsBeforeT2 = enrichCalls;
		await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "conv-greet" }, deps);
		assert.equal(enrichCalls, callsBeforeT2 + 1);

		await handleHookEvent(
			{ hookEventName: "Stop", conversationId: "conv-greet", lastUserInput: "帮我检查 PR" },
			deps,
		);

		// Turn 3: namingDone is true (turns >= 2), so enrichInspect is skipped
		const callsBeforeT3 = enrichCalls;
		const t3 = await handleHookEvent(
			{ hookEventName: "PreInvocation", conversationId: "conv-greet" },
			deps,
		);
		assert.deepEqual(t3, {});
		assert.equal(enrichCalls, callsBeforeT3);
	});

	it("SessionStart omits rename-conversation.mjs when conversation title already exists", async () => {
		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			getBaseContext: async () => "ctx",
			inspect: async () => makeInspect({ sessionLabel: "Onboarding" }),
			pruneClosedEntries: async () => 0,
			readConvTitle: () => "已有中文标题",
			renameConversationScript: "/plugin/src/rename-conversation.mjs",
		};

		const start = await handleHookEvent({ hookEventName: "SessionStart", conversationId: "conv-has" }, deps);
		const msg = start.injectSteps[0].systemMessage.systemMessage;
		assert.doesNotMatch(msg, /rename-conversation\.mjs/);
		assert.match(msg, /已有中文标题/);
	});

	it("skips auto-renaming 1-pane tabs and marks namingDone immediately when session locked + 1-pane + titled", async () => {
		const singleInspect = makeInspect();
		assert.equal(needsRexAutoNaming(singleInspect, "manual-locked", "auto-managed"), false);
		assert.equal(needsRexAutoNaming(singleInspect, "auto-managed", "auto-managed"), true);

		const singleText = buildNamingInstructions(singleInspect, "auto-managed", "auto-managed");
		assert.match(singleText, /Session is auto-managed \(unlocked\)/);
		assert.match(singleText, /actively call `rex_rename` with a new `sessionLabel`/);
		assert.doesNotMatch(singleText, /Current tab is auto-managed \(unlocked\)/);
		assert.match(singleText, /this tab has only 1 pane — do NOT pass `windowLabel`/);

		const multiPaneWin = {
			windowId: "window:w1",
			label: "Window 1",
			blockIds: ["block:b1", "block:b2"],
			blockCount: 2,
		};
		const multiInspect = makeInspect({ windows: [multiPaneWin], currentWindow: multiPaneWin });
		assert.equal(needsRexAutoNaming(multiInspect, "manual-locked", "auto-managed"), true);
		const multiText = buildNamingInstructions(multiInspect, "auto-managed", "auto-managed");
		assert.match(multiText, /Session is auto-managed \(unlocked\)/);
		assert.match(multiText, /Current tab is auto-managed \(unlocked\)/);
		assert.match(multiText, /this tab has multiple panes — synthesize/);

		const sessionLockedMulti = buildNamingInstructions(multiInspect, "manual-locked", "auto-managed");
		assert.match(sessionLockedMulti, /Session is user-locked/);
		assert.doesNotMatch(sessionLockedMulti, /Session is auto-managed \(unlocked\)/);
		assert.match(sessionLockedMulti, /Current tab is auto-managed \(unlocked\)/);

		assert.equal(
			shouldMarkNamingDone({
				sessionMode: "manual-locked",
				windowMode: "auto-managed",
				sessionLabel: "Custom",
				windowLabel: "Window 1234",
				windowBlockCount: 1,
				needsConvTitle: false,
				lastUserInput: "你好",
				namingPromptTurns: 1,
			}),
			true,
		);

		const dir = makeTempDir();
		const storePath = path.join(dir, "labels.json");
		let enrichCalls = 0;
		const deps = {
			isInRex: () => true,
			storePath,
			server: "local",
			tmpDir: dir,
			getBaseContext: async () => "ctx",
			inspect: async () => makeInspect({ sessionLabel: "CustomLocked" }),
			pruneClosedEntries: async () => 0,
			readConvTitle: () => "已有标题",
			enrichInspect: async (i) => {
				enrichCalls += 1;
				return i;
			},
		};
		saveStore(
			{ "session:s1": { kind: "session", locked: true, server: "local", updatedAt: Date.now() } },
			storePath,
		);
		const start = await handleHookEvent({ hookEventName: "SessionStart", conversationId: "conv-1p-locked" }, deps);
		assert.equal(enrichCalls, 0);
		assert.match(start.injectSteps[0].systemMessage.systemMessage, /Automatic naming for this conversation is complete/);
		const pre = await handleHookEvent({ hookEventName: "PreInvocation", conversationId: "conv-1p-locked" }, deps);
		assert.deepEqual(pre, {});
		assert.equal(enrichCalls, 0);
	});

	it("prunes closed-session, closed-tab, expired, and orphaned tmp conversation snapshots on SessionStart", async () => {
		const dir = makeTempDir();
		const now = Date.now();
		const oldTime = now - CONV_SNAPSHOT_MAX_AGE_MS - 60_000;

		const writeSnap = (convId, data, mtimeMs = now) => {
			const p = getConvSnapshotPath(convId, dir);
			writeFileSync(p, `${JSON.stringify(data)}\n`, "utf8");
			const sec = mtimeMs / 1000;
			utimesSync(p, sec, sec);
			return p;
		};

		const closedSessionPath = writeSnap("conv-closed-sess", {
			server: "local",
			inspect: { sessionId: "session:dead", currentWindow: { windowId: "window:w-dead" } },
			updatedAt: now,
		});
		const legacyClosedSessionPath = writeSnap("conv-legacy-dead", {
			inspect: { sessionId: "session:dead2", currentWindow: { windowId: "window:w-dead2" } },
			updatedAt: now,
		});
		const closedTabPath = writeSnap("conv-closed-tab", {
			server: "local",
			inspect: { sessionId: "session:s1", currentWindow: { windowId: "window:w-closed" } },
			updatedAt: now,
		});
		const expiredOtherServerPath = writeSnap(
			"conv-expired-remote",
			{
				server: "ssh://other",
				inspect: { sessionId: "session:remote-old", currentWindow: { windowId: "window:w-r" } },
				updatedAt: oldTime,
			},
			oldTime,
		);
		const liveOtherSessionPath = writeSnap("conv-live-other", {
			server: "local",
			inspect: { sessionId: "session:s2", currentWindow: { windowId: "window:w2" } },
			updatedAt: now,
		});
		const liveSameSessionTabPath = writeSnap("conv-live-tab", {
			server: "local",
			inspect: { sessionId: "session:s1", currentWindow: { windowId: "window:w1" } },
			updatedAt: now,
		});
		const liveOtherServerPath = writeSnap("conv-other-server", {
			server: "ssh://other",
			inspect: { sessionId: "session:remote-live", currentWindow: { windowId: "window:w-r2" } },
			updatedAt: now,
		});
		const orphanTmpPath = path.join(dir, "agy-rex-hook-conv-orphan.json.1234.abc.tmp");
		writeFileSync(orphanTmpPath, "partial", "utf8");
		utimesSync(orphanTmpPath, (now - 2 * 60 * 60 * 1000) / 1000, (now - 2 * 60 * 60 * 1000) / 1000);
		const unrelatedPath = path.join(dir, "other-tool.json");
		writeFileSync(unrelatedPath, "{}", "utf8");

		// Safety guard: if currentSessionId is missing from liveSessionIds, do not prune closed sessions
		const guardedRemoved = pruneConvSnapshots({
			tmpDir: dir,
			liveSessionIds: new Set(["session:s2"]),
			currentSessionId: "session:s1",
			currentWindowIds: new Set(["window:w1"]),
			currentServer: "local",
			now,
		});
		// Only expired remote snapshot + orphaned tmp file should be removed under guard
		assert.equal(guardedRemoved, 2);
		assert.equal(existsSync(expiredOtherServerPath), false);
		assert.equal(existsSync(orphanTmpPath), false);
		assert.equal(existsSync(closedSessionPath), true);
		assert.equal(existsSync(closedTabPath), true);

		// SessionStart runs full pruning when liveSessionIds confirms current session is present
		const storePath = path.join(dir, "labels.json");
		await handleHookEvent(
			{ hookEventName: "SessionStart", conversationId: "conv-current" },
			{
				isInRex: () => true,
				storePath,
				server: "local",
				tmpDir: dir,
				getBaseContext: async () => "ctx",
				inspect: async () => makeInspect({ sessionId: "session:s1" }),
				listLiveSessionIds: async () => new Set(["session:s1", "session:s2"]),
				pruneClosedEntries: async () => 0,
				readConvTitle: () => "已有标题",
			},
		);

		assert.equal(existsSync(closedSessionPath), false);
		assert.equal(existsSync(legacyClosedSessionPath), false);
		assert.equal(existsSync(closedTabPath), false);
		assert.equal(existsSync(liveOtherSessionPath), true);
		assert.equal(existsSync(liveSameSessionTabPath), true);
		assert.equal(existsSync(liveOtherServerPath), true);
		assert.equal(existsSync(unrelatedPath), true);
		assert.equal(existsSync(getConvSnapshotPath("conv-current", dir)), true);
	});
});

describe("scalable tab-fair probing & 4-level multi-tab naming", () => {
	it("probePane captures title and cwd/isHome together and extractProjectName filters generic dirs", async () => {
		const fake = makeFakeRex({
			"block:proj": {
				title: { title: "✦ 排查OOM - sglang-forge" },
				process: {
					home: "/Users/x",
					foreground: { name: "node", argv0: "agy", cwd: "/Users/x/Codes/sglang-forge" },
				},
			},
			"block:home": {
				title: { title: "✦ 聊天" },
				process: {
					home: "/Users/x",
					foreground: { name: "node", argv0: "agy", cwd: "/Users/x/" },
				},
			},
			"block:generic": {
				title: { title: "✦ 杂项" },
				process: {
					home: "/Users/x",
					foreground: { name: "node", argv0: "agy", cwd: "/Users/x/Codes" },
				},
			},
		});

		const proj = await probePane("block:proj", fake);
		assert.equal(proj.title, "✦ 排查OOM - sglang-forge");
		assert.equal(proj.cwd, "sglang-forge");
		assert.equal(extractProjectName(proj), "sglang-forge");

		const homePane = await probePane("block:home", fake);
		assert.equal(homePane.isHome, true);
		assert.equal(extractProjectName(homePane), null);

		const genericPane = await probePane("block:generic", fake);
		assert.equal(genericPane.cwd, "Codes");
		assert.equal(extractProjectName(genericPane), null);
	});

	it("enrichInspectWithBlockInfo uses tab-fair probing so earlier multi-pane tabs never starve later tabs", async () => {
		const table = {};
		const windows = [];

		for (let t = 1; t <= 2; t++) {
			const blockIds = [];
			const blocks = [];
			for (let p = 1; p <= 10; p++) {
				const id = `block:t${t}p${p}`;
				blockIds.push(id);
				blocks.push({ blockId: id, label: "shell" });
				table[id] = {
					title: { title: `Task T${t} P${p}` },
					process: {
						home: "/Users/x",
						foreground: { name: "node", argv0: "agy", cwd: `/Users/x/Codes/repo-${t}` },
					},
				};
			}
			windows.push({
				windowId: `window:w${t}`,
				label: `Window t${t}`,
				focusedBlockId: `block:t${t}p7`,
				blockIds,
				blocks,
				blockCount: blockIds.length,
			});
		}

		// Tab 3: default-named 2-pane tab whose focused pane is idle shell -> fallback to 2nd pane
		table["block:t3p1"] = {
			title: { title: "" },
			process: { home: "/Users/x", foreground: { name: "zsh", argv0: "-zsh", cwd: "/Users/x/Codes" } },
		};
		table["block:t3p2"] = {
			title: { title: "Active worker in tab 3" },
			process: { home: "/Users/x", foreground: { name: "node", argv0: "agy", cwd: "/Users/x/Codes/worker3" } },
		};
		windows.push({
			windowId: "window:w3",
			label: "Window t3",
			focusedBlockId: "block:t3p1",
			blockIds: ["block:t3p1", "block:t3p2"],
			blocks: [
				{ blockId: "block:t3p1", label: "shell" },
				{ blockId: "block:t3p2", label: "shell" },
			],
			blockCount: 2,
		});

		for (let t = 4; t <= 13; t++) {
			const id = `block:t${t}p1`;
			table[id] = {
				title: { title: `Topic ${t}` },
				process: {
					home: "/Users/x",
					foreground: { name: "node", argv0: "agy", cwd: `/Users/x/Codes/proj-${t}` },
				},
			};
			windows.push({
				windowId: `window:w${t}`,
				label: `Window t${t}`,
				focusedBlockId: id,
				blockIds: [id],
				blocks: [{ blockId: id, label: "shell" }],
				blockCount: 1,
			});
		}

		const calls = [];
		const inspect = {
			sessionId: "session:big",
			sessionLabel: "floral-ember",
			windows,
			currentWindow: windows[12],
		};

		const enriched = await enrichInspectWithBlockInfo(inspect, makeFakeRex(table, calls), {
			currentBlockId: "block:t13p1",
			currentCwd: "/Users/x/Codes/proj-13",
			currentHome: "/Users/x",
		});

		assert.equal(enriched.windows[0].blocks[6].info?.title, "Task T1 P7");
		assert.equal(enriched.windows[0].blocks[0].skipped, true);
		assert.equal(enriched.windows[2].blocks[1].info?.title, "Active worker in tab 3");
		for (let idx = 3; idx <= 11; idx++) {
			assert.equal(enriched.windows[idx].blocks[0].info?.title, `Topic ${idx + 1}`);
		}
		assert.equal(calls.some((a) => a.includes("block:t13p1")), false);
		assert.equal(enriched.windows[12].blocks[0].isSelf, true);
		assert.equal(enriched.windows[12].blocks[0].info?.cwd, "proj-13");
	});

	it("summarizeSessionTabs & buildNamingInstructions scale to 45 tabs with left-to-right order and dominant project", () => {
		const windows = [];
		for (let i = 1; i <= 45; i++) {
			windows.push({
				windowId: `window:w${i}`,
				label: `Window ${i}`,
				blockIds: [`block:b${i}`],
				blocks: [
					{
						blockId: `block:b${i}`,
						label: "shell",
						...(i === 25 ? { isSelf: true } : {}),
						info: {
							probed: true,
							title: `Topic ${i}`,
							cwd: i <= 35 ? "sglang-forge" : `misc-${i}`,
						},
					},
				],
				blockCount: 1,
			});
		}

		const inspect = {
			sessionId: "session:45",
			sessionLabel: "floral-ember",
			windows,
			currentWindow: windows[24], // Tab 25 in the middle
		};

		const overview = summarizeSessionTabs(inspect);
		assert.equal(overview.totalTabs, 45);
		assert.equal(overview.workingTabs.length, 45);
		assert.deepEqual(overview.dominantProject, {
			name: "sglang-forge",
			count: 35,
			total: 45,
		});

		const prompt = buildNamingInstructions(inspect, "auto-managed", "auto-managed");
		assert.match(prompt, /45 tabs/);
		assert.match(prompt, /Project distribution across working tabs: sglang-forge \(35\/45\).*\[dominant project: sglang-forge\]/);
		assert.match(prompt, /- Tab 1 `Window 1` \(default name\) \[project: sglang-forge\]:/);
		assert.match(prompt, /- Tab 15 `Window 15` \(default name\) \[project: sglang-forge\]:/);
		assert.match(prompt, /9 middle tabs omitted/);
		assert.match(prompt, /- Tab 25 `Window 25` \(current tab\) \[project: sglang-forge\]:/);
		assert.match(prompt, /15 middle tabs omitted/);
		assert.match(prompt, /- Tab 41 `Window 41`/);
		assert.match(prompt, /- Tab 45 `Window 45`/);
		assert.doesNotMatch(prompt, /- Tab 20 `Window 20`/);
	});
});
