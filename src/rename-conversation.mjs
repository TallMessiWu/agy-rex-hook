#!/usr/bin/env node
/**
 * Rename the active Antigravity CLI conversation via ConversationService/UpdateConversation.
 *
 * Uses ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_CSRF_TOKEN, and ANTIGRAVITY_CONVERSATION_ID
 * from the environment (only present in run_command, requires BypassSandbox: true to reach localhost).
 */

import { pathToFileURL } from "node:url";
import { sanitizeLabel } from "./core.mjs";

export async function renameConversation(rawTitle, deps = {}) {
	const title = sanitizeLabel(rawTitle);
	if (!title) {
		return { ok: false, error: "Title must not be empty." };
	}

	const env = deps.env ?? process.env;
	const lsAddress = (env.ANTIGRAVITY_LS_ADDRESS || "").trim();
	const csrfToken = (env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
	const conversationId = (env.ANTIGRAVITY_CONVERSATION_ID || "").trim();

	const missing = [];
	if (!lsAddress) missing.push("ANTIGRAVITY_LS_ADDRESS");
	if (!csrfToken) missing.push("ANTIGRAVITY_CSRF_TOKEN");
	if (!conversationId) missing.push("ANTIGRAVITY_CONVERSATION_ID");
	if (missing.length > 0) {
		return {
			ok: false,
			error: `Missing Antigravity environment variables (${missing.join(", ")}).`,
		};
	}

	const fetchImpl = deps.fetch ?? fetch;
	const url = `http://${lsAddress}/product.v1.ConversationService/UpdateConversation`;
	const timeoutMs = deps.timeoutMs ?? 5000;

	try {
		const res = await fetchImpl(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Connect-Protocol-Version": "1",
				"x-antigravity-csrf-token": csrfToken,
			},
			body: JSON.stringify({
				conversationId,
				annotations: { title },
			}),
			signal: AbortSignal.timeout(timeoutMs),
		});

		if (!res.ok) {
			let detail = "";
			try {
				detail = (await res.text()).trim();
			} catch {
				// ignore body read error
			}
			const suffix = detail ? `: ${detail.slice(0, 200)}` : "";
			return {
				ok: false,
				error: `HTTP ${res.status}${suffix}`,
			};
		}

		return {
			ok: true,
			title,
			summary: `Renamed conversation to \`${title}\`.`,
		};
	} catch (err) {
		return {
			ok: false,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

async function main() {
	const rawTitle = process.argv.slice(2).join(" ");
	const outcome = await renameConversation(rawTitle);
	if (outcome.ok) {
		process.stdout.write(`${outcome.summary}\n`);
		process.exitCode = 0;
	} else {
		process.stderr.write(`${outcome.error}\n`);
		process.exitCode = 1;
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main();
}
