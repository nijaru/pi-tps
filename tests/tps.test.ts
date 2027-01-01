import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	aggregatesFromBranch,
	emptyAggregates,
	fmtTps,
	hasVisibleText,
	METRIC_ENTRY,
	readGlobalState,
	RESET_ENTRY,
	summaryLine,
	writeGlobalState,
} from "../extensions/index.ts";

/** Build a session-branch entry list from (customType, data) pairs. */
const branch = (...custom: Array<[string, unknown]>): SessionEntry[] =>
	custom.map(([customType, data]) => ({ type: "custom", customType, data }) as unknown as SessionEntry);

const metric = (overrides: Record<string, unknown> = {}) => ({
	version: 3,
	ttftMs: 1000,
	rateMs: 10_000,
	outputTokens: 272,
	stopReason: "stop",
	rateBasis: "stream",
	...overrides,
});

const assistantMessage = (overrides: Partial<AssistantMessage> = {}): AssistantMessage =>
	({
		role: "assistant",
		api: "anthropic-messages",
		content: [{ type: "text", text: "hello" }],
		usage: { output: 100, reasoning: 0 },
		stopReason: "stop",
		...overrides,
	}) as unknown as AssistantMessage;

describe("saved metrics", () => {
	test("rejects invalid legacy rows", () => {
		for (const bad of [
			{ version: 2 }, { stopReason: "aborted" }, { stopReason: "error" }, { stopReason: "unknown" },
			{ rateBasis: "other" }, { ttftMs: -1 }, { firstTextMs: 900 }, { rateMs: 0 }, { outputTokens: 0 },
		]) expect(aggregatesFromBranch(branch([METRIC_ENTRY, metric(bad)]))).toEqual(emptyAggregates());
	});
	test("rejects contradictory and near-zero timings without capping valid rates", () => {
		const fast = { version: 4, outputTokens: 1000, durationMs: 500, firstTextMs: 100 };
		const agg = aggregatesFromBranch(branch(
			[METRIC_ENTRY, fast],
			[METRIC_ENTRY, { ...fast, durationMs: 1, firstTextMs: 2900 }],
			[METRIC_ENTRY, { ...fast, durationMs: 1, firstTextMs: undefined }],
			[METRIC_ENTRY, { ...fast, durationMs: 100, firstTextMs: 2900 }],
			[METRIC_ENTRY, metric({ rateBasis: "request", ttftMs: 2900, rateMs: 100 })],
			[METRIC_ENTRY, metric({ rateBasis: "stream", ttftMs: 100, rateMs: 100, firstTextMs: 2900 })],
		));
		expect(agg.requests).toBe(1);
		expect(summaryLine(agg)).toBe("0.10s · 2000 tok/s");
	});
	test("rejects malformed numbers before aggregation", () => {
		const fresh = { version: 4, durationMs: 2000, firstTextMs: 500, outputTokens: 50 };
		for (const value of [null, "100", NaN, Infinity, -1, undefined]) {
			for (const field of ["firstTextMs", "durationMs", "outputTokens"]) {
				if (field === "firstTextMs" && value === undefined) continue;
				expect(aggregatesFromBranch(branch([METRIC_ENTRY, { ...fresh, [field]: value }]))).toEqual(emptyAggregates());
			}
			for (const field of ["ttftMs", "rateMs", "outputTokens"]) {
				expect(aggregatesFromBranch(branch([METRIC_ENTRY, metric({ [field]: value })]))).toEqual(emptyAggregates());
			}
		}
	});
});

describe("hasVisibleText", () => {
	const withContent = (content: unknown[]) => assistantMessage({ content } as Partial<AssistantMessage>);
	test("true for prose, including a turn that also calls tools", () => {
		expect(hasVisibleText(assistantMessage())).toBe(true);
		expect(hasVisibleText(withContent([{ type: "text", text: "hi" }, { type: "toolCall", toolName: "bash" }]))).toBe(true);
	});
	test("false for tool-only, thinking-only, blank, and empty turns", () => {
		expect(hasVisibleText(withContent([{ type: "toolCall", toolName: "bash" }]))).toBe(false);
		expect(hasVisibleText(withContent([{ type: "thinking", thinking: "hmm" }]))).toBe(false);
		expect(hasVisibleText(withContent([{ type: "text", text: "  \n" }]))).toBe(false);
		expect(hasVisibleText(withContent([]))).toBe(false);
	});
});

describe("aggregatesFromBranch", () => {
	test("aggregates every usable metric on the branch", () => {
		const agg = aggregatesFromBranch(
			branch(
				[METRIC_ENTRY, metric({ outputTokens: 100, rateMs: 2000 })],
				[METRIC_ENTRY, metric({ outputTokens: 50, rateMs: 1000 })],
			),
		);
		expect(agg).toEqual({ ...emptyAggregates(), totalTokens: 150, durationMs: 5000, requests: 2 });
	});
	test("excludes old agy-bridge metrics across tool results without dropping other providers", () => {
		const response = (api: string) => ({
			type: "message",
			message: assistantMessage({ api, model: "gemini-4-neon" }),
		}) as SessionEntry;
		const toolResult = { type: "message", message: { role: "toolResult" } } as SessionEntry;
		const supported = metric({ outputTokens: 50, rateMs: 1000, firstTextMs: 1500 });
		const entries = [
			response("agy-bridge"),
			toolResult,
			...branch([METRIC_ENTRY, metric({ outputTokens: 85_831, rateMs: 6485, stopReason: "toolUse" })]),
			response("google-generative-ai"),
			...branch([METRIC_ENTRY, supported]),
			response("agy-bridge"),
			...branch([METRIC_ENTRY, metric({ outputTokens: 25_313, rateMs: 1156, rateBasis: "request" })]),
		];
		expect(aggregatesFromBranch(entries)).toEqual(aggregatesFromBranch(branch([METRIC_ENTRY, supported])));
	});
	test("ignores unusable metrics and other entry types", () => {
		const agg = aggregatesFromBranch(
			branch(
				[METRIC_ENTRY, metric({ stopReason: "aborted" })],
				["other", metric()],
			),
		);
		expect(agg).toEqual(emptyAggregates());
	});
	test("a reset marker clears everything recorded before it", () => {
		const agg = aggregatesFromBranch(
			branch(
				[METRIC_ENTRY, metric({ outputTokens: 100, rateMs: 2000 })],
				[METRIC_ENTRY, metric({ firstTextMs: 1500 })],
				[RESET_ENTRY, {}],
				[METRIC_ENTRY, metric({ outputTokens: 25, rateMs: 500, ttftMs: 250, firstTextMs: 400, rateBasis: "request" })],
			),
		);
		expect(agg).toEqual({ ...emptyAggregates(), totalTokens: 25, durationMs: 500, requests: 1, textSumMs: 400, textCount: 1 });
	});
	test("a reset marker with null data still clears", () => {
		const agg = aggregatesFromBranch(branch([METRIC_ENTRY, metric()], [RESET_ENTRY, null]));
		expect(agg).toEqual(emptyAggregates());
	});
	test("multiple resets keep only metrics after the latest", () => {
		const agg = aggregatesFromBranch(
			branch(
				[METRIC_ENTRY, metric({ outputTokens: 100 })],
				[RESET_ENTRY, {}],
				[METRIC_ENTRY, metric({ outputTokens: 200 })],
				[RESET_ENTRY, {}],
				[METRIC_ENTRY, metric({ outputTokens: 300 })],
			),
		);
		expect(agg.totalTokens).toBe(300);
		expect(agg.requests).toBe(1);
	});
});

describe("global state", () => {
	test("writeGlobalState then readGlobalState round-trips", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-tps-"));
		try {
			const path = join(dir, "pi-tps.json");
			writeGlobalState(true, path);
			expect(readGlobalState(path)).toBe(true);
			writeGlobalState(false, path);
			expect(readGlobalState(path)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("global state resolves the agent directory on each call", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-tps-"));
		const previous = process.env.PI_CODING_AGENT_DIR;
		try {
			process.env.PI_CODING_AGENT_DIR = dir;
			writeGlobalState(true);
			expect(readGlobalState()).toBe(true);
			expect(readGlobalState(join(dir, "extensions", "pi-tps.json"))).toBe(true);
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("writeGlobalState creates missing parent directories", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-tps-"));
		try {
			const path = join(dir, "nested", "deeper", "pi-tps.json");
			writeGlobalState(true, path);
			expect(readGlobalState(path)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("missing or malformed file reads as never set", () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-tps-"));
		try {
			expect(readGlobalState(join(dir, "missing.json"))).toBeUndefined();
			const malformed = join(dir, "malformed.json");
			writeFileSync(malformed, "{ not json");
			expect(readGlobalState(malformed)).toBeUndefined();
			const nonBoolean = join(dir, "non-boolean.json");
			writeFileSync(nonBoolean, JSON.stringify({ active: "yes" }));
			expect(readGlobalState(nonBoolean)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("summaryLine", () => {
	test("shows nothing before the first measurement", () => {
		expect(summaryLine(emptyAggregates())).toBeUndefined();
	});
	test("keeps the footer hidden until a real visible latency exists", () => {
		const tool = { version: 4, durationMs: 5000, outputTokens: 100 };
		const text = { version: 4, durationMs: 20000, outputTokens: 1000, firstTextMs: 15500 };
		expect(summaryLine(aggregatesFromBranch(branch([METRIC_ENTRY, tool])))).toBeUndefined();
		expect(summaryLine(aggregatesFromBranch(branch([METRIC_ENTRY, metric()])))).toBeUndefined();
		expect(summaryLine(aggregatesFromBranch(branch([METRIC_ENTRY, tool], [METRIC_ENTRY, text])))).toBe("15.50s · 44.0 tok/s");
	});
	test("prefers visible-text latency without blending legacy timing into the footer", () => {
		const saved = metric({ outputTokens: 100, rateMs: 1000, ttftMs: 500 });
		const fresh = metric({ outputTokens: 100, rateMs: 3000, ttftMs: 1000, firstTextMs: 2000, rateBasis: "request" });
		const later = { version: 4, firstTextMs: 4000, durationMs: 5000, outputTokens: 100 };
		const agg = aggregatesFromBranch(branch([METRIC_ENTRY, saved], [METRIC_ENTRY, fresh], [METRIC_ENTRY, later]));
		expect(agg.durationMs).toBe(9500);
		expect(summaryLine(agg)).toBe("3.00s · 31.6 tok/s");
	});
});

describe("formatting", () => {
	test("fmtTps rounds fast streams to integers and never divides by zero", () => {
		expect(fmtTps(272, 10_000)).toBe("27.2");
		expect(fmtTps(2500, 10_000)).toBe("250");
		expect(fmtTps(0, 10_000)).toBe("0.0");
		expect(fmtTps(100, 0)).toBe("?");
	});
});
