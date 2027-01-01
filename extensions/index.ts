/** Visible-text latency and output throughput for completed Pi responses. */

import {
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const STATE_ENTRY = "tps-state";
export const METRIC_ENTRY = "tps-metric";
export const RESET_ENTRY = "tps-reset";
export const STATUS_KEY = "tps";
// Last-set on/off value shared across sessions, mirroring pi-fast-mode.
const globalStatePath = () => join(getAgentDir(), "extensions", "pi-tps.json");

/** Turn endings that completed the stream and are worth timing. */
const COMPLETED_STOP_REASONS = new Set(["stop", "length", "toolUse"]);

function hasRequestScopedTiming(message: AssistantMessage): boolean {
	// agy-bridge reports usage for a whole prompt (possibly several model
	// calls and tool round trips), delivered across one or more Pi messages.
	return message.api !== "agy-bridge";
}

export interface Metric {
	version: 4;
	firstTextMs: number;
	durationMs: number;
	outputTokens: number;
}

export const emptyAggregates = () => ({
	totalTokens: 0,
	durationMs: 0,
	textSumMs: 0,
	textCount: 0,
	legacySumMs: 0,
	legacyCount: 0,
});
type Aggregates = ReturnType<typeof emptyAggregates>;

function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function hasVisibleText(message: AssistantMessage): boolean {
	return message.content.some((part) => part.type === "text" && part.text.trim().length > 0);
}

/** Only legacy rows can have first-output latency instead of first visible text. */
function readMetric(data: unknown) {
	if (!data || typeof data !== "object") return;
	const { version, firstTextMs, durationMs, outputTokens, ttftMs, rateMs, rateBasis, stopReason } =
		data as Record<string, unknown>;
	if (!nonnegative(outputTokens) || outputTokens === 0) return;
	if (version === 4) {
		if (!nonnegative(firstTextMs) || !nonnegative(durationMs) || durationMs === 0) return;
		return { outputTokens, durationMs, latency: firstTextMs, legacy: false };
	}
	if (version !== 3 || !nonnegative(ttftMs) || !nonnegative(rateMs) || rateMs === 0) return;
	if (rateBasis !== "stream" && rateBasis !== "request") return;
	if (typeof stopReason !== "string" || !COMPLETED_STOP_REASONS.has(stopReason)) return;
	if (firstTextMs !== undefined && (!nonnegative(firstTextMs) || firstTextMs < ttftMs)) return;
	// A stream window omits the initial wait; a request already includes it.
	const requestMs = rateBasis === "stream" ? ttftMs + rateMs : rateMs;
	if (!Number.isFinite(requestMs)) return;
	return { outputTokens, durationMs: requestMs, latency: firstTextMs ?? ttftMs, legacy: firstTextMs === undefined };
}

function record(agg: Aggregates, data: unknown): boolean {
	const sample = readMetric(data);
	if (!sample) return false;
	agg.totalTokens += sample.outputTokens;
	agg.durationMs += sample.durationMs;
	if (sample.legacy) {
		agg.legacySumMs += sample.latency;
		agg.legacyCount++;
	} else {
		agg.textSumMs += sample.latency;
		agg.textCount++;
	}
	return true;
}

export function fmtSeconds(ms: number): string {
	return `${(ms / 1000).toFixed(2)}s`;
}

export function fmtTps(tokens: number, ms: number): string {
	if (ms <= 0) return "?";
	const tps = tokens / (ms / 1000);
	return tps >= 100 ? String(Math.round(tps)) : tps.toFixed(1);
}

/** Footer line for the session: averages, or undefined before the first measurement. */
export function summaryLine(agg: Aggregates): string | undefined {
	if (agg.textCount === 0 && agg.legacyCount === 0) return undefined;
	// Prefer visible-text timing without blending it with legacy first-token data.
	const latency = agg.textCount > 0 ? agg.textSumMs / agg.textCount : agg.legacySumMs / agg.legacyCount;
	return `${fmtSeconds(latency)} · ${fmtTps(agg.totalTokens, agg.durationMs)} tok/s`;
}

export function readGlobalState(path = globalStatePath()): boolean | undefined {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const active = (parsed as { active?: unknown }).active;
		return typeof active === "boolean" ? active : undefined;
	} catch {
		// Missing or unreadable file: treat as never set.
		return undefined;
	}
}

export function writeGlobalState(active: boolean, path = globalStatePath()): void {
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true });
	const tmp = mkdtempSync(join(dir, ".pi-tps-"));
	try {
		const file = join(tmp, "state.json");
		writeFileSync(file, `${JSON.stringify({ active }, null, 2)}\n`, "utf8");
		renameSync(file, path);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

interface BranchState {
	active: boolean | undefined;
	agg: Aggregates;
}

/** One pass over the branch: latest on/off state plus aggregates honoring the latest reset. */
function scanBranch(entries: readonly SessionEntry[]): BranchState {
	let active: boolean | undefined;
	let agg = emptyAggregates();
	let supportedTurn = true;
	for (const entry of entries) {
		// Old rows did not store the API. They're appended after the assistant
		// and any tool results, before the next assistant message on the branch.
		if (entry.type === "message" && entry.message.role === "assistant") {
			supportedTurn = hasRequestScopedTiming(entry.message);
		}
		if (entry.type !== "custom") continue;
		switch (entry.customType) {
			case STATE_ENTRY: {
				const value = (entry.data as { active?: unknown } | null | undefined)?.active;
				if (typeof value === "boolean") active = value;
				break;
			}
			case RESET_ENTRY:
				agg = emptyAggregates();
				break;
			case METRIC_ENTRY:
				if (supportedTurn) record(agg, entry.data);
				break;
		}
	}
	return { active, agg };
}

/** Restore the latest on/off state recorded on the active session branch. */
export function activeFromBranch(entries: readonly SessionEntry[]): boolean | undefined {
	return scanBranch(entries).active;
}

/** Recompute session aggregates from the active branch, honoring the latest reset marker. */
export function aggregatesFromBranch(entries: readonly SessionEntry[]): Aggregates {
	return scanBranch(entries).agg;
}

export default function piTps(pi: ExtensionAPI) {
	// On/off controls recording and the footer, not saved measurements.
	let active = readGlobalState() ?? false;
	let pending: { startMs: number; firstTextMs?: number } | undefined;
	// Pi finishes each assistant turn before starting the next one.
	let completed: Metric | undefined;
	let agg = emptyAggregates();

	function updateFooter(ctx: ExtensionContext): void {
		const line = active ? summaryLine(agg) : undefined;
		ctx.ui.setStatus(STATUS_KEY, line ? `· ${line}` : undefined);
	}

	pi.on("message_start", (event) => {
		if (!active || event.message.role !== "assistant") return;
		// Anchor Pi's invocation timestamp to the monotonic clock once, so wall
		// clock changes during the stream do not skew elapsed time.
		pending = { startMs: performance.now() - Math.max(0, Date.now() - event.message.timestamp) };
	});

	pi.on("message_update", ({ assistantMessageEvent: event }) => {
		if (!pending || pending.firstTextMs !== undefined) return;
		const text = event.type === "text_delta" ? event.delta : event.type === "text_end" ? event.content : undefined;
		if (text && /\S/.test(text)) pending.firstTextMs = performance.now() - pending.startMs;
	});

	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		const started = pending;
		pending = undefined;
		if (started?.firstTextMs === undefined || !hasRequestScopedTiming(message)) return;
		if (!COMPLETED_STOP_REASONS.has(message.stopReason) || !hasVisibleText(message)) return;

		// Pi times the provider stream independently of extension event dispatch.
		const metric: Metric = {
			version: 4,
			firstTextMs: started.firstTextMs,
			durationMs: message.durationMs ?? performance.now() - started.startMs,
			outputTokens: message.usage?.output,
		};
		if (!record(agg, metric)) return;
		completed = metric;
		updateFooter(ctx);
	});

	function flushMetric(): void {
		if (!completed) return;
		pi.appendEntry(METRIC_ENTRY, completed);
		completed = undefined;
	}

	pi.on("turn_end", (event) => {
		if (event.message.role === "assistant") flushMetric();
	});

	// Preserve a completed response if the run stopped before turn_end.
	pi.on("agent_end", () => {
		pending = undefined;
		flushMetric();
	});

	pi.registerCommand("tps", {
		description: "Toggle request timing; /tps [on|off|status|reset]",
		getArgumentCompletions: (prefix) => {
			const values = ["on", "off", "status", "reset"];
			const items = values.filter((v) => v.startsWith(prefix.trim().toLowerCase()));
			return items.length ? items.map((v) => ({ value: v, label: v })) : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			const previous = active;
			switch (arg) {
				case "":
					active = !active;
					break;
				case "on":
				case "off":
					active = arg === "on";
					break;
				case "reset":
					agg = emptyAggregates();
					// Don't append a pre-reset response after the reset marker.
					completed = undefined;
					pi.appendEntry(RESET_ENTRY, {});
					updateFooter(ctx);
					ctx.ui.notify("Timing averages reset.", "info");
					return;
				case "status":
					// Read-only: report without appending a redundant state entry
					// or rewriting the global value.
					const count = agg.textCount + agg.legacyCount;
					const detail = count ? ` ${count} response${count === 1 ? "" : "s"} · ${agg.totalTokens} output tokens / ${fmtSeconds(agg.durationMs)} request time.` : "";
					ctx.ui.notify(`Request timing ${active ? "on" : "off"}.${detail}`, "info");
					return;
				default:
					ctx.ui.notify("Usage: /tps [on|off|status|reset]", "error");
					return;
			}
			try {
				writeGlobalState(active);
			} catch {
				active = previous;
				ctx.ui.notify(`Request timing unchanged: could not save ${globalStatePath()}. Check its file permissions.`, "error");
				return;
			}
			pi.appendEntry(STATE_ENTRY, { active });
			// An unfinished response is discarded on off, even if enabled again
			// before it finishes. Already completed responses are still saved.
			if (!active) pending = undefined;
			updateFooter(ctx);
			ctx.ui.notify(`Request timing ${active ? "on" : "off"}.`, "info");
		},
	});

	function restoreBranch(ctx: ExtensionContext): void {
		// In-flight timing belongs to the previous branch, not the restored one.
		pending = completed = undefined;
		const state = scanBranch(ctx.sessionManager.getBranch());
		// Sessions without recorded state seed from the global value so they
		// start as /tps was last set; once recorded, the session entry wins.
		active = state.active ?? readGlobalState() ?? false;
		if (state.active === undefined) pi.appendEntry(STATE_ENTRY, { active });
		agg = state.agg;
		updateFooter(ctx);
	}

	pi.on("session_start", (_event, ctx) => restoreBranch(ctx));
	pi.on("session_tree", (_event, ctx) => restoreBranch(ctx));

	pi.on("session_shutdown", (_event, ctx) => {
		pending = completed = undefined;
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
