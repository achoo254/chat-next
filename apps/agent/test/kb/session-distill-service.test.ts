// The distiller on its own: only quiet, recent, unhandled sessions, a few a
// turn, oldest first; a draft goes to Chat through the internal capture tool
// with its origin and a stable op_id; a session is handled once; when Chat
// takes no capture for now (the day's cap, «AI ghi» hidden) the session waits;
// a failure that may pass is tried once more; off means nothing is read.
// Before writing it searches the owner's documents and Claude skips the
// draft, merges it into one of them or creates a new one, with topic tags and
// Advisor's level; an older Chat gets the plain capture it knows.
import { mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { isInside } from "../../src/accounts/paths.ts";
import { type CaptureCallResult, SessionDistiller } from "../../src/kb/session-distill-service.ts";
import type { Classification } from "../../src/kb/kb-classify.ts";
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

const ok = (v: unknown): CaptureCallResult => ({ content: [{ type: "text", text: JSON.stringify(v) }] });
const refused = (text: string): CaptureCallResult => ({ isError: true, content: [{ type: "text", text }] });
const CREATE = JSON.stringify({ action: "create", title: "Pool Postgres đầy thì làm gì?", markdown: "> [!TLDR]\n> Tăng pool.", tags: ["Cơ sở dữ liệu/Postgres"], crystal: "database" });
const LEVEL: Classification = { level: "normal", meta: { probabilities: { public: 0.1, normal: 0.8, confidential: 0.1 }, verdict: "confident" } };

function setup(
	opts: {
		capture?: (args: Record<string, unknown>) => CaptureCallResult;
		tool?: (tool: string, args: Record<string, unknown>) => CaptureCallResult | undefined;
		judge?: () => string;
		place?: () => string;
		enabled?: boolean;
		classify?: boolean;
	} = {},
) {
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
	const placed: string[] = [];
	let judged = 0;
	const writer: TextWriter = {
		write: async (req) => {
			if (req.model === "haiku") {
				judged++;
				return opts.judge?.() ?? '{"worth": true, "topic": "Pool đầy", "reason": "lỗi mới"}';
			}
			if (req.prompt.includes("BÀI NHÁP MỚI")) {
				placed.push(req.prompt);
				return opts.place?.() ?? CREATE;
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
			const answer = opts.tool?.(tool, args);
			if (answer !== undefined) return answer;
			if (tool === "search") return ok({ results: [] });
			if (tool === "capture_list") return ok({ documents: [], next_offset: null });
			return opts.capture?.(args) ?? ok({});
		},
		...(opts.classify === false ? {} : { classify: async () => LEVEL }),
		log: (l) => logs.push(l),
		now: () => NOW,
	});
	const of = (tool: string) => calls.filter((c) => c.tool === tool);
	return { distiller, session, calls, of, placed, logs, data, judgedCount: () => judged };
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
		expect(s.of("capture_note").map((c) => c.origin_ref)).toEqual(["claude:a", "claude:b", "claude:c", "claude:d"]);
		expect(s.of("capture_note")[0]).toMatchObject({ tool: "capture_note", origin: "ai_session", ai_model: "sonnet", confidence: 0.8, op_id: "distill:claude:a", lang: "vi" });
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
		expect(s.of("capture_note").map((c) => c.origin_ref)).toEqual(["claude:a", "claude:a"]);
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
		expect(s.of("capture_note").map((c) => c.origin_ref)).toEqual(["claude:ten-days"]);
		expect(await s.distiller.tick()).toBe(0);
		expect(JSON.parse(readFileSync(join(s.data, "kb-distill-state.json"), "utf8")).backfilled).toBe(true);
		s.session("eight-days", 8 * 24 * HOUR);
		expect(await s.distiller.tick()).toBe(0);
		expect(s.of("capture_note")).toHaveLength(1);
	});

	test("off reads nothing", async () => {
		const s = setup({ enabled: false });
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(0);
		expect(s.judgedCount()).toBe(0);
	});
	test("a new topic is created with its topic tags, Advisor's level and the crystal of its new branch", async () => {
		const s = setup();
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(1);
		expect(s.of("search")[0]).toMatchObject({ query: "Pool Postgres đầy thì làm gì", scope: "mine", limit: 5 });
		expect(s.of("capture_note")[0]).toMatchObject({ tags: ["Cơ sở dữ liệu/Postgres"], classification: "normal", classification_meta: LEVEL.meta });
		expect(s.of("capture_topic_art")).toEqual([{ tool: "capture_topic_art", branch: "Cơ sở dữ liệu", crystal: "database" }]);
	});

	test("a draft the Knowledge Base already holds is skipped: nothing is written, the session is done", async () => {
		const s = setup({ place: () => '{"action": "skip", "reason": "bài cũ đã đủ"}' });
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(0);
		expect(await s.distiller.tick()).toBe(0);
		expect(s.calls.filter((c) => String(c.tool).startsWith("capture_") && c.tool !== "capture_list")).toEqual([]);
		expect(s.placed).toHaveLength(1);
	});

	test("a draft on a topic already written is merged into that document as a new version, then its level is weighed", async () => {
		const s = setup({
			tool: (tool) => {
				if (tool === "search") return ok({ results: [{ id: "d1", title: "Pool Postgres", tags: ["Cơ sở dữ liệu/Postgres"], excerpt: "…", classification: "normal" }] });
				if (tool === "get_document") return ok({ id: "d1", markdown: "> [!TLDR]\n> Bài cũ." });
				return undefined;
			},
			place: () => JSON.stringify({ action: "update", id: "d1", title: "Pool Postgres đầy", markdown: "> [!TLDR]\n> Bài cũ và mới.", tags: ["Cơ sở dữ liệu/Postgres"], crystal: "database" }),
		});
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(1);
		expect(s.placed[0]).toContain("Bài cũ.");
		expect(s.of("capture_update")).toEqual([
			{ tool: "capture_update", id: "d1", op_id: "distill-upd:claude:a", title: "Pool Postgres đầy", markdown: "> [!TLDR]\n> Bài cũ và mới.", tags: ["Cơ sở dữ liệu/Postgres"], ai_model: "sonnet", confidence: 0.8 },
		]);
		expect(s.of("capture_classify")[0]).toMatchObject({ id: "d1", op_id: "distill-cls:claude:a", classification: "normal" });
		expect(s.of("capture_note")).toEqual([]);
		// The branch was there already: no crystal.
		expect(s.of("capture_topic_art")).toEqual([]);
	});

	test("an update of a document only shown as an excerpt is not taken: the session fails and is tried once more", async () => {
		const s = setup({
			tool: (tool) => (tool === "search" ? ok({ results: [{ id: "d1", title: "Pool", tags: [], excerpt: "…" }] }) : tool === "get_document" ? refused("kb_not_found") : undefined),
			place: () => JSON.stringify({ action: "update", id: "d1", title: "T", markdown: "M", tags: ["A/B"] }),
		});
		s.session("a", 2 * HOUR);
		await s.distiller.tick();
		await s.distiller.tick();
		await s.distiller.tick();
		expect(s.placed).toHaveLength(2);
		expect(s.of("capture_update")).toEqual([]);
	});

	test("an older Chat without capture_update or the new arguments gets the plain capture it knows", async () => {
		const s = setup({
			tool: (tool, args) => {
				if (tool === "search") return ok({ results: [{ id: "d1", title: "Pool", tags: [], excerpt: "…" }] });
				if (tool === "get_document") return ok({ markdown: "cũ" });
				if (tool === "capture_list") return refused('unknown tool "kb_capture_list"');
				if (tool === "capture_update") return refused('unknown tool "kb_capture_update"');
				if (tool === "capture_note" && "tags" in args) return refused('validating "arguments": unexpected additional properties ["tags"]');
				return undefined;
			},
			place: () => JSON.stringify({ action: "update", id: "d1", title: "Pool đầy", markdown: "> [!TLDR]\n> Gộp.", tags: ["Cơ sở dữ liệu/Postgres"] }),
		});
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(1);
		const notes = s.of("capture_note");
		expect(notes).toHaveLength(2);
		expect(notes[1]).toEqual({ tool: "capture_note", title: "Pool đầy", markdown: "> [!TLDR]\n> Gộp.", lang: "vi", origin: "ai_session", origin_ref: "claude:a", ai_model: "sonnet", confidence: 0.8, op_id: "distill:claude:a" });
	});

	test("a search that fails saves the draft as a new document, as before", async () => {
		const s = setup({ classify: false, tool: (tool) => (tool === "search" ? refused("kb_unavailable") : undefined) });
		s.session("a", 2 * HOUR);
		expect(await s.distiller.tick()).toBe(1);
		expect(s.placed).toEqual([]);
		expect(s.of("capture_note")[0]).toMatchObject({ title: "Pool Postgres đầy thì làm gì?", tags: ["Pool đầy"] });
		expect(s.of("capture_note")[0]).not.toHaveProperty("classification");
	});
});
