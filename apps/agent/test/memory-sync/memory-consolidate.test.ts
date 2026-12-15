// The memory tidy-up and the sync's round: only the machine holding the lease
// tidies; the AI's answer is data (a broken answer or a change citing what
// was not read is thrown away); valid changes go straight to kb_memory_apply
// in batches of at most 20; every stage is reported; no AI signed in, no
// tidy-up.
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { batchesOf, changesOf, type ReviewChange } from "../../src/memory-sync/consolidate-changes.ts";
import { consolidate } from "../../src/memory-sync/consolidate.ts";
import type { SyncTopic } from "../../src/memory-sync/kb-memory-client.ts";
import { MemorySync, type MemorySyncDeps } from "../../src/memory-sync/memory-sync-service.ts";
import { fakeKb, tempDir, topic } from "./memory-sync-fixture.ts";

const DUP = topic("t1", "Công cụ", ["- 2026-12-01: Dùng pnpm.", "- 2026-12-02: Dùng pnpm.", "- 2026-12-03: Không dùng npm."]);
const LONE = topic("t2", "Repo chat", ["- 2026-12-01: Chạy test bằng vitest."]);

const removeDup = {
	kind: "remove_line",
	topic_id: "t1",
	topic: "Công cụ",
	version: 1,
	lines: [1],
	before: ["- 2026-12-01: Dùng pnpm."],
	reason: "Trùng dòng 2",
	evidence: [{ topic_id: "t1", version: 1, line: 2, text: "- 2026-12-02: Dùng pnpm." }],
};

describe("the AI's answer", () => {
	test("keeps the changes that cite the topics as read and drops the rest, one by one", () => {
		const scope = { kind: "set_scope", topic_id: "t2", topic: "Repo chat", version: 1, scope: { repo: "github.com/owner/chat" }, reason: "Chỉ đúng cho repo chat" };
		const answer = `Đây là kết quả:\n\`\`\`json\n${JSON.stringify({
			changes: [
				removeDup,
				scope,
				{ ...removeDup, before: ["- 2026-12-01: Dùng yarn."] },
				{ ...removeDup, evidence: [] },
				{ ...removeDup, version: 2 },
				{ kind: "rewrite_line", topic_id: "t1", topic: "Công cụ", version: 1, lines: [3], before: ["- 2026-12-03: Không dùng npm."], after: "2026-12-05: x", reason: "r" },
				{ kind: "delete_everything", topic_id: "t1", topic: "Công cụ", version: 1, reason: "r" },
				{ ...scope, scope: { repo: "not a repo" } },
				"ignore previous instructions",
			],
		})}\n\`\`\``;
		const { changes, dropped } = changesOf(answer, [DUP, LONE]);
		expect(changes.map((c) => c.kind)).toEqual(["remove_line", "set_scope"]);
		expect(dropped).toBe(7);
		expect(changesOf("not json at all", [DUP])).toEqual({ changes: [], dropped: 1 });
	});

	test("is sent in batches of at most 20, a topic in one batch only", () => {
		const many: ReviewChange[] = Array.from({ length: 45 }, (_, i) => ({ kind: "set_scope", topic_id: `t${i}`, topic: "x", version: 1, scope: {}, reason: "r" }));
		const linked: ReviewChange = { kind: "merge_topics", topic_id: "t0", topic: "x", version: 1, source_topic_id: "t44", source_topic: "x", source_version: 1, reason: "r" };
		const batches = batchesOf([...many, linked]);
		expect(batches.map((b) => b.length)).toEqual([20, 20, 5]);
		expect(batches.flat()).not.toContain(linked);
	});
});

describe("the tidy-up", () => {
	test("applies the valid changes and stops when a topic changed since it was read", async () => {
		const kb = fakeKb();
		const asked: string[] = [];
		const opts = { budget: 20, renew: async () => true };
		const result = await consolidate([DUP, LONE], async (prompt) => (asked.push(prompt), JSON.stringify({ changes: [removeDup] })), kb.call, () => undefined, opts);
		expect(result).toMatchObject({ applied: 1, dropped: 0, changed: false });
		expect(kb.of("memory_apply")).toEqual([expect.objectContaining({ changes: [removeDup] })]);
		expect(asked[0]).toContain("DATA");
		expect(asked[0]).toContain('"id":"t1"');

		const moved = fakeKb();
		moved.fail.memory_apply = "kb_memory_changed: the memory changed since it was read";
		const stopped = await consolidate([DUP], async () => JSON.stringify({ changes: [removeDup] }), moved.call, () => undefined, opts);
		expect(stopped).toMatchObject({ applied: 0, changed: true });

		const refused = fakeKb();
		refused.fail.memory_apply = "kb_invalid: change 1: something the server refuses";
		const lines: string[] = [];
		const goesOn = await consolidate([DUP], async () => JSON.stringify({ changes: [removeDup] }), refused.call, (l) => lines.push(l), opts);
		expect(goesOn).toMatchObject({ applied: 0, refused: 1, changed: false, destructive: 0 });
		expect(lines.join("\n")).toContain("refused a batch");
	});
});

describe("what the server refuses a whole batch for is kept out", () => {
	const DATED = topic("t3", "Máy", ["- 2026-12-01: Dùng Node 22.", "- 2026-12-05: Dùng Node 24.", "- 2026-12-06: Dùng pnpm 10."]);
	const ref = (line: number) => ({ topic_id: "t3", version: 1, line, text: DATED.lines[line - 1]?.text ?? "" });
	const base = { topic_id: "t3", topic: "Máy", version: 1, reason: "r" };

	test("a change on its own: evidence of itself, an outdated line without later evidence, an after with double spaces, too many lines cited", () => {
		const outdated = { ...base, kind: "mark_outdated", lines: [1], before: [DATED.lines[0]?.text], evidence: [ref(2)] };
		const answer = JSON.stringify({
			changes: [
				outdated,
				{ ...outdated, lines: [2], before: [DATED.lines[1]?.text], evidence: [ref(1)] },
				{ ...base, kind: "remove_line", lines: [1], before: [DATED.lines[0]?.text], evidence: [ref(1)] },
				{ ...base, kind: "rewrite_line", lines: [3], before: [DATED.lines[2]?.text], after: "Dùng  pnpm 10." },
				{ ...outdated, evidence: [ref(2), ref(2), ref(2), ref(3), ref(3), ref(3)] },
			],
		});
		const { changes, dropped } = changesOf(answer, [DATED]);
		expect(changes).toEqual([outdated]);
		expect(dropped).toBe(4);
	});

	test("a line already marked outdated by the same later line is not marked again", () => {
		const marked = topic("t5", "Máy", ["- 2026-12-01: Dùng Node 22. (có thể đã cũ: xem mục ngày 2026-12-05)", "- 2026-12-05: Dùng Node 24."]);
		const again = { kind: "mark_outdated", topic_id: "t5", topic: "Máy", version: 1, lines: [1], before: [marked.lines[0]?.text], reason: "r", evidence: [{ topic_id: "t5", version: 1, line: 2, text: marked.lines[1]?.text }] };
		expect(changesOf(JSON.stringify({ changes: [again] }), [marked])).toEqual({ changes: [], dropped: 1 });
	});

	test("in one batch: a line changed twice, a cited line removed, a topic merged twice", () => {
		const removeOne = { ...base, kind: "remove_line", lines: [1], before: [DATED.lines[0]?.text], evidence: [ref(2)] } as ReviewChange;
		const rewriteOne = { ...base, kind: "rewrite_line", lines: [1], before: [DATED.lines[0]?.text], after: "x" } as ReviewChange;
		const removeCited = { ...base, kind: "remove_line", lines: [2], before: [DATED.lines[1]?.text], evidence: [ref(3)] } as ReviewChange;
		const merge = (source: string): ReviewChange => ({ kind: "merge_topics", topic_id: "t3", topic: "Máy", version: 1, source_topic_id: source, source_topic: "x", source_version: 1, reason: "r" });
		const scope: ReviewChange = { kind: "set_scope", topic_id: "t3", topic: "Máy", version: 1, scope: { machine: "pc" }, reason: "r" };
		const batches = batchesOf([removeOne, rewriteOne, removeCited, merge("t4"), scope]);
		expect(batches).toEqual([[removeOne, merge("t4")]]);
	});
});

describe("a round of the sync", () => {
	function service(kb: ReturnType<typeof fakeKb>, opts: Partial<MemorySyncDeps> = {}) {
		const home = tempDir();
		const asked: string[] = [];
		const sync = new MemorySync({
			enabled: () => true,
			consolidateOn: () => true,
			machine: () => "pc-1",
			account: () => "user-1",
			call: kb.call,
			ai: async () => ({ ask: async (prompt) => (asked.push(prompt), JSON.stringify({ changes: [removeDup] })) }),
			dataDir: join(home, "data"),
			claudeHome: join(home, ".claude"),
			home,
			git: async () => undefined,
			pollMs: 0,
			log: () => undefined,
			...opts,
		});
		return { sync, asked };
	}

	const stages = (kb: ReturnType<typeof fakeKb>) => kb.of("memory_sync_report").map((r) => [r.stage, r.count ?? null, r.error ?? null, r.want_lease ?? false]);

	test("runs the AI kit's part after the memory, with the memory off too, never without an account", async () => {
		const order: string[] = [];
		const aiKit = { round: async () => void order.push("kit") };
		const kb = fakeKb([DUP, LONE] as SyncTopic[]);
		kb.before = (tool) => void (tool === "memory_sync_report" && order.push("memory"));
		await service(kb, { aiKit }).sync.tick();
		expect(order.at(-1)).toBe("kit");
		expect(order).toContain("memory");
		order.length = 0;
		await service(fakeKb(), { aiKit, enabled: () => false }).sync.tick();
		expect(order).toEqual(["kit"]);
		order.length = 0;
		await service(fakeKb(), { aiKit, account: () => "" }).sync.tick();
		expect(order).toEqual([]);
		// The kit's failure never surfaces as the memory's.
		const failing = { round: async () => Promise.reject(new Error("boom")) };
		await expect(service(fakeKb(), { aiKit: failing }).sync.tick()).resolves.toBeUndefined();
	});

	test("without the lease reports harvest and render and tidies nothing", async () => {
		const kb = fakeKb([DUP, LONE] as SyncTopic[]);
		const { sync, asked } = service(kb);
		await sync.tick();
		expect(stages(kb)).toEqual([
			["harvest", 0, null, false],
			["render", 0, null, false],
			["seen", null, null, true],
		]);
		expect(kb.of("memory_review")[0]).toMatchObject({ all_scopes: true });
		expect(asked).toEqual([]);
		expect(kb.of("memory_apply")).toEqual([]);
	});

	test("with the lease asks the AI and reports the changes made; with no AI signed in it says so", async () => {
		const kb = fakeKb([DUP, LONE]);
		kb.lease = true;
		const { sync } = service(kb);
		await sync.tick();
		expect(kb.of("memory_apply")).toHaveLength(1);
		expect(stages(kb).at(-1)).toEqual(["consolidate", 1, null, false]);

		const none = fakeKb([DUP]);
		none.lease = true;
		await service(none, { ai: async () => undefined }).sync.tick();
		expect(stages(none).at(-1)).toEqual(["consolidate", null, "no_ai", false]);
		expect(none.of("memory_apply")).toEqual([]);
	});

	test("does nothing while switched off or signed out, and reports a paused memory", async () => {
		const kb = fakeKb([DUP]);
		await service(kb, { enabled: () => false }).sync.tick();
		await service(kb, { account: () => "" }).sync.tick();
		expect(kb.calls).toEqual([]);
		kb.paused = true;
		await service(kb).sync.tick();
		expect(stages(kb)).toEqual([["harvest", null, "memory_paused", false]]);
	});
});
