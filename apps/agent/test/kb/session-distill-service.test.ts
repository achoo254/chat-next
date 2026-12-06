// The distiller on its own: only quiet, recent, unhandled sessions, a few a
// turn, oldest first; a draft goes to Chat through the internal capture tool
// with its origin and a stable op_id; a session is handled once; when Chat
// takes no capture for now (the day's cap, «AI ghi» hidden) the session waits;
// a failure that may pass is tried once more; off means nothing is read.
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { isInside } from "../../src/accounts/paths.ts";
import { type CaptureCallResult, SessionDistiller } from "../../src/kb/session-distill-service.ts";
import type { TextWriter } from "../../src/providers/types.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const HOUR = 3_600_000;
const LONG = "Pool kết nối Postgres bị đầy khi tải cao; tăng max_conns và đặt timeout. ".repeat(30);

function transcript(cwd: string): string {
	return [
		JSON.stringify({ type: "user", cwd, message: { content: "Sửa lỗi pool đầy" } }),
		JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: LONG }] } }),
	].join("\n");
}

function setup(opts: { capture?: (args: Record<string, unknown>) => CaptureCallResult; judge?: () => string; enabled?: boolean } = {}) {
	const root = mkdtempSync(join(tmpdir(), "distill-svc-"));
	const project = join(root, "claude", "projects", "work");
	const data = join(root, "data");
	mkdirSync(project, { recursive: true });
	mkdirSync(data, { recursive: true });
	const session = (id: string, agoMs: number) => {
		const path = join(project, `${id}.jsonl`);
		writeFileSync(path, transcript("/work/app"));
		utimesSync(path, (NOW - agoMs) / 1000, (NOW - agoMs) / 1000);
	};
	const calls: Record<string, unknown>[] = [];
	let judged = 0;
	const writer: TextWriter = {
		write: async (req) => {
			if (req.model === "haiku") {
				judged++;
				return opts.judge?.() ?? '{"worth": true, "topic": "Pool đầy", "reason": "lỗi mới"}';
			}
			return '{"title": "Pool Postgres đầy thì làm gì?", "markdown": "> [!TLDR]\\n> Tăng pool.", "confidence": 0.8}';
		},
	};
	const logs: string[] = [];
	const distiller = new SessionDistiller({
		enabled: () => opts.enabled !== false,
		claudeHomes: () => [join(root, "claude")],
		codexHome: join(root, "codex"),
		dataDir: data,
		chatSessionsDir: join(data, "chat-sessions"),
		isSensitive: () => false,
		inside: isInside,
		ai: async () => ({ judge: writer, judgeModel: "haiku", write: writer, writeModel: "sonnet", timeoutMs: 1000, names: { home: "/home/u", user: "u", host: "box" } }),
		call: async (tool, args) => {
			calls.push({ tool, ...args });
			return opts.capture?.(args) ?? { content: [{ type: "text", text: "{}" }] };
		},
		log: (l) => logs.push(l),
		now: () => NOW,
	});
	return { distiller, session, calls, logs, data, judgedCount: () => judged };
}

describe("SessionDistiller", () => {
	test("the look back takes every due session in one turn, oldest first, each once, with its origin; then a few a turn", async () => {
		const s = setup();
		s.session("a", 5 * HOUR);
		s.session("b", 4 * HOUR);
		s.session("c", 3 * HOUR);
		s.session("d", 2 * HOUR);
		s.session("busy", 10 * 60_000);
		s.session("old", 20 * 24 * HOUR);
		expect(await s.distiller.tick()).toBe(4);
		expect(s.calls.map((c) => c.origin_ref)).toEqual(["claude:a", "claude:b", "claude:c", "claude:d"]);
		expect(s.calls[0]).toMatchObject({ tool: "capture_note", origin: "ai_session", ai_model: "sonnet", confidence: 0.8, op_id: "distill:claude:a", lang: "vi" });
		expect(await s.distiller.tick()).toBe(0);
		for (const id of ["e", "f", "g", "h"]) s.session(id, 2 * HOUR);
		expect(await s.distiller.tick()).toBe(3);
		expect(await s.distiller.tick()).toBe(1);
	});

	test("waits when Chat takes no capture for now, and goes on later", async () => {
		let full = true;
		const s = setup({ capture: () => (full ? { isError: true, content: [{ type: "text", text: "kb_capture_cap: today's captures are done" }] } : { content: [] }) });
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(0);
		full = false;
		expect(await s.distiller.tick()).toBe(1);
		expect(s.calls.map((c) => c.origin_ref)).toEqual(["claude:a", "claude:a"]);
	});

	test("a session with nothing worth keeping is done with, and Chat is never called", async () => {
		const s = setup({ judge: () => '{"worth": false, "topic": "đổi màu", "reason": "việc vặt"}' });
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(0);
		expect(await s.distiller.tick()).toBe(0);
		expect(s.calls).toEqual([]);
		expect(s.judgedCount()).toBe(1);
	});

	test("a failure that may pass is tried once more, then left", async () => {
		const s = setup({ judge: () => "no json" });
		s.session("a", 2 * HOUR);
		await s.distiller.tick();
		await s.distiller.tick();
		await s.distiller.tick();
		expect(s.judgedCount()).toBe(2);
	});

	test("looks two weeks back once, then only three days", async () => {
		const s = setup();
		s.session("ten-days", 10 * 24 * HOUR);
		s.session("month", 30 * 24 * HOUR);
		expect(await s.distiller.tick()).toBe(1);
		expect(s.calls.map((c) => c.origin_ref)).toEqual(["claude:ten-days"]);
		expect(await s.distiller.tick()).toBe(0);
		expect(JSON.parse(readFileSync(join(s.data, "kb-distill-state.json"), "utf8")).backfilled).toBe(true);
		s.session("eight-days", 8 * 24 * HOUR);
		expect(await s.distiller.tick()).toBe(0);
		expect(s.calls).toHaveLength(1);
	});

	test("off reads nothing", async () => {
		const s = setup({ enabled: false });
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(0);
		expect(s.judgedCount()).toBe(0);
	});
});
