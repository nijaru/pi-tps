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

// Pi rounds stream duration to milliseconds. Require at least ten clock ticks
// and allow one tick of disagreement with observations on the local clock.
const MIN_REQUEST_MS = 10;
const ROUNDING_MS = 1;

interface Metric {
	version: 4;
	firstTextMs?: number;
	durationMs: number;
	outputTokens: number;
}

export const emptyAggregates = () => ({
	totalTokens: 0,
	durationMs: 0,
	textSumMs: 0,
	textCount: 0,
	requests: 0,
});
type Aggregates = ReturnType<typeof emptyAggregates>;

function nonnegative(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function hasVisibleText(message: AssistantMessage): boolean {
	return message.content.some((part) => part.type === "text" && part.text.trim().length > 0);
}

/** Normalize saved rows without substituting first thinking for first visible text. */
function readMetric(data: unknown): Metric | undefined {
	if (!data || typeof data !== "object") return;
	const { version, firstTextMs, durationMs, outputTokens, ttftMs, rateMs, rateBasis, stopReason } =
		data as Record<string, unknown>;
	if (!nonnegative(outputTokens) || !Number.isSafeInteger(outputTokens) || outputTokens === 0) return;
	if (firstTextMs !== undefined && !nonnegative(firstTextMs)) return;
	let requestMs = durationMs;
	let observedMs = firstTextMs;
	if (version === 3) {
		if (!nonnegative(ttftMs) || !nonnegative(rateMs) || rateMs === 0) return;
		if (rateBasis !== "stream" && rateBasis !== "request") return;
		if (typeof stopReason !== "string" || !COMPLETED_STOP_REASONS.has(stopReason)) return;
		if (firstTextMs !== undefined && firstTextMs < ttftMs) return;
		observedMs ??= ttftMs;
		// A stream window omits the initial wait; a request already includes it.
		requestMs = rateBasis === "stream" ? ttftMs + rateMs : rateMs;
	} else if (version !== 4) return;
	if (!nonnegative(requestMs) || requestMs < MIN_REQUEST_MS) return;
	if (observedMs !== undefined && observedMs > requestMs + ROUNDING_MS) return;
	return { version: 4, outputTokens, durationMs: requestMs, firstTextMs };
}

function record(agg: Aggregates, sample: Metric): void {
	agg.requests++;
	agg.totalTokens += sample.outputTokens;
	agg.durationMs += sample.durationMs;
	if (sample.firstTextMs !== undefined) {
		agg.textSumMs += sample.firstTextMs;
		agg.textCount++;
	}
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
	if (!agg.textCount) return;
	return `${fmtSeconds(agg.textSumMs / agg.textCount)} · ${fmtTps(agg.totalTokens, agg.durationMs)} tok/s`;
}

function status(active: boolean, agg: Aggregates): string {
	const state = `Request timing ${active ? "on" : "off"}.`;
	if (!agg.requests) return state;
	const latency = agg.textCount ? fmtSeconds(agg.textSumMs / agg.textCount) : "not observed";
	return [
		`${state} ${agg.requests} request${agg.requests === 1 ? "" : "s"}`,
		`First visible text: ${latency} (${agg.textCount} of ${agg.requests})`,
		`Throughput: ${fmtTps(agg.totalTokens, agg.durationMs)} tok/s (${agg.totalTokens} output tokens / ${fmtSeconds(agg.durationMs)})`,
	].join("\n");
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

/** Replay the active branch only, in persistence order. */
export function aggregatesFromBranch(entries: readonly SessionEntry[]): Aggregates {
	let agg = emptyAggregates();
	let supportedTurn = true;
	for (const entry of entries) {
		// Historical metrics follow their assistant message and any tool results.
		if (entry.type === "message" && entry.message.role === "assistant") {
			supportedTurn = hasRequestScopedTiming(entry.message);
		}
		if (entry.type !== "custom") continue;
		if (entry.customType === RESET_ENTRY) agg = emptyAggregates();
		if (entry.customType === METRIC_ENTRY && supportedTurn) {
			const metric = readMetric(entry.data);
			if (metric) record(agg, metric);
		}
	}
	return agg;
}

export default function piTps(pi: ExtensionAPI) {
	// On/off controls recording and the footer, not saved measurements.
	let active = readGlobalState() ?? true;
	let pending: { startMs: number; minDurationMs: number; firstTextMs?: number } | undefined;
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
		const elapsed = Math.max(0, Date.now() - event.message.timestamp);
		pending = { startMs: performance.now() - elapsed, minDurationMs: elapsed };
	});

	pi.on("message_update", ({ assistantMessageEvent: event }) => {
		if (!pending) return;
		const elapsed = performance.now() - pending.startMs;
		// Pi shares a live partial. Once stamped with a duration, queued updates
		// no longer establish that the provider was still streaming at dispatch.
		if (!("partial" in event) || event.partial.durationMs === undefined) pending.minDurationMs = elapsed;
		if (pending.firstTextMs !== undefined) return;
		const text = event.type === "text_delta" ? event.delta : event.type === "text_end" ? event.content : undefined;
		if (text && /\S/.test(text)) pending.firstTextMs = elapsed;
	});

	pi.on("message_end", ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		const started = pending;
		pending = undefined;
		if (!started || !hasRequestScopedTiming(message) || !COMPLETED_STOP_REASONS.has(message.stopReason)) return;

		// Only fall back to message_end when Pi supplied no duration. Otherwise
		// bound short reports by the observed stream, not by later handlers.
		const reported = message.durationMs;
		if (reported !== undefined && (!nonnegative(reported) || reported < MIN_REQUEST_MS)) return;
		const durationMs = reported === undefined
			? performance.now() - started.startMs
			: Math.max(reported, started.minDurationMs, started.firstTextMs ?? 0);
		const metric = readMetric({
			version: 4,
			firstTextMs: hasVisibleText(message) ? started.firstTextMs : undefined,
			durationMs,
			outputTokens: message.usage?.output,
		});
		if (!metric) return;
		record(agg, metric);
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
			let next: boolean;
			switch (arg) {
				case "":
					next = !active;
					break;
				case "on":
				case "off":
					next = arg === "on";
					break;
				case "reset":
					agg = emptyAggregates();
					// Only requests started after the reset belong to the new window.
					pending = completed = undefined;
					pi.appendEntry(RESET_ENTRY, {});
					updateFooter(ctx);
					ctx.ui.notify("Timing averages reset.", "info");
					return;
				case "status":
					ctx.ui.notify(status(active, agg), "info");
					return;
				default:
					ctx.ui.notify("Usage: /tps [on|off|status|reset]", "error");
					return;
			}
			try {
				writeGlobalState(next);
			} catch {
				ctx.ui.notify(`Request timing unchanged: could not save ${globalStatePath()}. Check its file permissions.`, "error");
				return;
			}
			active = next;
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
		agg = aggregatesFromBranch(ctx.sessionManager.getBranch());
		updateFooter(ctx);
	}

	pi.on("session_start", (_event, ctx) => restoreBranch(ctx));
	pi.on("session_tree", (_event, ctx) => restoreBranch(ctx));

	pi.on("session_shutdown", (_event, ctx) => {
		pending = completed = undefined;
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});
}
