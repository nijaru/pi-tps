import { afterEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piTps, { METRIC_ENTRY, RESET_ENTRY, STATE_ENTRY } from "../extensions/index.ts";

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

function fixture(active: boolean, saved?: unknown) {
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
	const saved = { version: 3, ttftMs: 500, rateMs: 1000, outputTokens: 100, stopReason: "stop", rateBasis: "stream" };
	const active = fixture(true, saved);
	await active.emit("session_start", {});
	expect(active.renderers).toEqual([]);
	expect(active.statuses.at(-1)).toBe("· 0.50s · 66.7 tok/s");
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
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 4, firstTextMs: 500, durationMs: 1000, outputTokens: 100 } }]);
	expect(f.statuses.at(-1)).toBe("· 0.50s · 100 tok/s");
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
	expect(f.entries[0]?.data).toMatchObject({ durationMs: 2000, firstTextMs: 1000 });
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
		const f = fixture(true);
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
		const resumed = fixture(true, JSON.parse(JSON.stringify(f.entries[0]!.data)));
		await resumed.emit("session_start", {});
		expect(resumed.statuses.at(-1)).toBe("· 5.00s · 40.0 tok/s");
		expect(f.statuses.at(-1)).toBe(resumed.statuses.at(-1));
		await resumed.emit("tps", "status");
		expect(resumed.notices).toEqual(["Request timing on. 1 response · 1000 output tokens / 25.00s request time."]);
		expect(resumed.entries).toEqual([]);
	}
});

test("agent_end flushes once and excludes time between model requests", async () => {
	const f = fixture(true);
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

test("restoring a saved delivery burst includes the wait before first output", async () => {
	const f = fixture(true, { version: 3, ttftMs: 2934, firstTextMs: 2934, rateMs: 33.92, outputTokens: 64, stopReason: "stop", rateBasis: "stream" });
	await f.emit("session_start", {});
	expect(f.statuses.at(-1)).toBe("· 2.93s · 21.6 tok/s");
});

test.each(["error", "aborted", "unknown", "stop", "length"])("completion and reset before turn_end: %s", async stopReason => {
	const f = fixture(true);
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
	expect(f.entries).toEqual([{ customType: METRIC_ENTRY, data: { version: 4, firstTextMs: 200, durationMs: 500, outputTokens: 100 } }]);
});
