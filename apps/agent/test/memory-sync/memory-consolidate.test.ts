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
