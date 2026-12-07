// The weekly curator: a dry run reads and plans but calls no write tool and
// keeps no state; a real pass merges (the kept document updated, the others
// trashed with a link to it), renames branches, trashes empty documents and
// weighs levels, every write with an op_id of the week; a person's document
// is never trashed; changes are capped; an older Chat is left for a day; the
// pass runs once a week.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { KB_CURATE_ROUTES, reportText } from "../../src/commands/kb-curate.ts";
import type { Classification } from "../../src/kb/kb-classify.ts";
import { CURATE_MAX_CHANGES, parsePlan } from "../../src/kb/kb-curator-plan.ts";
import { CURATE_STATE_FILE, KbCurator } from "../../src/kb/kb-curator.ts";
import type { KbCallResult, KbDocRow } from "../../src/kb/kb-tools.ts";

const NOW = Date.UTC(2026, 11, 7, 3);
const DAY = 86_400_000;
const ok = (v: unknown): KbCallResult => ({ content: [{ type: "text", text: JSON.stringify(v) }] });
const LEVEL: Classification = { level: "confidential", meta: { probabilities: { public: 0, normal: 0.3, confidential: 0.7 }, verdict: "unsure" } };

const listed = [
	{ id: "a", title: "Ceph đầy", tags: ["Hạ tầng/Ceph"], origin: "ai_session", updated_at: "2026-11-01", excerpt: "Khi OSD đầy thì thêm ổ và cân lại.", classification: "normal", classification_by: "advisor" },
	{ id: "b", title: "Ceph OSD đầy", tags: ["Ha tang/Ceph"], origin: "ai_session", updated_at: "2026-12-01", excerpt: "OSD đầy: thêm ổ.", classification: "confidential", classification_meta: { verdict: "fallback" } },
	{ id: "c", title: "Ghi chú", tags: ["Hạ tầng"], origin: "ai_chat", updated_at: "2026-12-02", excerpt: "", classification: "normal" },
	{ id: "h", title: "Ceph của tôi", tags: ["Hạ tầng/Ceph"], origin: "human", updated_at: "2026-10-01", excerpt: "Bài người viết về Ceph, đủ dài để không rỗng.", classification: "normal", classification_by: "owner" },
	{ id: "s", title: "Ceph chia sẻ", tags: ["Hạ tầng/Ceph"], origin: "ai_session", updated_at: "2026-09-01", excerpt: "Bài đang có link chia sẻ.", classification: "public", shared: true },
];

const PLAN = JSON.stringify({
	merges: [{ keep: "a", drop: ["b"], title: "Ceph đầy thì làm gì?", tags: ["Hạ tầng/Ceph"] }],
	retags: [{ id: "h", tags: ["Lưu trữ/Ceph"], crystal: "linux" }],
	trash: [{ id: "c", reason: "rỗng" }],
});

function setup(opts: { old?: boolean; plan?: string } = {}) {
	const dataDir = mkdtempSync(join(tmpdir(), "kb-curate-"));
	const calls: Record<string, unknown>[] = [];
	const asked: string[] = [];
	let now = NOW;
	const curator = new KbCurator({
		enabled: () => true,
		dataDir,
		call: async (tool, args) => {
			calls.push({ tool, ...args });
			if (opts.old && tool === "capture_list") return { isError: true, content: [{ type: "text", text: 'unknown tool "kb_capture_list"' }] };
			if (tool === "capture_list") return ok({ documents: (args.offset as number) === 0 ? listed : [], next_offset: (args.offset as number) === 0 ? 100 : null });
			if (tool === "get_document") return ok({ id: args.id, markdown: `> [!TLDR]\n> Bài ${String(args.id)}.` });
			return ok({ applied: true });
		},
		ai: async () => ({
			model: "sonnet",
			ask: async (prompt) => {
				asked.push(prompt);
				return prompt.includes("BÀI GIỮ") ? JSON.stringify({ markdown: "> [!TLDR]\n> Gộp a và b." }) : (opts.plan ?? PLAN);
			},
		}),
		classify: async () => LEVEL,
		names: { home: "/home/u", user: "u", host: "box" },
		log: () => undefined,
		now: () => now,
		checkMs: 0,
	});
	const writes = () => calls.filter((c) => !["capture_list", "get_document", "search"].includes(String(c.tool)));
	return { curator, calls, writes, asked, dataDir, setNow: (ms: number) => (now = ms) };
}

describe("KbCurator", () => {
	test("a dry run plans without any write and keeps no state", async () => {
		const s = setup();
		const report = await s.curator.run(true);
		expect(s.writes()).toEqual([]);
		expect(report.dryRun).toBe(true);
		expect(report.lines.join("\n")).toContain("gộp: giữ «Ceph đầy» (a) ← «Ceph OSD đầy» (b)");
		expect(report.lines.join("\n")).toContain("bỏ vào thùng rác: «Ghi chú» (c)");
		// The person's document is renamed, never trashed; its level is the owner's and is not weighed.
		expect(report.lines.join("\n")).toContain("đổi chủ đề: «Ceph của tôi» (h) → Lưu trữ/Ceph (pha lê linux)");
		expect(report.lines.filter((l) => l.startsWith("cân mức"))).toEqual([]);
		// A shared document cannot be changed: Claude does not see it.
		expect(s.asked[0]).not.toContain("Ceph chia sẻ");
		expect(() => readFileSync(join(s.dataDir, CURATE_STATE_FILE))).toThrow();
		expect(reportText(report)).toContain("chạy khô");
	});

	test("a real pass applies the plan with op_ids of the week and weighs levels, then waits a week", async () => {
		const s = setup({ plan: JSON.stringify({ merges: [{ keep: "a", drop: ["b"], title: "Ceph đầy thì làm gì?", tags: ["Hạ tầng/Ceph"] }], retags: [], trash: [] }) });
		const report = await s.curator.run(false);
		expect(s.writes()).toEqual([
			{ tool: "capture_update", id: "a", op_id: "curate:2026-W50:merge:a", title: "Ceph đầy thì làm gì?", markdown: "> [!TLDR]\n> Gộp a và b.", tags: ["Hạ tầng/Ceph"], ai_model: "sonnet" },
			{ tool: "capture_trash", id: "b", op_id: "curate:2026-W50:trash:b", reason: "merged", kept_id: "a" },
			// c still has the default level nobody chose; b was trashed, and the shared s is the owner's choice, so neither is weighed.
			{ tool: "capture_classify", id: "c", op_id: "curate:2026-W50:classify-unsure:c", classification: "confidential", classification_meta: LEVEL.meta },
		]);
		expect(report).toMatchObject({ changes: 2, classified: 1 });
		expect(await s.curator.tick()).toBeUndefined();
		s.setNow(NOW + 7 * DAY);
		expect(await s.curator.tick()).toBeDefined();
	});

	test("an older Chat without the tools: nothing written, looked at again a day later", async () => {
		const s = setup({ old: true });
		expect((await s.curator.tick())?.lines[0]).toContain("máy chủ cũ");
		expect(s.writes()).toEqual([]);
		expect(s.asked).toEqual([]);
		expect(await s.curator.tick()).toBeUndefined();
		s.setNow(NOW + DAY);
		expect(await s.curator.tick()).toBeDefined();
	});

	test("the CLI's routes start a pass and report it", async () => {
		const s = setup();
		const target = { machine: { kbCurator: s.curator } };
		expect(KB_CURATE_ROUTES["POST /kb/curate"]?.(target, { dryRun: true })).toEqual({ running: true });
		expect(() => KB_CURATE_ROUTES["POST /kb/curate"]?.(target, { dryRun: true })).toThrow(/already running/);
		for (let i = 0; i < 50 && s.curator.manualRun().running; i++) await new Promise((r) => setTimeout(r, 5));
		expect(KB_CURATE_ROUTES["GET /kb/curate"]?.(target, undefined)).toMatchObject({ running: false, report: { dryRun: true } });
		expect(s.writes()).toEqual([]);
	});
});

describe("parsePlan", () => {
	const row = (id: string, origin = "ai_session", excerpt = "nội dung đủ dài cho một bài bình thường ở đây"): KbDocRow => ({
		id,
		title: id,
		tags: [],
		excerpt,
		classification: "",
		classificationBy: "",
		classificationVerdict: "",
		origin,
		updatedAt: "",
		shared: false,
	});

	test("a merge keeps the person's document; two of them are left alone; unknown ids and repeats are dropped", () => {
		const docs = [row("a"), row("h", "human"), row("h2", "human"), row("x")];
		const plan = parsePlan(JSON.stringify({ merges: [{ keep: "a", drop: ["h", "zz"] }, { keep: "h2", drop: ["h"] }, { keep: "x", drop: ["a"] }] }), docs, []);
		expect(plan?.merges.map((m) => [m.keep, m.drop])).toEqual([["h", ["a"]]]);
	});

	test("only near-empty AI documents are trashed, and changes are capped", () => {
		const docs = [row("full"), row("human", "human", ""), ...Array.from({ length: 30 }, (_, i) => row(`e${i}`, "ai_chat", ""))];
		const plan = parsePlan(JSON.stringify({ trash: [{ id: "full" }, { id: "human" }, ...Array.from({ length: 30 }, (_, i) => ({ id: `e${i}` }))] }), docs, []);
		expect(plan?.trash).toHaveLength(CURATE_MAX_CHANGES);
		expect(plan?.trash.map((t) => t.id)).not.toContain("full");
		expect(plan?.trash.map((t) => t.id)).not.toContain("human");
		expect(parsePlan("không có", docs, [])).toBeUndefined();
	});
});
