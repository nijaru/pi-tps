import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piTps, { METRIC_ENTRY, RESET_ENTRY } from "../extensions/index.ts";

const previous = process.env.PI_CODING_AGENT_DIR;
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "pi-tps-"));
	process.env.PI_CODING_AGENT_DIR = dir;
});

afterEach(() => {
	if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous;
	rmSync(dir, { recursive: true, force: true });
	setSystemTime();
	mock.restore();
});

function clock() {
	let elapsed = 0;
	spyOn(performance, "now").mockImplementation(() => elapsed);
	return (time: number, wall = time) => {
		elapsed = time;
		setSystemTime(wall);
	};
}

function fixture(...saved: unknown[]) {
	const handlers = new Map<string, (...args: any[]) => any>();
	const entries: Array<{ customType: string; data: unknown }> = [];
	const branch = saved.map(data => ({ type: "custom", customType: METRIC_ENTRY, data }));
	const renderers: string[] = [];
	const statuses: Array<string | undefined> = [];
	const notices: string[] = [];
	const ctx = { sessionManager: { getBranch: () => branch }, ui: { setStatus: (_key: string, text: string | undefined) => statuses.push(text), notify: (message: string) => notices.push(message) } };
	piTps({
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerCommand(name: string, command: { handler: (...args: any[]) => any }) { handlers.set(name, command.handler); },
		registerEntryRenderer: (name: string) => renderers.push(name),
		appendEntry(customType: string, data: unknown) {
			entries.push({ customType, data });
			branch.push({ type: "custom", customType, data });
		},
	} as unknown as ExtensionAPI);
	return { branch, entries, renderers, statuses, notices, emit: async (name: string, event: unknown) => handlers.get(name)?.(event, ctx) };
}

test("a failed write preserves the default-on preference", async () => {
	mkdirSync(join(dir, "extensions", "pi-tps.json"), { recursive: true });
	const f = fixture();
	await f.emit("tps", "off");
	await f.emit("tps", "status");
	expect(f.notices[0]).toContain("could not save");
	expect(f.notices[1]).toBe("Request timing on.");
	expect(f.entries).toEqual([]);
});

test("off discards unfinished requests but saves completed ones", async () => {
	const f = fixture();
	const tick = clock();
	const message = { role: "assistant", timestamp: 1000, durationMs: 500, stopReason: "stop", usage: { output: 10 }, content: [] };
	tick(1000);
	await f.emit("message_start", { message });
	await f.emit("tps", "off");
	await f.emit("tps", "on");
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toEqual([]);
	await f.emit("message_start", { message });
	await f.emit("message_end", { message });
	await f.emit("tps", "");
	await f.emit("turn_end", { message });
	expect(f.entries.map(e => e.customType)).toEqual([METRIC_ENTRY]);
	expect(f.statuses.at(-1)).toBeUndefined();
});

test("one preference overrides historical branch toggles and survives reload", async () => {
	const saved = { version: 3, ttftMs: 500, firstTextMs: 500, rateMs: 1000, outputTokens: 100, stopReason: "stop", rateBasis: "stream" };
	const f = fixture(saved);
	f.branch.push({ type: "custom", customType: "tps-state", data: { active: false } });
	await f.emit("session_start", {});
	expect(f.renderers).toEqual([]);
	expect(f.statuses.at(-1)).toBe("· 0.50s · 66.7 tok/s");
	await f.emit("tps", "off");
	await f.emit("session_tree", {});
	expect(f.statuses.at(-1)).toBeUndefined();
	const resumed = fixture(saved);
	await resumed.emit("session_start", {});
	expect(resumed.statuses.at(-1)).toBeUndefined();
	await resumed.emit("tps", "on");
	expect(resumed.statuses.at(-1)).toBe("· 0.50s · 66.7 tok/s");
	expect(resumed.entries).toEqual([]);
	expect(f.entries).toEqual([]);
});

test.each(["session_tree", "session_shutdown"])("%s discards unflushed timing", async event => {
	const f = fixture();
	const tick = clock();
	await f.emit("session_start", {});
	const message = { role: "assistant", timestamp: 1000, api: "openai-responses", stopReason: "stop", usage: { output: 100 }, content: [{ type: "text", text: "answer" }] };
	tick(1100);
	await f.emit("message_start", { message });
	tick(1500);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "answer" } });
	tick(2000);
	await f.emit("message_end", { message });
	expect(f.statuses.at(-1)).toContain("tok/s");
	await f.emit(event, {});
	await f.emit("agent_end", {});
	expect(f.entries).toEqual([]);
});

test("hidden Responses reasoning uses visible-text latency and the full request despite warming activity", async () => {
	const f = fixture();
	const tick = clock();
	await f.emit("session_start", {});
	tick(800);
	await f.emit("before_provider_request", {}); // background cache warmer
	const message = { role: "assistant", timestamp: 1000, api: "openai-responses", stopReason: "stop", usage: { output: 100, reasoning: 40 }, content: [{ type: "text", text: "answer" }] };
	tick(1100);
	await f.emit("message_start", { message });
	tick(1200);
	await f.emit("before_provider_request", {}); // another warming request
	tick(1500, 100); // wall-clock correction during the response
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "answer" } });
	tick(2000);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 4, firstTextMs: 500, durationMs: 1000, outputTokens: 100 } }]);
	expect(f.statuses.at(-1)).toBe("· 0.50s · 100 tok/s");
});

test.each([1, 0, -1, NaN, Infinity])("unreliable duration %s never reaches the footer or history", async durationMs => {
	const f = fixture();
	const tick = clock();
	const message = { role: "assistant", timestamp: 1000, durationMs, stopReason: "stop", usage: { output: 100 }, content: [{ type: "text", text: "ok" }] };
	tick(1000);
	await f.emit("message_start", { message });
	tick(3900);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "ok" } });
	tick(4000);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.statuses.at(-1)).toBeUndefined();
	expect(f.entries).toEqual([]);
});

test.each([true, false])("late tool updates invalidate a short provider window (visible text: %s)", async visible => {
	const f = fixture();
	const tick = clock();
	const content = visible ? [{ type: "text", text: "ok" }] : [];
	const message = { role: "assistant", timestamp: 1000, durationMs: 100, stopReason: "toolUse", usage: { output: 100 }, content };
	tick(1000);
	await f.emit("message_start", { message });
	tick(1050);
	if (visible) await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "ok" } });
	tick(4000);
	await f.emit("message_update", { assistantMessageEvent: { type: "toolcall_delta", delta: "{}", partial: { content } } });
	tick(6000); // delayed message_end is not evidence of more generation
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toEqual([]);
	await f.emit("session_tree", {});
	await f.emit("tps", "status");
	expect(f.notices.at(-1)).toBe("Request timing on.");
});

// Pi can finish a response while earlier extension callbacks are still queued.
async function timedStream(firstAt: number, doneAt: number, lastAt: number, preset?: number) {
	const f = fixture();
	const tick = clock();
	tick(1000);
	const stream = createAssistantMessageEventStream();
	const message = {
		role: "assistant", timestamp: Date.now(), stopReason: "stop", usage: { output: 100 },
		content: [{ type: "text", text: "ok" }],
	} as AssistantMessage;
	stream.push({ type: "start", partial: message });
	stream.push({ type: "text_delta", contentIndex: 0, delta: "ok", partial: message });
	function finish() {
		tick(doneAt);
		stream.push({ type: "text_end", contentIndex: 0, content: "ok", partial: message });
		// Pi preserves a duration supplied by a provider instead of measuring it.
		if (preset !== undefined) message.durationMs = preset;
		stream.push({ type: "done", reason: "stop", message });
	}
	for await (const event of stream) {
		if (event.type === "start") {
			await f.emit("message_start", { message: event.partial });
			if (firstAt >= doneAt) finish();
		}
		if (event.type === "text_delta") {
			tick(firstAt);
			await f.emit("message_update", { assistantMessageEvent: event });
			if (firstAt < doneAt) finish();
		}
		if (event.type === "text_end") {
			tick(lastAt);
			await f.emit("message_update", { assistantMessageEvent: event });
		}
		if (event.type === "done") {
			expect(event.message.durationMs).toBe(preset ?? doneAt - 1000);
			tick(lastAt + 5000); // unrelated work in a slow message_end handler
			await f.emit("message_end", { message: event.message });
		}
	}
	await f.emit("turn_end", { message });
	return f;
}

test.each([0, 2, 1500])("queued text_end (+%i ms) does not stretch Pi's duration", async delay => {
	const f = await timedStream(1500, 3000, 3000 + delay);
	expect(f.entries[0]?.data).toMatchObject({ durationMs: 2000 });
	expect(f.statuses.at(-1)).toBe("· 0.50s · 50.0 tok/s");
	await f.emit("session_tree", {});
	expect(f.statuses.at(-1)).toBe("· 0.50s · 50.0 tok/s");
});

test("queued first text measures delivery latency separately from stream duration", async () => {
	const f = await timedStream(4500, 3000, 4500);
	expect(f.entries[0]?.data).toMatchObject({ durationMs: 2000, firstTextMs: 3500 });
	expect(f.statuses.at(-1)).toBe("· 3.50s · 50.0 tok/s");
	const resumed = fixture(JSON.parse(JSON.stringify(f.entries[0]?.data)));
	await resumed.emit("session_start", {});
	expect(resumed.statuses.at(-1)).toBe(f.statuses.at(-1));
});

test("delivery lag can equal the request duration but not exceed it", async () => {
	const accepted = await timedStream(1500, 3000, 5000);
	expect(accepted.entries[0]?.data).toMatchObject({ durationMs: 2000 });
	const rejected = await timedStream(1500, 3000, 5001);
	expect(rejected.entries).toEqual([]);
	expect(rejected.statuses.at(-1)).toBeUndefined();
});

test("a preset 10 ms duration cannot mask a three-second stream", async () => {
	const f = await timedStream(1010, 4000, 4000, 10);
	expect(f.entries).toEqual([]);
	expect(f.statuses.at(-1)).toBeUndefined();
	await f.emit("session_tree", {});
	expect(f.statuses.at(-1)).toBeUndefined();
});

test("provider duration excludes slow earlier message_end handlers", async () => {
	const f = fixture();
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, api: "anthropic-messages", stopReason: "stop", durationMs: 2000, usage: { output: 100, reasoning: 0 }, content: [{ type: "text", text: "answer" }] };
	await f.emit("message_start", { message });
	tick(2000);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "an" } });
	tick(2100);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "swer" } });
	tick(4000); // earlier asynchronous message_end handler delayed dispatch
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries[0]?.data).toMatchObject({ durationMs: 2000, firstTextMs: 1000 });
});

// Pi can dispatch queued events after their shared partial has already advanced.
async function replay(content: object[], updates: [number, object][]) {
	const f = fixture();
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const stopReason = content.some(block => "type" in block && block.type === "toolCall") ? "toolUse" : "stop";
	const message = { role: "assistant", timestamp: 1000, api: "openai-responses", stopReason, usage: { output: 60 }, content };
	await f.emit("message_start", { message: { ...message, content: [] } });
	for (const [time, update] of updates) {
		tick(time);
		await f.emit("message_update", { message, assistantMessageEvent: { partial: message, ...update } });
	}
	tick(3000);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toHaveLength(1);
	return f;
}

test("queued partials, thinking and tool arguments do not establish visible latency", async () => {
	const toolCall = { type: "toolCall", name: "lookup", arguments: {} };
	const f = await replay([toolCall, { type: "text", text: "answer" }], [
		[1100, { type: "thinking_delta", delta: "hmm" }],
		[1200, { type: "toolcall_end", toolCall }],
		[1300, { type: "text_start" }],
		[1400, { type: "text_delta", delta: " " }],
		[2000, { type: "text_delta", delta: "an" }],
		[2300, { type: "text_end", content: "answer" }],
	]);
	expect(f.statuses.at(-1)).toBe("· 1.00s · 30.0 tok/s");
});

test("a later text_end can supply the first visible content after blank output", async () => {
	const f = await replay([{ type: "text", text: "\nok" }], [
		[1100, { type: "text_start", contentIndex: 0 }],
		[1500, { type: "text_end", contentIndex: 0, content: "\n" }],
		[2000, { type: "text_end", contentIndex: 0, content: "\nok" }],
	]);
	expect(f.entries[0]?.data).toMatchObject({ firstTextMs: 1000, durationMs: 2000 });
});

test.each([0, 1, undefined])("reasoning metadata (%s) and chunking never change throughput", async reasoning => {
	for (const chunks of [[6000], [6000, 6001], [6000, 19000]]) {
		const f = fixture();
		const tick = clock();
		await f.emit("session_start", {});
		tick(1000);
		const message = { role: "assistant", timestamp: 1000, stopReason: "stop", usage: { output: 1000, reasoning }, content: [{ type: "text", text: "answer" }] };
		await f.emit("message_start", { message });
		for (const time of chunks) {
			tick(time);
			await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "a" } });
		}
		tick(26000);
		await f.emit("message_end", { message });
		await f.emit("turn_end", { message });
		await f.emit("agent_end", {});
		expect(f.entries).toHaveLength(1);
		const resumed = fixture(JSON.parse(JSON.stringify(f.entries[0]!.data)));
		await resumed.emit("session_start", {});
		expect(resumed.statuses.at(-1)).toBe("· 5.00s · 40.0 tok/s");
		expect(f.statuses.at(-1)).toBe(resumed.statuses.at(-1));
		await resumed.emit("tps", "status");
		expect(resumed.notices).toEqual(["Request timing on. 1 request\nFirst visible text: 5.00s (1 of 1)\nThroughput: 40.0 tok/s (1000 output tokens / 25.00s)"]);
		expect(resumed.entries).toEqual([]);
	}
});

test("agent_end flushes once and excludes time between model requests", async () => {
	const f = fixture();
	const tick = clock();
	await f.emit("session_start", {});
	for (const [timestamp, duration, output] of [[1000, 1000, 50], [60000, 3000, 30]] as const) {
		const message = { role: "assistant", timestamp, stopReason: "stop", usage: { output }, content: [{ type: "text", text: "ok" }] };
		tick(timestamp);
		await f.emit("message_start", { message });
		tick(timestamp + duration / 2);
		await f.emit("message_update", { assistantMessageEvent: { type: "text_end", content: "ok" } });
		tick(timestamp + duration);
		await f.emit("message_end", { message });
		await f.emit("agent_end", {});
		await f.emit("agent_end", {});
	}
	expect(f.entries).toHaveLength(2);
	expect(f.statuses.at(-1)).toBe("· 1.00s · 20.0 tok/s");
});

test.each([
	{ times: [3934, 3940, 3967], end: 4100, output: 64, rate: "20.6" },
	{ times: [3086, 3100, 3286], end: 3286, output: 192, rate: "84.0" },
])("buffered delivery of $output tokens includes the initial wait", async ({ times, end, output, rate }) => {
	const f = fixture();
	const tick = clock();
	const message = { role: "assistant", timestamp: 1000, stopReason: "stop", usage: { output }, content: [{ type: "text", text: "abc" }] };
	tick(1000);
	await f.emit("message_start", { message });
	for (const [i, time] of times.entries()) {
		tick(time);
		await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "abc"[i], partial: message } });
	}
	tick(end);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries[0]?.data).toMatchObject({ durationMs: end - 1000, outputTokens: output });
	expect(f.statuses.at(-1)).toEndWith(`· ${rate} tok/s`);
});

test("restoring a saved delivery burst includes the wait before first output", async () => {
	const f = fixture({ version: 3, ttftMs: 2934, firstTextMs: 2934, rateMs: 33.92, outputTokens: 64, stopReason: "stop", rateBasis: "stream" });
	await f.emit("session_start", {});
	expect(f.statuses.at(-1)).toBe("· 2.93s · 21.6 tok/s");
});

test.each(["error", "aborted", "unknown", "stop", "length"])("completion and reset before turn_end: %s", async stopReason => {
	const f = fixture();
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, stopReason, usage: { output: 100 }, content: [{ type: "text", text: "answer" }] };
	await f.emit("message_start", { message });
	tick(1500);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_end", content: "answer" } });
	await f.emit("message_end", { message });
	if (stopReason === "stop" || stopReason === "length") {
		expect(f.statuses.at(-1)).toBe("· 0.50s · 200 tok/s");
		await f.emit("tps", "reset");
		expect(f.entries).toEqual([{ customType: RESET_ENTRY, data: {} }]);
	} else expect(f.entries).toEqual([]);
	await f.emit("turn_end", { message });
	await f.emit("agent_end", {});
	expect(f.entries.some(entry => entry.customType === METRIC_ENTRY)).toBe(false);
	expect(f.statuses.at(-1)).toBeUndefined();
});

test("agy-bridge usage does not produce a metric, even with visible output and a successful stop", async () => {
	const f = fixture();
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = {
		role: "assistant", timestamp: 1000, api: "agy-bridge", provider: "antigravity",
		stopReason: "stop", usage: { output: 25_313 },
		content: [{ type: "text", text: "Individual quota reached." }],
	};
	await f.emit("message_start", { message });
	tick(2146);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "Individual quota reached." } });
	tick(2156);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toEqual([]);
	expect(f.statuses).toEqual([undefined]);
});

test("tool-only status reports throughput without inventing first text", async () => {
	const f = fixture({ version: 4, durationMs: 2500, outputTokens: 110 });
	await f.emit("session_start", {});
	expect(f.statuses.at(-1)).toBeUndefined();
	await f.emit("tps", "status");
	expect(f.notices.at(-1)).toContain("First visible text: not observed (0 of 1)\nThroughput: 44.0 tok/s");
});

test("reset excludes a request already streaming and leaves other branches intact", async () => {
	const f = fixture({ version: 4, durationMs: 25000, firstTextMs: 15500, outputTokens: 1100 });
	const tick = clock();
	await f.emit("session_start", {});
	const message = { role: "assistant", timestamp: 1000, durationMs: 1000, stopReason: "stop", usage: { output: 50 }, content: [] };
	tick(1000);
	await f.emit("message_start", { message });
	await f.emit("tps", "reset");
	await f.emit("message_end", { message });
	await f.emit("agent_end", {});
	await f.emit("session_tree", {});
	expect(f.statuses.at(-1)).toBeUndefined();
	expect(f.entries).toEqual([{ customType: RESET_ENTRY, data: {} }]);
	f.branch.pop();
	await f.emit("session_tree", {});
	expect(f.statuses.at(-1)).toBe("· 15.50s · 44.0 tok/s");
});

test("tool-only responses contribute throughput but not visible latency", async () => {
	const f = fixture();
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const toolTurn = { role: "assistant", timestamp: 1000, api: "anthropic-messages", stopReason: "toolUse", usage: { output: 100, reasoning: 0 }, content: [{ type: "text", text: "running it" }, { type: "toolCall", toolName: "codemode" }] };
	await f.emit("message_start", { message: toolTurn });
	tick(1100);
	await f.emit("message_update", { assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: "{}" } });
	tick(1200);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "running it" } });
	tick(1500);
	await f.emit("message_end", { message: toolTurn });
	await f.emit("turn_end", { message: toolTurn });
	const silentTurn = { role: "assistant", timestamp: 2000, api: "anthropic-messages", stopReason: "toolUse", usage: { output: 50, reasoning: 0 }, content: [{ type: "toolCall", toolName: "codemode" }] };
	tick(2000);
	await f.emit("message_start", { message: silentTurn });
	tick(2100);
	await f.emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "thinking" } });
	tick(2300);
	await f.emit("message_end", { message: silentTurn });
	await f.emit("turn_end", { message: silentTurn });
	expect(f.entries).toHaveLength(2);
	expect(f.statuses.at(-1)).toBe("· 0.20s · 188 tok/s");
	await f.emit("session_tree", {});
	expect(f.statuses.at(-1)).toBe("· 0.20s · 188 tok/s");
	await f.emit("tps", "status");
	expect(f.notices.at(-1)).toContain("0.20s (1 of 2)");
	await f.emit("tps", "reset");
	await f.emit("session_tree", {});
	expect(f.statuses.at(-1)).toBeUndefined();
});
