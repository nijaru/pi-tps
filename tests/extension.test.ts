import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piTps, { METRIC_ENTRY, STATE_ENTRY, type Metric } from "../extensions/index.ts";

afterEach(() => {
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

function fixture(active: boolean, saved?: Metric) {
	const handlers = new Map<string, (...args: any[]) => any>();
	const entries: Array<{ customType: string; data: unknown }> = [];
	const branch: Array<{ type: "custom"; customType: string; data: unknown }> = [{ type: "custom", customType: STATE_ENTRY, data: { active } }];
	if (saved) branch.push({ type: "custom", customType: METRIC_ENTRY, data: saved });
	const renderers: string[] = [];
	const statuses: Array<string | undefined> = [];
	const notices: string[] = [];
	const ctx = { sessionManager: { getBranch: () => branch }, ui: { setStatus: (_key: string, text: string | undefined) => statuses.push(text), notify: (message: string) => notices.push(message) } };
	piTps({
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerCommand(name: string, command: { handler: (...args: any[]) => any }) { handlers.set(name, command.handler); },
		registerEntryRenderer: (name: string) => renderers.push(name),
		appendEntry: (customType: string, data: unknown) => entries.push({ customType, data }),
	} as unknown as ExtensionAPI);
	return { entries, renderers, statuses, notices, emit: async (name: string, event: unknown) => handlers.get(name)?.(event, ctx) };
}

test("a failed durable toggle reports an error and leaves recording unchanged", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tps-save-"));
	try {
		// A directory at the file path fails deterministically, even as root.
		mkdirSync(join(dir, "extensions", "pi-tps.json"), { recursive: true });
		const child = Bun.spawnSync([process.execPath, "-e", `
			import extension from ${JSON.stringify(new URL("../extensions/index.ts", import.meta.url).href)};
			let command; const entries = [], notices = [];
			extension({ on() {}, registerEntryRenderer() {}, registerCommand(_, value) { command = value; }, appendEntry(...args) { entries.push(args); } });
			const ctx = { ui: { setStatus() {}, notify(message, level) { notices.push({ message, level }); } }, sessionManager: { getBranch() { return []; } } };
			await command.handler("on", ctx);
			await command.handler("status", ctx);
			console.log(JSON.stringify({ entries, notices }));
		`], { env: { ...process.env, PI_CODING_AGENT_DIR: dir } });
		expect(child.exitCode).toBe(0);
		const { entries, notices } = JSON.parse(new TextDecoder().decode(child.stdout));
		expect(entries).toEqual([]);
		expect(notices.map((notice: { level: string }) => notice.level)).toEqual(["error", "info"]);
		expect(notices.at(-1).message).toBe("Request timing off.");
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("off drops unfinished timing but preserves a response that already completed", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-tps-toggle-"));
	try {
		const child = Bun.spawnSync([process.execPath, "-e", `
			import extension from ${JSON.stringify(new URL("../extensions/index.ts", import.meta.url).href)};
			const hooks = {}, entries = []; let command;
			extension({ on(name, fn) { hooks[name] = fn; }, registerEntryRenderer() {}, registerCommand(_, value) { command = value; }, appendEntry(type, data) { entries.push(type); } });
			const ctx = { ui: { setStatus() {}, notify() {} }, sessionManager: { getBranch() { return []; } } };
			const message = { role: "assistant", timestamp: Date.now(), content: [{ type: "text", text: "answer" }], usage: { output: 10 }, stopReason: "stop" };
			const event = { message };
			const start = () => hooks.message_start(event, ctx);
			const delta = () => hooks.message_update({ assistantMessageEvent: { type: "text_delta", delta: "answer" } }, ctx);
			const end = () => hooks.message_end(event, ctx);
			await command.handler("on", ctx);
			start(); delta();
			await command.handler("off", ctx);
			await command.handler("on", ctx);
			delta(); end(); hooks.turn_end(event, ctx);
			start(); delta(); await Bun.sleep(2); end();
			await command.handler("off", ctx);
			hooks.turn_end(event, ctx); hooks.agent_end({}, ctx);
			console.log(JSON.stringify(entries));
		`], { env: { ...process.env, PI_CODING_AGENT_DIR: dir } });
		expect(child.stderr.toString()).toBe("");
		expect(child.exitCode).toBe(0);
		expect(JSON.parse(child.stdout.toString())).toEqual([STATE_ENTRY, STATE_ENTRY, STATE_ENTRY, STATE_ENTRY, METRIC_ENTRY]);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("saved metrics restore the footer without registering transcript rows", async () => {
	const saved: Metric = { version: 3, ttftMs: 500, rateMs: 1000, outputTokens: 100, stopReason: "stop", rateBasis: "stream" };
	const active = fixture(true, saved);
	await active.emit("session_start", {});
	expect(active.renderers).toEqual([]);
	expect(active.statuses.at(-1)).toBe("· 0.50s · 100 tok/s");
	const inactive = fixture(false, saved);
	await inactive.emit("session_start", {});
	expect(inactive.statuses.at(-1)).toBeUndefined();
});

test.each(["session_tree", "session_shutdown"])("%s discards unflushed timing", async event => {
	const f = fixture(true);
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
	const f = fixture(true);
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
	// Both latencies start at the message timestamp, not a warming request.
	// Reasoning is a subset of output; no thinking delta is needed to count it.
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 3, ttftMs: 500, firstTextMs: 500, rateMs: 1000, outputTokens: 100, stopReason: "stop", rateBasis: "request" } }]);
	expect(f.statuses.at(-1)).toBe("· 0.50s · 100 tok/s");
});

test("redacted thinking establishes first output when the provider reports no reasoning tokens", async () => {
	const f = fixture(true);
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, api: "anthropic-messages", stopReason: "stop", usage: { output: 100, reasoning: 0 }, content: [{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true }, { type: "text", text: "answer" }] };
	await f.emit("message_start", { message });
	tick(2500);
	await f.emit("message_update", { assistantMessageEvent: { type: "thinking_start", contentIndex: 0, partial: message } });
	tick(3500);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "answer" } });
	tick(4000);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "!" } });
	tick(5000);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 3, ttftMs: 1500, firstTextMs: 2500, rateMs: 2500, outputTokens: 100, stopReason: "stop", rateBasis: "stream" } }]);
});

test("provider duration excludes slow earlier message_end handlers", async () => {
	const f = fixture(true);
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
	expect(f.entries[0]?.data).toMatchObject({ rateBasis: "stream", rateMs: 1000 });
});

// Pi can dispatch queued events after their shared partial has already advanced.
async function replay(content: object[], updates: [number, object][]) {
	const f = fixture(true);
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

test("queued starts and delayed block echoes do not stretch a text burst into a stream", async () => {
	const toolCall = { type: "toolCall", id: "t1", name: "lookup", arguments: {} };
	const f = await replay([{ type: "thinking", thinking: "" }, { type: "text", text: "answer" }, toolCall], [
		[1100, { type: "thinking_start", contentIndex: 0 }],
		[1300, { type: "thinking_end", contentIndex: 0, content: "" }],
		[1400, { type: "text_start", contentIndex: 1 }],
		[2000, { type: "text_delta", contentIndex: 1, delta: "an" }],
		[2010, { type: "text_delta", contentIndex: 1, delta: "swer" }],
		[2300, { type: "text_end", contentIndex: 1, content: "answer" }],
		[2400, { type: "toolcall_start", contentIndex: 2 }],
		[2600, { type: "toolcall_end", contentIndex: 2, toolCall }],
		[2800, { type: "text_end", contentIndex: 1, content: "answer" }],
	]);
	expect(f.entries[0]?.data).toMatchObject({ ttftMs: 1000, firstTextMs: 1000, rateBasis: "request", rateMs: 2000 });
	expect(f.statuses.at(-1)).toBe("· 1.00s · 30.0 tok/s");
});

const lookup = { type: "toolCall", id: "call_1|fc_1", name: "lookup", arguments: { query: "pi" } };

test("Responses can deliver a complete call after visible text without argument deltas", async () => {
	const f = await replay([{ type: "text", text: "Checking." }, lookup], [
		[1500, { type: "text_delta", contentIndex: 0, delta: "Checking." }],
		[1510, { type: "text_end", contentIndex: 0, content: "Checking." }],
		[1520, { type: "toolcall_start", contentIndex: 1 }],
		[2300, { type: "toolcall_end", contentIndex: 1, toolCall: lookup }],
	]);
	expect(f.entries[0]?.data).toMatchObject({ stopReason: "toolUse", ttftMs: 500, firstTextMs: 500, rateBasis: "stream", rateMs: 1500 });
});

test("only completed arguments establish first output, not a queued start with a live partial", async () => {
	const f = await replay([lookup, { type: "text", text: "Checking." }], [
		[1100, { type: "toolcall_start", contentIndex: 0 }],
		[1500, { type: "toolcall_end", contentIndex: 0, toolCall: lookup }],
		[1510, { type: "text_delta", contentIndex: 1, delta: "Checking." }],
		[2300, { type: "toolcall_end", contentIndex: 0, toolCall: lookup }],
	]);
	expect(f.entries[0]?.data).toMatchObject({ ttftMs: 500, firstTextMs: 510, rateBasis: "request", rateMs: 2000 });
});

test("completed arguments already streamed as JSON do not extend a burst", async () => {
	const f = await replay([{ type: "text", text: "Checking." }, lookup], [
		[1500, { type: "text_delta", contentIndex: 0, delta: "Checking." }],
		[1510, { type: "toolcall_start", contentIndex: 1 }],
		[1520, { type: "toolcall_delta", contentIndex: 1, delta: '{"query": ' }],
		[1530, { type: "toolcall_delta", contentIndex: 1, delta: '"pi"}' }],
		[2300, { type: "toolcall_end", contentIndex: 1, toolCall: lookup }],
	]);
	expect(f.entries[0]?.data).toMatchObject({ rateBasis: "request", rateMs: 2000 });
});

test("repeated end-only text and echoed thinking do not count twice", async () => {
	const f = await replay([{ type: "thinking", thinking: "hmm" }, { type: "text", text: "ok" }], [
		[1100, { type: "thinking_start", contentIndex: 0 }],
		[1500, { type: "thinking_delta", contentIndex: 0, delta: "hmm" }],
		[1510, { type: "text_end", contentIndex: 1, content: "ok" }],
		[2000, { type: "thinking_end", contentIndex: 0, content: "hmm" }],
		[2500, { type: "text_end", contentIndex: 1, content: "ok" }],
	]);
	expect(f.entries[0]?.data).toMatchObject({ ttftMs: 500, firstTextMs: 510, rateBasis: "request", rateMs: 2000 });
});

test("a later text_end can supply the first visible content after blank output", async () => {
	const f = await replay([{ type: "text", text: "\nok" }], [
		[1100, { type: "text_start", contentIndex: 0 }],
		[1500, { type: "text_end", contentIndex: 0, content: "\n" }],
		[2000, { type: "text_end", contentIndex: 0, content: "\nok" }],
	]);
	expect(f.entries[0]?.data).toMatchObject({ ttftMs: 500, firstTextMs: 1000, rateBasis: "stream", rateMs: 1500 });
});

test.each([
	{ index: 0, content: "ok!" },
	{ index: 0, content: "OK" },
	{ index: 1, content: "ok" },
])("completed text can deliver new content ($index, $content)", async ({ index, content }) => {
	const blocks = index ? ["ok", content] : [content];
	const f = await replay(blocks.map(text => ({ type: "text", text })), [
		[1500, { type: "text_delta", contentIndex: 0, delta: "ok" }],
		[2000, { type: "text_end", contentIndex: index, content }],
	]);
	expect(f.entries[0]?.data).toMatchObject({ ttftMs: 500, firstTextMs: 500, rateBasis: "stream", rateMs: 1500 });
});

test("visible text delivered only as a completed block is measured at request time", async () => {
	const f = fixture(true);
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, api: "openai-responses", stopReason: "stop", usage: { output: 25, reasoning: 0 }, content: [{ type: "text", text: "complete" }] };
	await f.emit("message_start", { message });
	tick(3000);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_end", content: "complete", contentIndex: 0, partial: message } });
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries[0]?.data).toMatchObject({ ttftMs: 2000, firstTextMs: 2000, rateBasis: "request", rateMs: 2000 });
});

test("a non-Responses thinking delta does not establish that all reasoning was streamed", async () => {
	const f = fixture(true);
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, api: "anthropic-messages", stopReason: "stop", usage: { output: 100, reasoning: 20 }, content: [{ type: "text", text: "answer" }] };
	await f.emit("message_start", { message });
	tick(1500);
	await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "answer" } });
	tick(1700);
	await f.emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "thinking" } });
	tick(2000);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 3, ttftMs: 500, firstTextMs: 500, rateMs: 1000, outputTokens: 100, stopReason: "stop", rateBasis: "request" } }]);
});

test.each([
	{ reasoning: 900, rateBasis: "request", rateMs: 1000, tps: "1000" },
	{ reasoning: undefined, output: 400, rateBasis: "stream", rateMs: 800, tps: "500" },
])("tiny thinking and blank text leave visible-text latency unchanged ($rateBasis)", async ({ reasoning, output = 1000, rateBasis, rateMs, tps }) => {
	const f = fixture(true);
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, api: "openai-completions", stopReason: "stop", usage: { output, reasoning }, content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "answer!" }] };
	await f.emit("message_start", { message });
	for (const [time, type, delta] of [[1100, "text_delta", ""], [1200, "thinking_delta", "hmm"], [1300, "text_delta", "\n"], [1800, "text_delta", "answer"], [1900, "text_delta", "!"]] as const) {
		tick(time);
		await f.emit("message_update", { assistantMessageEvent: { type, delta } });
	}
	tick(2000);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 3, ttftMs: 200, firstTextMs: 800, rateMs, outputTokens: output, stopReason: "stop", rateBasis } }]);
	const saved = JSON.parse(JSON.stringify(f.entries[0]!.data));
	const line = `0.80s · ${tps} tok/s`;
	const resumed = fixture(true, saved);
	await resumed.emit("session_start", {});
	expect(resumed.statuses.at(-1)).toBe(`· ${line}`);
	expect(f.statuses.at(-1)).toBe(`· ${line}`);
	await resumed.emit("tps", "status");
	expect(resumed.notices).toEqual([`Request timing on. Throughput window: ${rateBasis}.`]);
});

test("a short delivery burst uses request time even when completion is delayed", async () => {
	const f = fixture(true);
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, stopReason: "stop", usage: { output: 64, reasoning: 0 }, content: [{ type: "text", text: "answer" }] };
	await f.emit("message_start", { message });
	for (const time of [3934, 3940, 3967]) {
		tick(time);
		await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "an" } });
	}
	tick(4100);
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries[0]?.data).toMatchObject({ rateBasis: "request", rateMs: 3100 });
	expect(f.statuses.at(-1)).toBe("· 2.93s · 20.6 tok/s");
});

test("restoring a saved delivery burst includes the wait before first output", async () => {
	const f = fixture(true, { version: 3, ttftMs: 2934, firstTextMs: 2934, rateMs: 33.92, outputTokens: 64, stopReason: "stop", rateBasis: "stream" });
	await f.emit("session_start", {});
	expect(f.statuses.at(-1)).toBe("· 2.93s · 21.6 tok/s");
});

test("output spanning just over 100 ms still uses request time when the implied rate is implausible", async () => {
	const f = fixture(true);
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, stopReason: "stop", usage: { output: 192, reasoning: 0 }, content: [{ type: "text", text: "answer" }] };
	await f.emit("message_start", { message });
	for (const time of [3086, 3100, 3286]) {
		tick(time);
		await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "answer" } });
	}
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries[0]?.data).toMatchObject({ rateBasis: "request", rateMs: 2286 });
});

test("coincident output events do not establish a stream interval", async () => {
	const f = fixture(true);
	const tick = clock();
	await f.emit("session_start", {});
	tick(1000);
	const message = { role: "assistant", timestamp: 1000, stopReason: "stop", usage: { output: 100 }, content: [{ type: "text", text: "answer" }] };
	await f.emit("message_start", { message });
	tick(1500);
	for (const delta of ["ans", "wer"]) {
		await f.emit("message_update", { assistantMessageEvent: { type: "text_delta", delta } });
	}
	await f.emit("message_end", { message });
	await f.emit("turn_end", { message });
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 3, ttftMs: 500, firstTextMs: 500, rateMs: 500, outputTokens: 100, stopReason: "stop", rateBasis: "request" } }]);
});

test("agy-bridge usage does not produce a metric, even with visible output and a successful stop", async () => {
	const f = fixture(true);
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

test("measurements follow visible text, not turn endings", async () => {
	const f = fixture(true);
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
	await f.emit("message_start", { message: silentTurn });
	tick(2100);
	await f.emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: "thinking" } });
	tick(2300);
	await f.emit("message_end", { message: silentTurn });
	await f.emit("turn_end", { message: silentTurn });
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 3, ttftMs: 100, firstTextMs: 200, rateMs: 400, outputTokens: 100, stopReason: "toolUse", rateBasis: "stream" } }]);
});
