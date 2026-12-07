// The Architecture tools as the machine calls them: every write carries an
// operation id (a report sent again keeps its own), an item without an article
// link goes without primary_url, and the sources Chat lists in any state come
// back as known.
import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect, test } from "vitest";
import { ArchRemote } from "../../src/arch-intel/arch-remote.ts";

function setup(answer: Record<string, unknown> = {}) {
	const calls: { tool: string; args: Record<string, unknown> }[] = [];
	const remote = new ArchRemote(
		async (tool, args): Promise<CallToolResult> => {
			calls.push({ tool, args });
			return { content: [{ type: "text", text: JSON.stringify(answer) }] };
		},
		() => 7,
	);
	return { calls, remote };
}

describe("ArchRemote", () => {
	test("the week's notes go with their topic tags and level; an older Chat gets them without", async () => {
		const level = { level: "normal" as const, meta: { probabilities: { public: 0.1, normal: 0.8, confidential: 0.1 }, verdict: "confident" as const } };
		const notes = {
			week: "2026-W49",
			digest: { title: "D", bodyMd: "d", tags: ["Kiến trúc/Bản tin tuần"], classification: level },
			notes: [{ key: "outbox", title: "O", bodyMd: "o", tags: ["Kiến trúc/Hàng đợi"] }],
		};
		const s = setup({ digest: { key: "2026-W49", action: "created" }, notes: [] });
		await s.remote.saveNotes(notes, "op-1");
		expect(s.calls[0]?.args).toMatchObject({
			digest: { title: "D", body_md: "d", tags: ["Kiến trúc/Bản tin tuần"], classification: "normal", classification_meta: level.meta },
			notes: [{ key: "outbox", title: "O", body_md: "o", tags: ["Kiến trúc/Hàng đợi"] }],
		});
		const calls: Record<string, unknown>[] = [];
		const old = new ArchRemote(async (_tool, args): Promise<CallToolResult> => {
			calls.push(args);
			const plain = !JSON.stringify(args).includes("tags");
			return plain ? { content: [{ type: "text", text: "{}" }] } : { isError: true, content: [{ type: "text", text: 'validating "arguments": unexpected additional properties ["tags"]' }] };
		}, () => 7);
		await old.saveNotes(notes, "op-1");
		expect(calls).toHaveLength(2);
		expect(calls[1]).toEqual({ machine_id: 7, week: "2026-W49", digest: { title: "D", body_md: "d" }, notes: [{ key: "outbox", title: "O", body_md: "o" }], op_id: "op-1" });
	});

	test("every write carries an operation id; a report keeps the one it is given", async () => {
		const s = setup();
		await s.remote.report([], "tunelo:arch-look-fixed");
		await s.remote.report([]);
		await s.remote.addCandidates([{ kind: "telegram", ref: "arch_one", title: "One", score: 70, sampleReason: "ok" }]);
		await s.remote.decide(3, "approve", 0.9, "fine");
		await s.remote.addItems([{ itemKey: "key-0000001", kind: "pattern", title: "T", summary: "S", primaryUrl: "", sourceId: 3, socialScore: 0, score: 80, seenAt: 1_764_000_000_000 }]);
		const ops = s.calls.map((c) => c.args.op_id);
		expect(ops[0]).toBe("tunelo:arch-look-fixed");
		for (const op of ops.slice(1)) expect(op).toMatch(/^tunelo:arch-[a-z]+-[0-9a-f-]{36}$/);
		expect(new Set(ops).size).toBe(ops.length);
		const item = (s.calls.at(-1)?.args.items as Record<string, unknown>[])[0];
		expect(item).not.toHaveProperty("primary_url");
	});

	test("known lists every source Chat has, valid kinds only", async () => {
		const s = setup({
			reader: true,
			keywords: [],
			sources: [],
			candidates: [],
			known: [{ kind: "telegram", ref: "rejected_one" }, { kind: "rss", ref: "https://feed.example/rss" }, { kind: "other", ref: "x" }, { kind: "telegram", ref: "" }],
		});
		const r = await s.remote.reading();
		expect(r.known).toEqual([
			{ kind: "telegram", ref: "rejected_one" },
			{ kind: "rss", ref: "https://feed.example/rss" },
		]);
	});
});
